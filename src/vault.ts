import { FileSystemAdapter, Platform, type DataAdapter, type TFile, type Vault } from "obsidian";
import { AGENTS_GUIDE_PATH, ASSETS_PREFIX, PRIVATE_FOLDER, PRIVATE_PREFIX, TRANSFER_CHUNK_SIZE, TRASH_FOLDER, TRASH_PREFIX } from "./constants";
import { maskMarkdownCode } from "./markdown-code";
import { capacitorFile } from "./capacitor-resource";
import { createSHA256 } from "hash-wasm";
import type { ReferenceInfo } from "./types";

export interface BinaryVault {
  read(path: string): Promise<ArrayBuffer>;
  write(path: string, data: ArrayBuffer): Promise<void>;
  append(path: string, data: ArrayBuffer): Promise<void>;
  exists(path: string): Promise<boolean>;
  stat(path: string): Promise<{ type: "file" | "folder"; size: number; mtime: number } | null>;
  list(path: string): Promise<{ files: string[]; folders: string[] }>;
  mkdir(path: string): Promise<void>;
  remove(path: string): Promise<void>;
  rmdir(path: string, recursive?: boolean): Promise<void>;
  rename(path: string, newPath: string): Promise<void>;
  /** Create a private download without queuing its bytes behind other Vault writes. */
  stageDownload?(temporary: string, data: ArrayBuffer): Promise<void>;
  /** Atomically publish a complete, private staging file without replacing a racing writer. */
  publishNew?(temporary: string, path: string): Promise<void>;
  /** Reads a file as bounded chunks without materializing its full body. */
  readInChunks?(path: string, expectedSize: number, onChunk: VaultChunkTarget): Promise<void>;
}

export interface VaultChunkTarget {
  (chunk: ArrayBuffer, offset: number, total: number): Promise<void>;
}

export const VAULT_TRANSFER_CHUNK_SIZE = TRANSFER_CHUNK_SIZE;

export async function readVaultInChunks(
  vault: BinaryVault,
  path: string,
  expectedSize: number,
  onChunk: VaultChunkTarget,
  chunkSize = VAULT_TRANSFER_CHUNK_SIZE
): Promise<void> {
  if (!Number.isSafeInteger(expectedSize) || expectedSize < 0) throw new Error(`文件大小无效：${path}`);
  if (vault.readInChunks) return vault.readInChunks(path, expectedSize, onChunk);
  if (expectedSize > chunkSize) throw new Error(`当前设备无法分片读取大文件：${path}`);
  const data = await vault.read(path);
  if (data.byteLength !== expectedSize) throw new Error(`文件在读取期间发生变化：${path}`);
  await onChunk(data, 0, expectedSize);
}

export async function sha256VaultFile(vault: BinaryVault, path: string, size: number, inspect?:(chunk:ArrayBuffer)=>Promise<void>): Promise<string> {
  const hasher = await createSHA256();
  hasher.init();
  await readVaultInChunks(vault, path, size, async chunk => {
    if (inspect) await inspect(chunk);
    hasher.update(new Uint8Array(chunk));
  });
  return hasher.digest();
}

type DesktopFs = {
  promises: {
    link(existing: string, path: string): Promise<void>;
    unlink(path: string): Promise<void>;
    rmdir(path: string): Promise<void>;
    open(path: string, flags: string): Promise<{
      read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
      writeFile(data: Uint8Array): Promise<void>;
      close(): Promise<void>;
    }>;
  };
};

function desktopFs(): DesktopFs | undefined {
  const runtime = window as Window & { require?: (name: string) => unknown };
  if (!Platform.isDesktop || typeof runtime.require !== "function") return undefined;
  try { return runtime.require("fs") as DesktopFs; }
  catch { return undefined; }
}

