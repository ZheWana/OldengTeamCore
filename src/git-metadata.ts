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
    if ((await vault.stat(tmp))?.size !== bytes.byteLength) throw new Error(`Git 临时文件写入不完整：${path}`);
    try {
      await vault.rename(tmp, path);
      installed = true;
    } catch (error: unknown) {
      // Never move the good file on permission, disk or other unrelated failures.
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      if (code !== "EEXIST" && !/EEXIST|already exists|file exists|已存在/i.test(String(error))) throw error;
      if (!(await vault.exists(path))) throw error;
      if (await vault.exists(backup)) await vault.remove(backup);
      await vault.rename(path, backup);
      try {
        await vault.rename(tmp, path);
        installed = true;
      } catch (installError) {
        await restoreBackup(vault, path);
        throw installError;
      }
      await vault.remove(backup).catch(() => undefined);
    }
  } finally {
    if (!installed) await vault.remove(tmp).catch(() => undefined);
  }
}

// Use isomorphic-git's own v2 codec. One acquire serializes the entire tree
// once, rather than writing and re-parsing the index for every tracked path.
export interface IndexEntry { filepath: string; oid: string; mode: number; size?: number; mtimeMs?: number }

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
