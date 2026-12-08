import { AGENTS_GUIDE_PATH, FILE_AUTHORS_PATH } from "./constants";
import type { TFile, Vault } from "obsidian";
import { isAssetPath, isPrivatePath, normalizeVaultPath, type BinaryVault } from "./vault";
import { AuthorDisplayService } from "./author-display";

const FILE_AUTHORS_VERSION = 1 as const;

export interface FileAuthorRegistry {
  version: typeof FILE_AUTHORS_VERSION;
  files: Record<string, string[]>;
}

export interface FileAuthorHistory {
  exists(): Promise<boolean>;
  fileAuthors(filepath: string): Promise<string[]>;
  fileAuthorsIndex?(onProgress?: (current: number, total: number) => void): Promise<Map<string, string[]>>;
  headMarkdownBlobPaths?(): Promise<Map<string, string[]>>;
}

async function computeGitBlobOid(bytes: Uint8Array): Promise<string> {
  const header = new TextEncoder().encode(`blob ${bytes.byteLength}\0`);
  const combined = new Uint8Array(header.byteLength + bytes.byteLength);
  combined.set(header, 0);
  combined.set(bytes, header.byteLength);
  const digest = await crypto.subtle.digest("SHA-1", combined);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export interface FileAuthorProgress {
  current: number;
  total: number;
  path: string;
}

export function createEmptyFileAuthorRegistry(): FileAuthorRegistry {
  return { version: FILE_AUTHORS_VERSION, files: {} };
}

export function isAuthorableFilePath(rawPath: string): boolean {
  const path = normalizeVaultPath(rawPath);
  return path.endsWith(".md")
    && !isPrivatePath(path)
    && !isAssetPath(path)
    && !path.startsWith(".team/")
    && path !== AGENTS_GUIDE_PATH
    && path !== "CLAUDE.md";
}

export function listAuthorableMarkdownFiles(vault: Vault): TFile[] {
  return vault.getMarkdownFiles()
    .filter((file) => isAuthorableFilePath(file.path))
    .sort((left, right) => left.path.localeCompare(right.path));
}

function normalizeAuthors(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) throw new Error(`文件作者格式无效：${path}`);
  const authors = value.map((author) => {
    if (typeof author !== "string") throw new Error(`文件作者格式无效：${path}`);
    const normalized = author.trim();
    if (!normalized || normalized.length > 100) throw new Error(`文件作者名称无效：${path}`);
    return normalized;
  });
  const unique = [...new Set(authors)];
  if (!unique.length) throw new Error(`文件作者不能为空：${path}`);
  return unique;
}

export function validateFileAuthorRegistry(value: unknown): FileAuthorRegistry {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("文件作者归属表格式无效：应为对象");
  const input = value as { version?: unknown; files?: unknown };
  if (input.version !== FILE_AUTHORS_VERSION || !input.files || typeof input.files !== "object" || Array.isArray(input.files)) {
    throw new Error("文件作者归属表版本或结构不受支持");
  }
  const files: Record<string, string[]> = {};
  for (const [rawPath, rawAuthors] of Object.entries(input.files as Record<string, unknown>)) {
    const path = normalizeVaultPath(rawPath);
    if (!isAuthorableFilePath(path)) throw new Error(`文件作者路径无效：${rawPath}`);
    files[path] = normalizeAuthors(rawAuthors, path);
  }
  return { version: FILE_AUTHORS_VERSION, files };
}

export function parseFileAuthorRegistry(content: string): FileAuthorRegistry {
  try {
    return validateFileAuthorRegistry(JSON.parse(content));
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`文件作者归属表 JSON 无效：${error.message}`);
    throw error;
  }
}

export function serializeFileAuthorRegistry(registry: FileAuthorRegistry): string {
  const valid = validateFileAuthorRegistry(registry);
  const files = Object.fromEntries(Object.entries(valid.files).sort(([left], [right]) => left.localeCompare(right)));
  return `${JSON.stringify({ version: FILE_AUTHORS_VERSION, files }, null, 2)}\n`;
}