async function readAdapterInChunks(adapter: DataAdapter, path: string, expectedSize: number, onChunk: VaultChunkTarget): Promise<void> {
  const normalized = normalizeVaultPath(path);
  const fullPath = adapter instanceof FileSystemAdapter ? adapter.getFullPath(normalized) : undefined;
  const fs = desktopFs();
  if (fullPath && fs) {
    const handle = await fs.promises.open(fullPath, "r");
    try {
      let offset = 0;
      while (offset < expectedSize) {
        const bytes = new Uint8Array(Math.min(VAULT_TRANSFER_CHUNK_SIZE, expectedSize - offset));
        const { bytesRead } = await handle.read(bytes, 0, bytes.byteLength, offset);
        if (bytesRead !== bytes.byteLength) throw new Error(`文件在读取期间发生变化：${normalized}`);
        await onChunk(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytesRead), offset, expectedSize);
        offset += bytesRead;
      }
    } finally {
      await handle.close();
    }
    return;
  }

  // Hashing also goes through this adapter. A single chunk needs no resource
  // URL or Range support, even when Capacitor cannot serve the file type.
  if (expectedSize <= VAULT_TRANSFER_CHUNK_SIZE) {
    const data = await adapter.readBinary(normalized);
    if (data.byteLength !== expectedSize) throw new Error(`文件在读取期间发生变化：${normalized}`);
    await onChunk(data, 0, expectedSize);
    return;
  }

  const resource = adapter.getResourcePath(normalized);
  const deliver = async (file: Blob): Promise<void> => {
    for (let pos = 0; pos < expectedSize; pos += VAULT_TRANSFER_CHUNK_SIZE) {
      await onChunk(await file.slice(pos, pos + VAULT_TRANSFER_CHUNK_SIZE).arrayBuffer(), pos, expectedSize);
    }
  };
  const local = await capacitorFile(resource, expectedSize);
  if (local) return deliver(local);
  for (let offset = 0; offset < expectedSize; offset += VAULT_TRANSFER_CHUNK_SIZE) {
    const end = Math.min(offset + VAULT_TRANSFER_CHUNK_SIZE, expectedSize) - 1;
    // requestUrl cannot read Obsidian resource URLs or carry a Range header safely.
    const response = await window.fetch(resource, { headers: { range: `bytes=${offset}-${end}` }, cache: "no-store" });
    const contentRange = response.headers.get("content-range");
    const expectedRange = `bytes ${offset}-${end}/${expectedSize}`;
    if (response.status === 200) {
      // Capacitor may return just the requested bytes or ignore Range entirely.
      // Keep a full response in Blob storage and copy only one slice at a time.
      const blob = await response.blob();
      if (blob.size === end - offset + 1 && (contentRange === null || contentRange === expectedRange)) {
        await onChunk(await blob.arrayBuffer(), offset, expectedSize);
        continue;
      }
      if (offset === 0 && blob.size === expectedSize && (contentRange === null || contentRange === `bytes 0-${expectedSize - 1}/${expectedSize}`)) {
        return deliver(blob);
      }
      throw new Error(`本地文件分片响应无效：${normalized}`);
    }
    if (response.status !== 206 || contentRange !== expectedRange) {
      await response.body?.cancel();
      if (response.status !== 206) throw new Error(`当前设备不支持安全分片读取：${normalized}`);
      throw new Error(`本地文件分片响应无效：${normalized}`);
    }
    const data = await response.arrayBuffer();
    if (data.byteLength !== end - offset + 1) throw new Error(`本地文件分片响应无效：${normalized}`);
    await onChunk(data, offset, expectedSize);
  }
}

