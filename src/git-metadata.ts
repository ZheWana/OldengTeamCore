import { Buffer } from "./browser-shims";
import { GitIndexManager } from "isomorphic-git/managers";
import { copyToArrayBuffer } from "./crypto";
import type { BinaryVault } from "./vault";

export const INDEX_PATH = ".git/index";
export const CONFLICT_STATE_PATH = ".git/team-core-conflict.json";

export function isControlFile(path: string): boolean {
  return path === INDEX_PATH || path === CONFLICT_STATE_PATH || path === ".git/HEAD" || path === ".git/config" ||
    path === ".git/packed-refs" || path.startsWith(".git/refs/");
}

// Keep transient files out of Git's ref namespace, including after a crash.
function sibling(path: string, suffix: string): string {
  const slash = path.lastIndexOf("/") + 1;
  return `${path.slice(0, slash)}.${path.slice(slash)}.tc-${suffix}.lock`;
}

export function isMetadataScratch(name: string): boolean {
  return /^\..+\.tc-(?:backup|tmp-[a-f0-9]+)\.lock$/.test(name);
}

// Obsidian can create several adapters for the same vault. A concurrent read
// must not roll back an in-progress two-rename replacement.
const controlWrites = new Map<string, Promise<void>>();

async function serializeControlFile<T>(path: string, action: () => Promise<T>): Promise<T> {
  const task = (controlWrites.get(path) ?? Promise.resolve()).then(action);
  const done = task.then(() => undefined, () => undefined);
  controlWrites.set(path, done);
  try { return await task; }
  finally { if (controlWrites.get(path) === done) controlWrites.delete(path); }
}

/** Recover the gap between the two renames on adapters that cannot overwrite. */
export function restoreControlFile(vault: BinaryVault, path: string): Promise<boolean> {
  return serializeControlFile(path, () => restoreBackup(vault, path));
}

async function restoreBackup(vault: BinaryVault, path: string): Promise<boolean> {
  if (await vault.exists(path)) return true;
  const backup = sibling(path, "backup");
  if (!(await vault.exists(backup))) return false;
  await vault.rename(backup, path);
  if (!await vault.exists(path)) throw new Error(`Git 备份恢复失败：${path}`);
  return true;
}

function same(a: ArrayBuffer, b: ArrayBuffer): boolean {
  const left = new Uint8Array(a), right = new Uint8Array(b);
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false;
  return true;
}

/** A backup left after successful installation must not resurrect a deleted ref or conflict. */
export function removeControlFile(vault: BinaryVault, path: string): Promise<void> {
  return serializeControlFile(path, async () => {
    const backup = sibling(path, "backup");
    if (await vault.exists(backup)) await vault.remove(backup);
    if (await vault.exists(path)) await vault.remove(path);
  });
}

export function writeControlFile(vault: BinaryVault, path: string, bytes: ArrayBuffer): Promise<void> {
  return serializeControlFile(path, () => replaceControlFile(vault, path, bytes));
}

async function replaceControlFile(vault: BinaryVault, path: string, bytes: ArrayBuffer): Promise<void> {
  if (!bytes.byteLength && (path === INDEX_PATH || path === ".git/HEAD" || path.startsWith(".git/refs/"))) {
    throw new Error(`拒绝用空数据覆盖 ${path}`);
  }
  const id = crypto.getRandomValues(new Uint32Array(2));
  const tmp = sibling(path, `tmp-${id[0].toString(16)}${id[1].toString(16)}`);
  const backup = sibling(path, "backup");
  let installed = false;
  try {
    await vault.write(tmp, bytes);
    if (!same(await vault.read(tmp), bytes)) throw new Error(`Git 临时文件写入不完整：${path}`);
    let displaced = false;
    try {
      await vault.rename(tmp, path);
    } catch (error: unknown) {
      // Never move the good file on permission, disk or other unrelated failures.
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      if (code !== "EEXIST" && !/EEXIST|already exists|file exists|已存在/i.test(String(error))) throw error;
      if (!(await vault.exists(path))) throw error;
      if (await vault.exists(backup)) await vault.remove(backup);
      await vault.rename(path, backup);
      if (!await vault.exists(backup) || await vault.exists(path)) throw new Error(`Git 备份未完成：${path}`);
      displaced = true;
    }
    // A successful adapter call need not have moved anything. Keep the old
    // file recoverable until the actual destination matches the candidate.
    try {
      if (displaced) await vault.rename(tmp, path);
      if (!same(await vault.read(path), bytes)) {
        throw new Error(`Git ${path === INDEX_PATH ? "索引" : "文件"}写入后校验失败：${path}`);
      }
      installed = true;
    } catch (error) {
      if (displaced) await restoreBackup(vault, path);
      throw error;
    }
    if (displaced) await vault.remove(backup).catch(() => undefined);
  } finally {
    if (!installed) await vault.remove(tmp).catch(() => undefined);
  }
}

