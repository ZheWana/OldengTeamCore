import { AGENTS_GUIDE_PATH, FILE_AUTHORS_PATH, UNCLAIMED_AUTHOR } from "./constants";
import { parseYaml, type TFile, type Vault } from "obsidian";
import { isAssetPath, isPrivatePath, normalizeVaultPath, type BinaryVault } from "./vault";
import { AuthorDisplayService } from "./author-display";
import type { TeamCoreSettings } from "./types";

const FILE_AUTHORS_VERSION = 1 as const;
export const AUTHOR_MIGRATION_MESSAGE = "Migrate file authors to frontmatter";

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
    && !path.split("/").some(part => part.startsWith("."))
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
    if (path in files) throw new Error(`文件作者路径重复：${rawPath}`);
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

const header = /^(\uFEFF?---[ \t]*(\r?\n))([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m;
const authorFields = (yaml: string): Record<string, unknown> => {
  const parsed: unknown = parseYaml(yaml) ?? {};
  if (typeof parsed !== "object" || !parsed || Array.isArray(parsed)) throw new Error("笔记属性格式异常，已保留原文");
  return parsed as Record<string, unknown>;
};

export function documentAuthors(text: string): string[] | undefined {
  if (!/^\uFEFF?---[ \t]*\r?\n/.test(text)) return;
  const block = header.exec(text);
  if (!block) throw new Error("笔记属性缺少结束标记");
  const value = authorFields(block[3]).authors;
  if (value == null || (Array.isArray(value) && !value.length)) return;
  return normalizeAuthors(typeof value === "string" ? [value] : value, "authors");
}

export function currentAuthorName(settings: Pick<TeamCoreSettings, "gitUsername" | "authorDisplayMappings">): string {
  const name = settings.gitUsername.trim();
  return name && new AuthorDisplayService(settings.authorDisplayMappings).display(name);
}

/** A template may intentionally leave authors empty. Preserve the field verbatim. */
export function newNoteText(path: string, text: string, author: string): string {
  if (!author.trim() || !isAuthorableFilePath(path)) return text;
  const block = header.exec(text);
  if (block?.index === 0 && "authors" in authorFields(block[3])) return text;
  return withDocumentAuthors(text, [author]);
}

export function matchesAuthorFilter(path: string, registry: FileAuthorRegistry, query: string, onlyUnset: boolean): boolean {
  return (!onlyUnset || !registry.files[path]?.length) && path.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
}

/** Splice only the author field. Never re-serialize unrelated YAML or the body. */
export function withDocumentAuthors(text: string, authors?: readonly string[]): string {
  const current = documentAuthors(text);
  if (sameAuthors(current, authors)) return text;
  const block = header.exec(text);
  const line = authors ? `authors: ${JSON.stringify(normalizeAuthors(authors, "authors"))}` : "";
  if (!block || block.index !== 0) {
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    return (text.startsWith("\uFEFF") ? "\uFEFF" : "") + ["---",line,"---",text.replace(/^\uFEFF/, "")].join(eol);
  }
  const [,prefix,eol,yaml] = block;
  const before = authorFields(yaml);
  let next = yaml;
  if ("authors" in before) {
    const field = /^(?:authors|"authors"|'authors')[ \t]*:[^\n]*\n(?:(?:[ \t]+-[ \t]+|-[ \t]+)[^\n]*\n)*/m;
    if (!field.test(yaml)) throw new Error("无法安全替换 authors 属性");
    next = yaml.replace(field, () => line ? line + eol : "");
  } else if (line) next += line + eol;
  const after = authorFields(next);
  delete before.authors; delete after.authors;
  const result = prefix + next + text.slice(prefix.length + yaml.length);
  if (JSON.stringify(before) !== JSON.stringify(after) || !sameAuthors(documentAuthors(result), authors)) throw new Error("作者更新校验失败，已保留原文");
  if (!next && !authors && yaml.startsWith("authors: [")) return (text.startsWith("\uFEFF") ? "\uFEFF" : "") + text.slice(block[0].length);
  return result;
}

export function isAuthorMigration(before: string, after: string): boolean {
  try {
    const authors = documentAuthors(after);
    return !!authors && !authors.includes(UNCLAIMED_AUTHOR) && !documentAuthors(before)
      && before !== after && withDocumentAuthors(before, authors) === after;
  } catch { return false; }
}

/** Resolve only unambiguous list edits. Never union a removal with a competing addition. */
export function mergeDocumentAuthors(base: string, ours: string, theirs: string) {
  const [a,b,c] = [base,ours,theirs].map(text => documentAuthors(text) ?? []);
  if (sameAuthors(a,b) && sameAuthors(a,c)) return;
  let names: string[];
  if (sameAuthors(a,b)) names = c;
  else if (sameAuthors(a,c) || sameAuthors(b,c)) names = b;
  else if (a.every((name,i) => b[i] === name && c[i] === name)) {
    names = [...a, ...new Set([...b.slice(a.length),...c.slice(a.length)].sort())];
  } else return { conflict: true as const };
  const normalize = (text:string) => withDocumentAuthors(text, names.length ? names : undefined);
  return { conflict:false as const, contents:[normalize(base),normalize(ours),normalize(theirs)] as [string,string,string] };
}

export class FileAuthorService {
  private registryPromise: Promise<FileAuthorRegistry> | undefined;
  private repositoryExistsPromise: Promise<boolean> | undefined;
  private historyIndexPromise: Promise<Map<string, string[]>> | undefined;
  private headBlobPathsPromise: Promise<Map<string, string[]>> | undefined;
  private readonly authorCache = new Map<string, Promise<string[]>>();
  private readonly registryCache = new Map<string, {expires:number; value:Promise<string[] | undefined>}>();

  constructor(
    private readonly vault: BinaryVault,
    private readonly history: FileAuthorHistory,
    private readonly onRegistryChanged?: (path: string) => void,
    private readonly authorDisplay = new AuthorDisplayService({}),
    private readonly notes?: Vault
  ) {}

  invalidate(): void {
    this.registryPromise = undefined;
    this.repositoryExistsPromise = undefined;
    this.historyIndexPromise = undefined;
    this.headBlobPathsPromise = undefined;
    this.authorCache.clear();
    this.registryCache.clear();
  }

  private legacyRegistry(): Promise<FileAuthorRegistry> {
    if (!this.registryPromise) {
      const request = readFileAuthorRegistry(this.vault).catch((error: unknown) => {
        if (this.registryPromise === request) this.registryPromise = undefined;
        throw error;
      });
      this.registryPromise = request;
    }
    return this.registryPromise;
  }

  private async embedded(path: string) {
    if (!isAuthorableFilePath(path) || !await this.vault.exists(path)) return;
    return documentAuthors(new TextDecoder().decode(await this.vault.read(path)));
  }

  async getRegistry(paths?: readonly string[], embeddedOnly = false): Promise<FileAuthorRegistry> {
    const files: Record<string,string[]> = embeddedOnly ? {} : { ...(await this.legacyRegistry()).files };
    const all = paths ?? this.notes?.getMarkdownFiles().map(file => file.path) ?? [];
    let cursor = 0;
    await Promise.all(Array.from({length:Math.min(5, all.length)}, async () => {
      while (cursor < all.length) {
        const path = all[cursor++];
        if (!isAuthorableFilePath(path)) continue;
        let cached = this.registryCache.get(path);
        if (!cached || cached.expires <= Date.now()) {
          cached = {expires:Date.now()+5000,value:this.embedded(path)};
          this.registryCache.set(path,cached);
        }
        const authors = await cached.value.catch(() => undefined);
        if (authors) files[path] = authors;
      }
    }));
    return { version: 1, files };
  }

  invalidatePath(path: string): void { this.authorCache.delete(path); this.registryCache.delete(path); }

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
    const registry = await this.getRegistry(normalizedPaths);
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
    const registry = await this.getRegistry(normalizedPaths);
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

  private async editNote(path: string, authors?: string[], migrating = false) {
    if (!isAuthorableFilePath(path) || path !== normalizeVaultPath(path)) throw new Error(`文件作者路径无效：${path}`);
    const decode = (data: ArrayBuffer) => new TextDecoder("utf-8", {fatal:true,ignoreBOM:true}).decode(data);
    const original = decode(await this.vault.read(path));
    const assigned = documentAuthors(original);
    if (migrating && assigned && !sameAuthors(assigned, authors)) throw new Error(`已有不同作者，保留原记录：${path}`);
    const next = withDocumentAuthors(original, authors);
    if (next === original) return;
    if (this.notes) {
      const file = this.notes.getFileByPath(path);
      if (!file) throw new Error(`未找到笔记：${path}`);
      await this.notes.process(file, text => {
        const withoutBom = original.startsWith("\uFEFF") && text === original.slice(1);
        if (file.path !== path || (text !== original && !withoutBom)) throw new Error(`笔记已变化，请重试：${path}`);
        return next;
      });
    } else await this.vault.write(path, new TextEncoder().encode(next).buffer);
    this.invalidatePath(path);
    if (decode(await this.vault.read(path)) !== next) throw new Error(`笔记作者写入校验失败：${path}`);
    this.onRegistryChanged?.(path);
    return next;
  }

  private async retire(registry: FileAuthorRegistry, paths: readonly string[]) {
    if (!paths.some(path => registry.files[path])) return;
    if (serializeFileAuthorRegistry(await readFileAuthorRegistry(this.vault)) !== serializeFileAuthorRegistry(registry)) throw new Error("作者归属表已变化，请重新执行迁移");
    const remaining = clearFileAuthors(registry, paths);
    if (Object.keys(remaining.files).length) await this.persistRegistry(remaining);
    else {
      await this.vault.remove(FILE_AUTHORS_PATH);
      this.invalidate();
      this.onRegistryChanged?.(FILE_AUTHORS_PATH);
    }
  }

  async migrateDocuments(paths: readonly string[], verified?: (path:string, text:string | undefined) => void) {
    const registry = await readFileAuthorRegistry(this.vault);
    const history = await this.repositoryExists() && this.history.fileAuthorsIndex ? await this.getHistoryIndex() : new Map<string,string[]>();
    const migrated: string[] = [], skipped: string[] = [];
    for (const path of new Set([...Object.keys(registry.files), ...paths])) {
      if (!isAuthorableFilePath(path)) continue;
      try {
        const authors = (registry.files[path] ?? await this.embedded(path) ?? history.get(path))?.filter(name => name !== UNCLAIMED_AUTHOR);
        if (!authors?.length) {
          if (registry.files[path]) skipped.push(path);
          continue;
        }
        const text = await this.editNote(path, authors, true);
        if (text !== undefined) verified?.(path,text);
        migrated.push(path);
      } catch { skipped.push(path); }
    }
    await this.retire(registry, migrated);
    if (migrated.some(path => registry.files[path])) {
      const remaining = clearFileAuthors(registry, migrated);
      verified?.(FILE_AUTHORS_PATH, Object.keys(remaining.files).length ? serializeFileAuthorRegistry(remaining) : undefined);
    }
    return { migrated, skipped };
  }

  async setAuthors(paths: readonly string[], authors: readonly string[]): Promise<FileAuthorRegistry> {
    const registry = await readFileAuthorRegistry(this.vault);
    const names = normalizeAuthors(authors, "authors");
    const completed: string[] = [];
    try {
      for (const path of paths) { await this.editNote(path, names); completed.push(path); }
    } finally { await this.retire(registry, completed); }
    return this.getRegistry(this.notes ? undefined : paths);
  }

  async clearAuthors(paths: readonly string[]): Promise<FileAuthorRegistry> {
    const registry = await readFileAuthorRegistry(this.vault);
    const completed: string[] = [];
    try {
      for (const path of paths) {
        if (!registry.files[path] || await this.vault.exists(path)) await this.editNote(path);
        completed.push(path);
      }
    } finally { await this.retire(registry, completed); }
    return this.getRegistry(this.notes ? undefined : paths);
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
    const embedded = await this.embedded(path).catch(() => undefined);
    if (embedded) return this.displayAuthors(embedded);
    const registry = await this.legacyRegistry();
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
    this.onRegistryChanged?.(FILE_AUTHORS_PATH);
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