export function normalizeVaultPath(path: string): string {
  const parts: string[] = [];
  for (const part of path.replace(/\\/g, "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.join("/");
}

export function isManagedPath(path: string, configDir: string, sharedPluginIds: readonly string[] = []): boolean {
  const normalized = normalizeVaultPath(path);
  if (!normalized.length || normalized === AGENTS_GUIDE_PATH || normalized.startsWith(ASSETS_PREFIX) || isPrivatePath(normalized) || isTrashPath(normalized)) return false;
  if (!isConfigPath(normalized, configDir)) return true;
  const config = normalizeVaultPath(configDir);
  if (!config) return false;
  const prefix = `${config}/plugins/`;
  if (!normalized.startsWith(prefix)) return false;
  const pluginId = normalized.slice(prefix.length).split("/")[0];
  return pluginId !== "team-core" && sharedPluginIds.includes(pluginId);
}

export function isConfigPath(path: string, configDir: string): boolean {
  const normalized = normalizeVaultPath(path);
  const config = normalizeVaultPath(configDir);
  return config.length > 0 && (normalized === config || normalized.startsWith(`${config}/`));
}

export function isAssetPath(path: string): boolean {
  return normalizeVaultPath(path).startsWith(ASSETS_PREFIX);
}

export function isCanonicalAssetPath(path: string): boolean {
  return path.startsWith(ASSETS_PREFIX) && normalizeVaultPath(path) === path;
}

export const PRIVATE_ASSETS_PREFIX = `${PRIVATE_FOLDER}/${ASSETS_PREFIX}`;
export const PRIVATE_CLIPS = `${PRIVATE_FOLDER}/读书批注/assets/`;

export function isPrivateAssetPath(path: string): boolean {
  const normalized = normalizeVaultPath(path);
  return normalized.startsWith(PRIVATE_ASSETS_PREFIX) || normalized.startsWith(PRIVATE_CLIPS);
}

const IMAGE_EXTENSIONS = new Set(["avif", "bmp", "gif", "heic", "ico", "jpeg", "jpg", "png", "svg", "tif", "tiff", "webp"]);

export function isImageAttachmentPath(path: string): boolean {
  const normalized = normalizeVaultPath(path);
  const extension = normalized.split("/").pop()?.split(".").pop()?.toLowerCase() ?? "";
  return IMAGE_EXTENSIONS.has(extension);
}

/**
 * Keep the attachment area out of Obsidian's indexing and search results.
 * This is a presentation-only setting; synchronization still handles assets
 * through the attachment manifest and S3 transport.
 */
export function ensureAssetsExcluded(vault: Vault): boolean {
  const configurable = vault as Vault & {
    getConfig?: (key: string) => unknown;
    setConfig?: (key: string, value: unknown) => void;
  };
  if (typeof configurable.getConfig !== "function" || typeof configurable.setConfig !== "function") return false;
  const configured = configurable.getConfig("userIgnoreFilters");
  const filters = Array.isArray(configured)
    ? (configured as unknown[]).filter((filter): filter is string => typeof filter === "string")
    : [];
  const required = [ASSETS_PREFIX.slice(0, -1), PRIVATE_ASSETS_PREFIX.slice(0, -1)];
  const missing = required.filter((path) => !filters.includes(path));
  if (!missing.length) return false;
  filters.push(...missing);
  configurable.setConfig("userIgnoreFilters", filters);
  return true;
}

/** Returns true only for the root attachment folder, not nested folders. */
export function isRootAssetsPath(path: string): boolean {
  return normalizeVaultPath(path) === ASSETS_PREFIX.slice(0, -1);
}

export function isHiddenAssetsFolderPath(path: string): boolean {
  const normalized = normalizeVaultPath(path);
  return normalized === ASSETS_PREFIX.slice(0, -1) || normalized === PRIVATE_ASSETS_PREFIX.slice(0, -1);
}

export function isPrivatePath(path: string): boolean {
  const normalized = normalizeVaultPath(path);
  return normalized === PRIVATE_FOLDER || normalized.startsWith(PRIVATE_PREFIX);
}

export function isTrashPath(path: string): boolean {
  const normalized = normalizeVaultPath(path);
  return normalized === TRASH_FOLDER || normalized.startsWith(TRASH_PREFIX);
}

export const CONTENT_ADDRESSED_ASSET_PREFIX = "tc-sha256-";
const CONTENT_ADDRESSED_ASSET_PATTERN = /^tc-sha256-([0-9a-f]{64})(?:\.([a-z0-9][a-z0-9_-]*))?$/;
const LEGACY_CONTENT_ADDRESSED_ASSET_PATTERN = /^([0-9a-f]{64})(?:\.([a-z0-9][a-z0-9_-]*))?$/i;

export function hashFromAssetPath(path: string): string | undefined {
  const filename = normalizeVaultPath(path).split("/").pop() ?? "";
  return CONTENT_ADDRESSED_ASSET_PATTERN.exec(filename)?.[1];
}

export function legacyHashFromAssetPath(path: string): string | undefined {
  const filename = normalizeVaultPath(path).split("/").pop() ?? "";
  return LEGACY_CONTENT_ADDRESSED_ASSET_PATTERN.exec(filename)?.[1].toLowerCase();
}

export function assetPathForHash(hash: string, extension?: string): string {
  if (!/^[0-9a-f]{64}$/i.test(hash)) throw new Error("Invalid attachment hash");
  const cleanExtension = (extension ?? "").replace(/^\.+/, "").replace(/[^a-z0-9_-]+/gi, "").toLowerCase();
  return `${ASSETS_PREFIX}${CONTENT_ADDRESSED_ASSET_PREFIX}${hash.toLowerCase()}${cleanExtension ? `.${cleanExtension}` : ""}`;
}

export function pastedImageExtension(filename: string, mime: string): string {
  const named = filename.split(".").pop()?.toLowerCase() ?? "";
  if (IMAGE_EXTENSIONS.has(named)) return named;
  return ({
    "image/avif": "avif",
    "image/bmp": "bmp",
    "image/gif": "gif",
    "image/heic": "heic",
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/svg+xml": "svg",
    "image/tiff": "tiff",
    "image/webp": "webp"
  } as Record<string, string>)[mime.toLowerCase()] ?? "png";
}

export function pastedImageTargetPath(hash: string, extension: string, sourcePath: string): string {
  const sharedPath = assetPathForHash(hash, extension);
  return isPrivatePath(sourcePath) ? `${PRIVATE_FOLDER}/${sharedPath}` : sharedPath;
}

export async function pruneEmptyManagedFolders(vault: BinaryVault, configDir: string): Promise<string[]> {
  const removed: string[] = [];
  const protectedFolder = (path: string): boolean => path === ".git"
    || path.startsWith(".git/")
    || isConfigPath(path, configDir)
    || isPrivatePath(path)
    || isTrashPath(path)
    || path === ASSETS_PREFIX.slice(0, -1)
    || isAssetPath(path);
  const visit = async (path: string): Promise<void> => {
    const listed = await vault.list(path);
    for (const folder of (listed.folders ?? []).map(normalizeVaultPath).sort((a, b) => b.length - a.length)) {
      if (protectedFolder(folder)) continue;
      await visit(folder);
      const after = await vault.list(folder);
      if (!after.files.length && !after.folders.length) {
        // A file may have appeared since list(). Never remove it recursively.
        try {
          await vault.rmdir(folder, false);
        } catch (error) {
          const code = (error as { code?: string })?.code;
          if (code === "ENOTEMPTY" || code === "EEXIST" || code === "ENOENT") continue;
          throw error;
        }
        removed.push(folder);
      }
    }
  };
  await visit("");
  return removed.sort();
}

/**
 * Lists every file that a confirmed remote overwrite may replace. This uses
 * the adapter instead of Obsidian's index because dot-prefixed Team Core files
 * and excluded attachment folders may not have a TFile entry.
 */
export async function listRemoteOverwriteFiles(vault: BinaryVault, configDir: string): Promise<string[]> {
  const files: string[] = [];
  const preserved = (path: string): boolean => {
    const normalized = normalizeVaultPath(path);
    return normalized === ".git"
      || normalized.startsWith(".git/")
      || isConfigPath(normalized, configDir)
      || isPrivatePath(normalized)
      || isTrashPath(normalized);
  };
  const visit = async (path: string): Promise<void> => {
    const listed = await vault.list(path);
    for (const file of (listed.files ?? []).map(normalizeVaultPath)) {
      // Startup creates this local guide even before the first import. Its
      // personal section is not part of the public checkout.
      if (file !== AGENTS_GUIDE_PATH && !preserved(file)) files.push(file);
    }
    for (const folder of (listed.folders ?? []).map(normalizeVaultPath)) {
      if (!preserved(folder)) await visit(folder);
    }
  };
  await visit("");
  return files.sort();
}

/**
 * A confirmed remote reset is intentionally irreversible for public data. Plan
 * it by top-level roots so large attachment/document trees can be removed in a
 * few recursive operations while local Obsidian state, private notes, and the
 * local recycle bin remain untouched.
 */
export async function planFastRemoteReset(vault: BinaryVault, configDir: string): Promise<{ files: string[]; directories: string[]; hasGitDirectory: boolean }> {
  const listed = await vault.list("");
  const preserve = (path: string): boolean => {
    const normalized = normalizeVaultPath(path);
    return isConfigPath(normalized, configDir) || isPrivatePath(normalized) || isTrashPath(normalized) || normalized === ".git";
  };
  return {
    files: (listed.files ?? []).map(normalizeVaultPath).filter((path) => path !== AGENTS_GUIDE_PATH && !preserve(path)).sort(),
    directories: (listed.folders ?? []).map(normalizeVaultPath).filter((path) => !preserve(path)).sort(),
    hasGitDirectory: (listed.folders ?? []).map(normalizeVaultPath).includes(".git") || await vault.exists(".git")
  };
}

export function createVaultAdapter(adapter: DataAdapter): BinaryVault {
  const fs = adapter instanceof FileSystemAdapter ? desktopFs() : undefined;
  const ensureParent = async (path: string): Promise<void> => {
    const parts = normalizeVaultPath(path).split("/").slice(0, -1);
    if (parts.length > 1 && await adapter.exists(parts.join("/"))) return;
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (!(await adapter.exists(current))) await adapter.mkdir(current);
    }
  };
  return {
    read: (path) => adapter.readBinary(normalizeVaultPath(path)),
    write: async (path, data) => {
      const normalized = normalizeVaultPath(path);
      await ensureParent(normalized);
      await adapter.writeBinary(normalized, data);
    },
    append: async (path, data) => {
      const normalized = normalizeVaultPath(path);
      await ensureParent(normalized);
      // Android CapacitorAdapter.appendBinary can intermittently create a 0-byte
      // file when the destination does not exist yet; create it with writeBinary.
      if (!(await adapter.exists(normalized))) {
        await adapter.writeBinary(normalized, data);
        return;
      }
      await adapter.appendBinary(normalized, data);
    },
    exists: (path) => adapter.exists(normalizeVaultPath(path)),
    stat: async (path) => {
      const stat = await adapter.stat(normalizeVaultPath(path));
      return stat ? { type: stat.type, size: stat.size, mtime: stat.mtime } : null;
    },
    list: (path) => adapter.list(normalizeVaultPath(path)),
    mkdir: async (path) => {
      const normalized = normalizeVaultPath(path);
      if (!normalized) return;
      const parts = normalized.split("/");
      let current = "";
      for (const part of parts) {
        current = current ? `${current}/${part}` : part;
        if (!(await adapter.exists(current))) await adapter.mkdir(current);
      }
    },
    remove: (path) => adapter.remove(normalizeVaultPath(path)),
    rmdir: (path, recursive = false) => {
      const normalized = normalizeVaultPath(path);
      // Some Windows adapters implement rmdir(false) as unlink, which
      // rejects directories. Use the OS empty-directory operation instead.
      if (!recursive && adapter instanceof FileSystemAdapter) {
        const fs = desktopFs();
        if (fs) return fs.promises.rmdir(adapter.getFullPath(normalized));
      }
      return adapter.rmdir(normalized, recursive);
    },
    rename: (path, newPath) => adapter.rename(normalizeVaultPath(path), normalizeVaultPath(newPath)),
    stageDownload: fs && adapter instanceof FileSystemAdapter ? async (temporary, data) => {
      const path = adapter.getFullPath(normalizeVaultPath(temporary));
      const handle = await fs.promises.open(path, "wx");
      try {
        try { await handle.writeFile(new Uint8Array(data)); }
        finally { await handle.close(); }
      } catch (error) {
        await fs.promises.unlink(path);
        throw error;
      }
    } : undefined,
    publishNew: fs && adapter instanceof FileSystemAdapter ? async (temporary, path) => {
      const source = adapter.getFullPath(normalizeVaultPath(temporary));
      await fs.promises.link(source, adapter.getFullPath(normalizeVaultPath(path)));
      await fs.promises.unlink(source);
    } : undefined,
    readInChunks: (path, expectedSize, onChunk) => readAdapterInChunks(adapter, path, expectedSize, onChunk)
  };
}

function resolveReferencePath(value: string, sourcePath: string): string {
  const raw = value.trim().split(/[?#|]/, 1)[0];
  let cleaned = raw;
  try { cleaned = decodeURIComponent(raw); } catch { /* A literal percent sign is valid in a wikilink. */ }
  const normalized = normalizeVaultPath(cleaned);
  if (normalized.startsWith(ASSETS_PREFIX) || isPrivateAssetPath(normalized)) return normalized;
  const parent = normalizeVaultPath(sourcePath).split("/").slice(0, -1).join("/");
  return normalizeVaultPath(parent ? `${parent}/${cleaned}` : cleaned);
}

// Match links in the masked text, but use the same offsets in the original when editing.
const MARKDOWN_LINK = /(!?\[\[)([^[\]\r\n]+)\]\]|(!?\[[^[\]\r\n]*\]\()([^)\r\n]+)\)/g;

function parseMarkdownDestination(body: string): { prefix: string; target: string } {
  const wrapped = /^<([^>]+)>/.exec(body);
  if (wrapped) return { prefix: "<", target: wrapped[1] };
  const title = /^(.*?)(\s+(?:"[^"]*"|'[^']*'))$/.exec(body);
  return { prefix: "", target: title?.[1] ?? body };
}

function collectReferences(markdown: string, sourcePath: string, accepts: (path: string) => boolean, shortPath?: (target: string) => string | undefined): string[] {
  const found = new Set<string>();
  const add = (value: string) => {
    const cleaned = value.trim().split(/[?#|]/, 1)[0];
    if (!cleaned || cleaned.startsWith("http://") || cleaned.startsWith("https://")) return;
    const resolved = resolveReferencePath(cleaned, sourcePath);
    if (accepts(resolved)) found.add(resolved);
    else {
      let target = cleaned;
      try { target = decodeURIComponent(cleaned); } catch { /* Not a percent-encoded destination. */ }
      const fallback = shortPath?.(target);
      if (fallback && accepts(fallback)) found.add(fallback);
    }
  };
  for (const match of maskMarkdownCode(markdown).matchAll(MARKDOWN_LINK)) {
    add(match[2] ?? parseMarkdownDestination(match[4]).target);
  }
  return [...found].sort();
}

export function collectMarkdownReferences(markdown: string, sourcePath: string): string[] {
  return collectReferences(markdown, sourcePath, isAssetPath);
}

/** Obsidian's shortest links may omit assets/ even when the image is not cached. */
export function collectManifestAttachmentReferences(markdown: string, sourcePath: string, hasAsset: (path: string) => boolean, canUseShortLink: (target: string, path: string) => boolean, resolveCached?: (target: string) => string | undefined): string[] {
  return collectReferences(markdown, sourcePath, (path) => isAssetPath(path) && hasAsset(path), (target) => {
    const cached = resolveCached?.(target);
    if (cached) return normalizeVaultPath(cached);
    if (/[\\/]/.test(target) || !CONTENT_ADDRESSED_ASSET_PATTERN.test(target)) return undefined;
    const path = `${ASSETS_PREFIX}${target}`;
    return canUseShortLink(target, path) ? path : undefined;
  });
}

export function collectPrivateAttachmentReferences(markdown: string, sourcePath: string): string[] {
  return collectReferences(markdown, sourcePath, isPrivateAssetPath);
}

function splitPathSuffix(value: string): { path: string; suffix: string } {
  const index = value.search(/[?#]/);
  return index < 0 ? { path: value, suffix: "" } : { path: value.slice(0, index), suffix: value.slice(index) };
}

function relativePath(sourcePath: string, destinationPath: string): string {
  const from = normalizeVaultPath(sourcePath).split("/").slice(0, -1);
  const to = normalizeVaultPath(destinationPath).split("/");
  while (from.length && to.length && from[0] === to[0]) {
    from.shift();
    to.shift();
  }
  return [...from.map(() => ".."), ...to].join("/") || to[to.length - 1] || destinationPath;
}

function replacementPath(original: string, sourcePath: string, destinationPath: string): string {
  if (original.startsWith("/")) return `/${destinationPath}`;
  if (isPrivateAssetPath(destinationPath)) return destinationPath;
  if (original.startsWith(PRIVATE_CLIPS) || (sourcePath.startsWith("书库/") && original.startsWith(PRIVATE_ASSETS_PREFIX))) return destinationPath;
  return original.startsWith(ASSETS_PREFIX) ? destinationPath : relativePath(sourcePath, destinationPath);
}

/**
 * Rewrites only links that resolve to oldPath. This complements FileManager.renameFile
 * when a vault has disabled Obsidian's automatic link-update preference.
 */
export function rewriteAssetReferences(markdown: string, sourcePath: string, oldPath: string, newPath: string, referenceSourcePath = sourcePath,
  resolveShort?: (target: string, sourcePath: string) => string | undefined
): string {
  const expected = normalizeVaultPath(oldPath);
  return rewriteLinkPaths(markdown, (path) => {
    if (resolveReferencePath(path, referenceSourcePath) !== expected && resolveShort?.(path, referenceSourcePath) !== expected) return;
    return replacementPath(path, sourcePath, newPath);
  });
}

function rewriteLinkPaths(markdown: string, replace: (path: string) => string | undefined): string {
  const chunks: string[] = [];
  let offset = 0;
  for (const match of maskMarkdownCode(markdown).matchAll(MARKDOWN_LINK)) {
    const wiki = match[2] !== undefined;
    const bodyStart = match.index + (match[1] ?? match[3]).length;
    const body = match[2] ?? match[4];
    const destination = wiki
      ? { prefix: "", target: body.split("|", 1)[0] }
      : parseMarkdownDestination(body);
    const { path } = splitPathSuffix(destination.target);
    const pathStart = bodyStart + destination.prefix.length;
    // Don't replace a destination partially masked as code. The label and suffix are left intact.
    if (markdown.slice(pathStart, pathStart + path.length) !== path) continue;
    const replacement = replace(path);
    if (!replacement || replacement === path) continue;
    chunks.push(markdown.slice(offset, pathStart), wiki ? replacement : replacement.replace(/[% ()]/g, (char) => `%${char.charCodeAt(0).toString(16)}`));
    offset = pathStart + path.length;
  }
  return chunks.length ? chunks.join("") + markdown.slice(offset) : markdown;
}

export function repairMovedAttachmentLinks(markdown: string, from: string, to: string, missing: ReadonlySet<string>): string {
  const parent = from.split("/").slice(0, -1).join("/");
  return rewriteLinkPaths(markdown, (path) => {
    if (!/^\.\.?\//.test(path)) return;
    let decoded = path;
    try { decoded = decodeURIComponent(path); } catch { /* Literal percent in a filename. */ }
    const original = normalizeVaultPath(`${parent}/${decoded}`);
    return missing.has(original) ? relativePath(to, original) : undefined;
  });
}

export async function scanReferences(vault: Vault): Promise<Map<string, string[]>> {
  const references = new Map<string, string[]>();
  const files = vault.getMarkdownFiles();
  for (const file of files) {
    const content = await vault.read(file);
    for (const asset of collectMarkdownReferences(content, file.path)) {
      const users = references.get(asset) ?? [];
      users.push(file.path);
      references.set(asset, users);
    }
  }
  return references;
}

export async function listAssets(vault: Vault): Promise<TFile[]> {
  return vault.getFiles().filter((file) => isAssetPath(file.path));
}

export async function buildReferenceAudit(vault: Vault): Promise<ReferenceInfo[]> {
  const references = await scanReferences(vault);
  return (await listAssets(vault)).map((file) => {
    const users = references.get(file.path) ?? [];
    return { path: file.path, references: users.sort(), count: users.length, orphan: users.length === 0 };
  });
}