// Use isomorphic-git's own v2 codec. One acquire serializes the entire tree
// once, rather than writing and re-parsing the index for every tracked path.
export interface IndexEntry { filepath: string; oid: string; mode: number; size?: number; mtimeMs?: number }

/** Apply a whole tree delta to one snapshot. Never resolve paths again while
 * writing (resetIndex can interpret an object read error as a deletion). */
export async function installIndexDelta(vault: BinaryVault, original: ArrayBuffer, delta: ReadonlyMap<string, IndexEntry | undefined>): Promise<void> {
  if (!delta.size) return;
  let candidate = original;
  const fs = {
    lstat: () => null, read: () => Buffer.from(original),
    write: (_path: string, bytes: Uint8Array) => { candidate = copyToArrayBuffer(bytes); }
  };
  await GitIndexManager.acquire({ fs, gitdir: "team-core-memory", cache: {}, allowUnmerged: false }, index => {
    for (const [filepath, entry] of delta) {
      index.delete({ filepath });
      if (entry) index.insert({ filepath, oid: entry.oid, stats: { mode: entry.mode, size: 0, mtimeMs: 0, ctimeMs: 0, dev: 0, ino: 0, uid: 0, gid: 0 } });
    }
  });
  await serializeControlFile(INDEX_PATH, async () => {
    if (await vault.exists(`${INDEX_PATH}.lock`) || !same(await vault.read(INDEX_PATH), original)) {
      throw new Error("同步期间 Git 索引已变化，已保留暂存修改和恢复点");
    }
    if (!same(original, candidate)) await replaceControlFile(vault, INDEX_PATH, candidate);
  });
}

export async function buildIndex(entries: IndexEntry[]): Promise<ArrayBuffer> {
  let result: ArrayBuffer | undefined;
  const fs = {
    lstat: () => null,
    read: () => null,
    write: (_path: string, bytes: Uint8Array) => { result = copyToArrayBuffer(bytes); }
  };
  await GitIndexManager.acquire({ fs, gitdir: "team-core-memory", cache: {} }, index => {
    index.clear();
    for (const { filepath, oid, mode, size = 0, mtimeMs = 0 } of entries) {
      index.insert({ filepath, oid, stats: { mode, size, ctimeMs: mtimeMs, mtimeMs, dev: 0, ino: 0, uid: 0, gid: 0 } });
    }
  });
  if (!result) throw new Error("无法生成 Git 索引");
  return result;
}

export function isIndexParseError(error: unknown): boolean {
  return error instanceof Error && /Index file is empty|Invalid dircache|Invalid checksum in GitIndex|Got a path length of|Expected 1-8 null characters|Unexpected end of file|offset is out of bounds|outside buffer bounds|out of range/i.test(error.message);
}

export async function corruptIndex(bytes: ArrayBuffer): Promise<boolean> {
  if (bytes.byteLength < 32 || new DataView(bytes).getUint32(0) !== 0x44495243) return true;
  const fs = { lstat: () => null, read: () => Buffer.from(bytes) };
  try {
    await GitIndexManager.acquire({ fs, gitdir: "team-core-memory", cache: {} }, () => undefined);
    return false;
  } catch (error) {
    if (isIndexParseError(error)) return true;
    throw error;
  }
}