export async function readFileAuthorRegistry(vault: BinaryVault): Promise<FileAuthorRegistry> {
  if (!await vault.exists(FILE_AUTHORS_PATH)) return createEmptyFileAuthorRegistry();
  return parseFileAuthorRegistry(new TextDecoder().decode(await vault.read(FILE_AUTHORS_PATH)));
}

export async function writeFileAuthorRegistry(vault: BinaryVault, registry: FileAuthorRegistry): Promise<void> {
  const content = new TextEncoder().encode(serializeFileAuthorRegistry(registry));
  const teamDirectory = await vault.stat(".team");
  if (teamDirectory && teamDirectory.type !== "folder") throw new Error("无法保存文件作者归属：.team 已被文件占用");
  if (!teamDirectory) await vault.mkdir(".team");
  await vault.write(FILE_AUTHORS_PATH, content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength));
}

export function setFileAuthors(registry: FileAuthorRegistry, paths: readonly string[], authors: readonly string[]): FileAuthorRegistry {
  const files = { ...validateFileAuthorRegistry(registry).files };
  for (const rawPath of paths) {
    const path = normalizeVaultPath(rawPath);
    files[path] = normalizeAuthors(authors, path);
  }
  return validateFileAuthorRegistry({ version: FILE_AUTHORS_VERSION, files });
}

export function clearFileAuthors(registry: FileAuthorRegistry, paths: readonly string[]): FileAuthorRegistry {
  const files = { ...validateFileAuthorRegistry(registry).files };
  for (const path of paths) delete files[normalizeVaultPath(path)];
  return { version: FILE_AUTHORS_VERSION, files };
}

export function assignedOrHistoricalAuthors(registry: FileAuthorRegistry, path: string, historical: readonly string[]): string[] {
  return registry.files[normalizeVaultPath(path)] ?? [...historical];
}

export function countResolvedDocumentAuthors(authorsByPath: ReadonlyMap<string, readonly string[]>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const authors of authorsByPath.values()) {
    for (const author of new Set(authors.map((name) => name.trim()).filter(Boolean))) {
      counts.set(author, (counts.get(author) ?? 0) + 1);
    }
  }
  return counts;
}

export class FileAuthorService {
  private registryPromise: Promise<FileAuthorRegistry> | undefined;
  private repositoryExistsPromise: Promise<boolean> | undefined;
  private historyIndexPromise: Promise<Map<string, string[]>> | undefined;
  private headBlobPathsPromise: Promise<Map<string, string[]>> | undefined;
  private readonly authorCache = new Map<string, Promise<string[]>>();

  constructor(
    private readonly vault: BinaryVault,
    private readonly history: FileAuthorHistory,
    private readonly onRegistryChanged?: () => void,
    private readonly authorDisplay = new AuthorDisplayService({})
  ) {}

  invalidate(): void {
    this.registryPromise = undefined;
    this.repositoryExistsPromise = undefined;
    this.historyIndexPromise = undefined;
    this.headBlobPathsPromise = undefined;
    this.authorCache.clear();
  }

  getRegistry(): Promise<FileAuthorRegistry> {
    if (!this.registryPromise) {
      const request = readFileAuthorRegistry(this.vault).catch((error: unknown) => {
        if (this.registryPromise === request) this.registryPromise = undefined;
        throw error;
      });
      this.registryPromise = request;
    }
    return this.registryPromise;
  }

  getAuthors(filepath: string): Promise<string[]> {
    const path = normalizeVaultPath(filepath);
    if (!isAuthorableFilePath(path)) return Promise.resolve([]);
    const cached = this.authorCache.get(path);
    if (cached) return cached;
    const request = this.resolveAuthors(path).catch((error: unknown) => {
      if (this.authorCache.get(path) === request) this.authorCache.delete(path);
      throw error;
    });
    this.authorCache.set(path, request);
    return request;
  }

  async getDocumentAuthorCounts(
    paths: readonly string[],
    onProgress?: (progress: FileAuthorProgress) => void,
    concurrency = 6
  ): Promise<Map<string, number>> {
    const normalizedPaths = [...new Set(paths.map(normalizeVaultPath))];
    const registry = await this.getRegistry();
    const unresolvedPaths = normalizedPaths.filter((path) => !registry.files[path]);
    const historyIndex = unresolvedPaths.length && await this.repositoryExists() && this.history.fileAuthorsIndex
      ? await this.getHistoryIndex(onProgress)
      : undefined;
    const authorsByPath = new Map<string, string[]>();
    let nextIndex = 0;
    let completed = 0;
    const worker = async (): Promise<void> => {
      while (true) {
        const index = nextIndex++;
        const path = normalizedPaths[index];
        if (!path) return;
        const assigned = registry.files[path];
        const historical = historyIndex?.get(path);
        authorsByPath.set(path, assigned ? this.displayAuthors(assigned) : historical ? this.displayAuthors(historical) : await this.getAuthors(path));
        completed += 1;
        onProgress?.({ current: completed, total: normalizedPaths.length, path });
      }
    };
    const workerCount = Math.min(Math.max(1, Math.trunc(concurrency)), normalizedPaths.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return countResolvedDocumentAuthors(authorsByPath);
  }

  async getAuthorsByPaths(paths: readonly string[]): Promise<Map<string, string[]>> {
    const normalizedPaths = [...new Set(paths.map(normalizeVaultPath).filter(isAuthorableFilePath))];
    const registry = await this.getRegistry();
    const unresolvedPaths = normalizedPaths.filter((path) => !registry.files[path]);
    const historyIndex = unresolvedPaths.length && await this.repositoryExists() && this.history.fileAuthorsIndex
      ? await this.getHistoryIndex()
      : undefined;
    const authorsByPath = new Map<string, string[]>();
    for (const path of normalizedPaths) {
      const assigned = registry.files[path];
      const historical = historyIndex?.get(path);
      authorsByPath.set(path, assigned ? this.displayAuthors(assigned) : historical ? this.displayAuthors(historical) : await this.getAuthors(path));
    }
    return authorsByPath;
  }

  async setAuthors(paths: readonly string[], authors: readonly string[]): Promise<FileAuthorRegistry> {
    const registry = setFileAuthors(await readFileAuthorRegistry(this.vault), paths, authors);
    await this.persistRegistry(registry);
    return registry;
  }

  async clearAuthors(paths: readonly string[]): Promise<FileAuthorRegistry> {
    const registry = clearFileAuthors(await readFileAuthorRegistry(this.vault), paths);
    await this.persistRegistry(registry);
    return registry;
  }

  async migrateMovedPath(oldPath: string, newPath: string): Promise<boolean> {
    const from = normalizeVaultPath(oldPath);
    const to = normalizeVaultPath(newPath);
    if (!from || !to || from === to || !isAuthorableFilePath(to)) return false;
    const registry = await readFileAuthorRegistry(this.vault).catch(() => undefined);
    if (!registry) return false;
    const existing = registry.files[from];
    if (!existing?.length) return false;
    const files = { ...registry.files };
    delete files[from];
    if (!files[to]?.length) files[to] = existing;
    await this.persistRegistry({ version: FILE_AUTHORS_VERSION, files });
    return true;
  }

  displayAuthors(authors: readonly string[]): string[] {
    return this.authorDisplay.displayMany(authors);
  }

  private async resolveAuthors(path: string): Promise<string[]> {
    const registry = await this.getRegistry();
    const assigned = registry.files[path];
    if (assigned) return this.displayAuthors(assigned);
    if (!await this.repositoryExists()) return [];
    if (this.history.fileAuthorsIndex) {
      const historyIndex = await this.getHistoryIndex();
      const historical = historyIndex.get(path);
      if (historical?.length) return this.displayAuthors(historical);
      const movedSource = await this.resolveUncommittedRenameSource(path, historyIndex, registry);
      if (movedSource) {
        const inherited = registry.files[movedSource] ?? historyIndex.get(movedSource) ?? [];
        if (inherited.length) return this.displayAuthors(inherited);
      }
      return [];
    }
    return this.displayAuthors(assignedOrHistoricalAuthors(registry, path, await this.history.fileAuthors(path)));
  }

  private async resolveUncommittedRenameSource(
    path: string,
    historyIndex: ReadonlyMap<string, string[]>,
    registry: FileAuthorRegistry
  ): Promise<string | undefined> {
    if (!this.history.headMarkdownBlobPaths) return undefined;
    const headBlobs = await this.getHeadBlobPaths().catch(() => undefined);
    if (!headBlobs?.size) return undefined;

    // 1. Exact Git blob OID match against a HEAD path that has been moved away on disk.
    // Never match empty/whitespace-only notes by blob OID alone because every brand-new
    // empty note shares the empty-blob SHA-1 (e69de29bb2d1d6434b8b29ae775ad8c2e48c5391).
    const bytes = await this.vault.read(path).catch(() => undefined);
    const hasNonEmptyContent = Boolean(bytes && bytes.byteLength > 0 && new TextDecoder().decode(bytes).trim().length > 0);
    if (bytes && hasNonEmptyContent) {
      const oid = await computeGitBlobOid(new Uint8Array(bytes)).catch(() => undefined);
      if (oid) {
        const candidates = headBlobs.get(oid) ?? [];
        for (const candidate of candidates) {
          if (candidate === path) continue;
          if (!(await this.vault.exists(candidate))) return candidate;
        }
      }
    }

    // 2. Fallback: unique missing HEAD path with the exact same filename (e.g. moved + relative links updated).
    const base = path.slice(path.lastIndexOf("/") + 1);
    const missingSameName: string[] = [];
    const seen = new Set<string>();
    for (const candidate of [...Object.keys(registry.files), ...historyIndex.keys()]) {
      if (candidate === path || seen.has(candidate)) continue;
      seen.add(candidate);
      if (candidate.slice(candidate.lastIndexOf("/") + 1) !== base) continue;
      if (!(await this.vault.exists(candidate))) missingSameName.push(candidate);
    }
    return missingSameName.length === 1 ? missingSameName[0] : undefined;
  }

  private getHeadBlobPaths(): Promise<Map<string, string[]>> {
    if (!this.headBlobPathsPromise) {
      const request = this.history.headMarkdownBlobPaths!().catch((error: unknown) => {
        if (this.headBlobPathsPromise === request) this.headBlobPathsPromise = undefined;
        throw error;
      });
      this.headBlobPathsPromise = request;
    }
    return this.headBlobPathsPromise;
  }

  private repositoryExists(): Promise<boolean> {
    this.repositoryExistsPromise ??= this.history.exists();
    return this.repositoryExistsPromise;
  }

  private getHistoryIndex(onProgress?: (progress: FileAuthorProgress) => void): Promise<Map<string, string[]>> {
    if (!this.historyIndexPromise) {
      this.historyIndexPromise = this.history.fileAuthorsIndex!((current, total) => onProgress?.({ current, total, path: "Git 历史" }));
    }
    return this.historyIndexPromise;
  }

  private async persistRegistry(registry: FileAuthorRegistry): Promise<void> {
    await writeFileAuthorRegistry(this.vault, registry);
    this.invalidate();
    this.registryPromise = Promise.resolve(registry);
    this.onRegistryChanged?.();
  }
}

function sameAuthors(left: readonly string[] | undefined, right: readonly string[] | undefined): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function mergeFileAuthorRegistries(
  base: FileAuthorRegistry,
  ours: FileAuthorRegistry,
  theirs: FileAuthorRegistry
): FileAuthorRegistry | undefined {
  const before = validateFileAuthorRegistry(base).files;
  const local = validateFileAuthorRegistry(ours).files;
  const remote = validateFileAuthorRegistry(theirs).files;
  const files: Record<string, string[]> = {};
  const paths = new Set([...Object.keys(before), ...Object.keys(local), ...Object.keys(remote)]);
  for (const path of paths) {
    const baseAuthors = before[path];
    const ourAuthors = local[path];
    const theirAuthors = remote[path];
    let merged: string[] | undefined;
    if (sameAuthors(ourAuthors, theirAuthors)) merged = ourAuthors;
    else if (sameAuthors(ourAuthors, baseAuthors)) merged = theirAuthors;
    else if (sameAuthors(theirAuthors, baseAuthors)) merged = ourAuthors;
    else return undefined;
    if (merged) files[path] = merged;
  }
  return { version: FILE_AUTHORS_VERSION, files };
}
