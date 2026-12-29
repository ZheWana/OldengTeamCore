import git, { STAGE, TREE, walk, type GitProgressEvent, type MergeDriverParams, type TreeEntry } from "isomorphic-git";
import diff3Merge from "diff3";
import { mergeBoard } from "./kanban-settings";
import { requestUrl, type RequestUrlParam } from "obsidian";
import type { AssetManifest, CommitChangeDetails, CommitDocumentChange, CommitPluginChange, Logger, CommitSummary, PendingPublicMove, PublicSyncTransaction, TeamCoreSettings } from "./types";
import { collectMarkdownReferences, isAssetPath, isConfigPath, isManagedPath, isPrivatePath, normalizeVaultPath, type BinaryVault } from "./vault";
import { DEFAULT_BRANCH, FILE_AUTHORS_PATH, MANIFEST_PATH, PRIVATE_FOLDER, UNCLAIMED_AUTHOR } from "./constants";
import { ensureAgentsGuide } from "./agents-guide";
import { ensureGitCliGuardHooks } from "./git-guard";
import { formatSyncGuardError, validatePublicChangesBeforeCommit } from "./sync-guard";
import { hasPersonalReading } from "./reading-markdown";
import { assetObjectId, mergeAssetManifests, parseAssetManifest, serializeManifest } from "./manifest";
import { isPotentialPluginPath, isSharedPluginPath, mergeSharedPluginIds, mergeSharedPluginState, parseSharedPluginDocument, parseSharedPluginState, pluginIdFromPath, readSharedPluginIds, readSharedPluginIdsFromGitignore, readSharedPluginState, serializeSharedPluginDocument, SHARED_PLUGIN_STATE_PATH, stripSharedPluginsFromGitignore, updateSharedPluginsInGitignore, writeSharedPluginIds } from "./shared-plugins";
import { isSharedPluginManifestV2Content, mergeSharedPluginManifestV2, parseSharedPluginManifestV2, serializeSharedPluginManifestV2 } from "./shared-plugins-v2";
import { AUTHOR_MIGRATION_MESSAGE, isAuthorableFilePath, isAuthorMigration, mergeDocumentAuthors, mergeFileAuthorRegistries, parseFileAuthorRegistry, serializeFileAuthorRegistry } from "./file-authors";
import { copyToArrayBuffer } from "./crypto";
import { assertVersionAllowed, blockVersionOrigin, clientVersionHeaders, parseUpgradeRequiredResponse } from "./version-policy";
import { buildIndex, CONFLICT_STATE_PATH, corruptIndex, INDEX_PATH, installIndexDelta, isControlFile, isIndexParseError, isMetadataScratch, removeControlFile, restoreControlFile, writeControlFile, type IndexEntry } from "./git-metadata";

// Multiple repository instances can observe the same incident during startup.
// Serialize only the exceptional repair path, then recheck the on-disk index.
let pendingIndexRepair = Promise.resolve();
const LINEBREAKS = /^.*(\r?\n|$)/gm;
const EMPTY_TREE_OID = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const isMigrationMessage = (message: string) => message.startsWith(AUTHOR_MIGRATION_MESSAGE) || message.startsWith("迁移文件作者到文档属性");

export function weeklyArticles<T extends { path: string; basename: string; stat: { mtime: number } }>(
  files: readonly T[], weekStart: number, latest: ReadonlyMap<string, number> | undefined, local: ReadonlySet<string>
) {
  const updates = files.filter(file => isAuthorableFilePath(file.path)).map(file => {
    const pending = local.has(file.path);
    const time = pending || !latest ? file.stat.mtime : latest.get(file.path);
    return { file, pending, time, pinned: file.basename.includes("置顶-") };
  });
  return updates.filter(row => row.pinned || row.pending || (row.time ?? 0) >= weekStart)
    .sort((a,b) => Number(b.pinned) - Number(a.pinned) || (b.time ?? 0) - (a.time ?? 0) || a.file.path.localeCompare(b.file.path));
}

interface GitConflictState {
  version: 1;
  localOid: string;
  remoteOid: string;
  files: string[];
  detectedAt: string;
  /** Pull-first replay conflicts leave HEAD on the integrated remote commit. */
  mode?: "branch-merge" | "index-replay";
  headOid?: string;
  transactionId?: string;
}

type AuthorChange = { path: string; currentOid?: string; parentOid?: string };

interface GitHttpRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: AsyncIterable<Uint8Array> | Iterable<Uint8Array> | Uint8Array | ArrayBuffer;
}

interface GitHttpResponse {
  url: string;
  method?: string;
  statusCode: number;
  statusMessage: string;
  headers: Record<string, string>;
  body: AsyncIterableIterator<Uint8Array>;
}

export interface GitRemoteInfo {
  heads: Record<string, string>;
  tags: Record<string, string>;
  defaultBranch?: string;
}

/** Authoritative, startup/recovery view of worktree changes. */
export interface ManagedWorktreeRecovery {
  changedManagedPaths: string[];
  pathsToStage: string[];
  scannedFiles: number;
  hasBoundaryRepair: boolean;
  hasChanges: boolean;
}

/** A public, managed path whose worktree or index differs from HEAD. */
export interface PublicWorktreeChange {
  path: string;
  status: "added" | "modified" | "deleted";
}

/** Whether the current index can safely be parked while fetched remote work is merged. */
export interface PullFirstStashAssessment {
  remoteChanged: boolean;
  canStash: boolean;
  reason?: string;
}

export interface TeamCoreReplayPlan {
  remoteOid: string;
  mergedOid?: string;
  conflicts: string[];
}

export interface ConflictFileVersion {
  path: string;
  base?: string;
  local?: string;
  remote?: string;
}

export interface ConflictEditorSession {
  baseOid: string;
  localOid: string;
  remoteOid: string;
  files: ConflictFileVersion[];
}

export interface ConflictResolution {
  path: string;
  content?: string;
}

function stringMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object") return {};
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([, item]) => typeof item === "string")) as Record<string, string>;
}

export function normalizeRemoteInfo(value: unknown): GitRemoteInfo {
  const input = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const refs = input.refs && typeof input.refs === "object" ? input.refs as Record<string, unknown> : {};
  return {
    heads: stringMap(input.heads ?? refs.heads),
    tags: stringMap(input.tags ?? refs.tags),
    defaultBranch: typeof input.HEAD === "string" ? input.HEAD : typeof refs.HEAD === "string" ? refs.HEAD : undefined
  };
}

export function normalizeGitUrl(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

export function conflictFilesFromError(error: unknown): string[] {
  if (!error || typeof error !== "object") return [];
  const input = error as { conflictedFiles?: unknown; data?: { filepaths?: unknown } };
  const value = input.data?.filepaths ?? input.conflictedFiles;
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((path): path is string => typeof path === "string" && path.length > 0))].sort();
}

export function isNonFastForwardPushError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const input = error as { code?: unknown; message?: unknown; data?: { reason?: unknown } };
  return (input.code === "PushRejectedError" && input.data?.reason === "not-fast-forward")
    || (typeof input.message === "string" && /push rejected.*not a simple fast-forward/i.test(input.message));
}

export function isPushReconciliationError(error: unknown): boolean {
  if (isNonFastForwardPushError(error)) return true;
  if (!error || typeof error !== "object") return false;
  const input = error as { code?: unknown; caller?: unknown; data?: { what?: unknown } };
  // A server can advance after fetch to an OID the client has not downloaded.
  // isomorphic-git reports that race as NotFoundError before it can classify
  // the update as non-fast-forward.
  return input.code === "NotFoundError"
    && input.caller === "git.push"
    && typeof input.data?.what === "string"
    && /^[0-9a-f]{40}$/i.test(input.data.what);
}

function textMerge({ branches, contents }: MergeDriverParams): { cleanMerge: boolean; mergedText: string } {
  const [baseContent, ourContent, theirContent] = contents;
  const ours = ourContent.match(LINEBREAKS) ?? [];
  const base = baseContent.match(LINEBREAKS) ?? [];
  const theirs = theirContent.match(LINEBREAKS) ?? [];
  const result = diff3Merge(ours, base, theirs);
  let cleanMerge = true;
  let mergedText = "";
  for (const item of result) {
    if ("ok" in item) mergedText += item.ok.join("");
    else {
      cleanMerge = false;
      mergedText += `<<<<<<< ${branches[1]}\n${item.conflict.a.join("")}=======\n${item.conflict.b.join("")}>>>>>>> ${branches[2]}\n`;
    }
  }
  return { cleanMerge, mergedText };
}

function parseManifestContent(value: string): AssetManifest | undefined {
  try {
    return parseAssetManifest(value);
  } catch {
    return undefined;
  }
}

function countTextLines(text: string): number {
  if (!text.length) return 0;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.length;
}

function teamCoreMergeDriver(params: MergeDriverParams, configDir: string): { cleanMerge: boolean; mergedText: string } {
  if (/\.md$/i.test(params.path)) {
    if (params.contents.some(text => /^(?:authors|"authors"|'authors')[ \t]*:/m.test(text))) {
      try {
        const [base,ours,theirs] = params.contents;
        const authors = mergeDocumentAuthors(base,ours,theirs);
        if (authors?.conflict) return { cleanMerge:false, mergedText:"" };
        if (authors) params = {...params, contents:authors.contents};
      } catch { return {cleanMerge:false, mergedText:""}; }
    }
    const [base,ours,theirs] = params.contents;
    const mergedText = mergeBoard(base,ours,theirs);
    if (mergedText !== undefined) return {cleanMerge:true,mergedText};
  }
  if (params.path === MANIFEST_PATH || params.path === "assets-manifest.json") {
    const [base, ours, theirs] = params.contents.map(parseManifestContent);
    if (base && ours && theirs) {
      const merged = mergeAssetManifests(base, ours, theirs);
      if (merged) return { cleanMerge: true, mergedText: serializeManifest(merged) };
    }
  }
  if (params.path === ".gitignore") {
    try {
      const ids = params.contents.map((content) => readSharedPluginIdsFromGitignore(content, configDir));
      const unmanaged = textMerge({
        ...params,
        contents: params.contents.map((content) => stripSharedPluginsFromGitignore(content, configDir))
      });
      if (!unmanaged.cleanMerge) return unmanaged;
      return {
        cleanMerge: true,
        mergedText: updateSharedPluginsInGitignore(unmanaged.mergedText, configDir, mergeSharedPluginIds(ids[0], ids[1], ids[2]))
      };
    } catch {
      return textMerge(params);
    }
  }
  if (params.path === SHARED_PLUGIN_STATE_PATH || params.path === "shared-plugins.json") {
    try {
      if (params.contents.every(isSharedPluginManifestV2Content)) {
        const [base, ours, theirs] = params.contents.map(parseSharedPluginManifestV2);
        const merged = mergeSharedPluginManifestV2(base, ours, theirs);
        if (merged) return { cleanMerge: true, mergedText: serializeSharedPluginManifestV2(merged) };
      } else {
        const [base, ours, theirs] = params.contents.map(parseSharedPluginState);
        return { cleanMerge: true, mergedText: mergeSharedPluginState(base, ours, theirs) };
      }
    } catch {
      return textMerge(params);
    }
  }
  if (params.path === FILE_AUTHORS_PATH || params.path === "file-authors.json") {
    try {
      const [base, ours, theirs] = params.contents.map(parseFileAuthorRegistry);
      const merged = mergeFileAuthorRegistries(base, ours, theirs);
      if (merged) return { cleanMerge: true, mergedText: serializeFileAuthorRegistry(merged) };
    } catch {
      // Preserve malformed or competing edits for the conflict editor.
    }
  }
  return textMerge(params);
}

async function collectGitBody(body: GitHttpRequest["body"]): Promise<ArrayBuffer | undefined> {
  if (!body) return undefined;
  if (body instanceof ArrayBuffer) return body;
  if (body instanceof Uint8Array) return copyToArrayBuffer(body);
  const chunks: Uint8Array[] = [];
  for await (const chunk of body) chunks.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
  const size = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  const merged = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}

async function* responseBody(data: ArrayBuffer): AsyncIterableIterator<Uint8Array> {
  yield new Uint8Array(data);
}

function gitHttpEndpoint(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/info/refs")) return parsed.searchParams.get("service") ?? "info/refs";
    if (parsed.pathname.endsWith("/git-upload-pack")) return "git-upload-pack";
    if (parsed.pathname.endsWith("/git-receive-pack")) return "git-receive-pack";
    return "other";
  } catch {
    return "unknown";
  }
}

/**
 * Obsidian's requestUrl gives us the complete Smart HTTP response before
 * isomorphic-git parses it. Record only protocol metadata so diagnostics can
 * distinguish server/transfer time from local pack and tree processing without
 * ever retaining a repository URL or authentication material.
 */
function createGitHttp(logger: Logger) {
  return {
    async request(input: GitHttpRequest): Promise<GitHttpResponse> {
      assertVersionAllowed(input.url);
      const startedAt = Date.now();
      const endpoint = gitHttpEndpoint(input.url);
      let body: ArrayBuffer | undefined;
      try {
        body = await collectGitBody(input.body);
        const request: RequestUrlParam = {
          url: input.url,
          method: input.method ?? "GET",
          headers: { ...input.headers, ...clientVersionHeaders() },
          body,
          throw: false
        };
        const response = await requestUrl(request);
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(response.headers ?? {})) headers[name.toLowerCase()] = String(value);
        const upgradeError = parseUpgradeRequiredResponse(response.status, response.status === 426 ? new TextDecoder().decode(response.arrayBuffer) : undefined, headers);
        if (upgradeError) {
          blockVersionOrigin(input.url, upgradeError.policy);
          throw upgradeError;
        }
        logger.debug("Git HTTP request completed", {
          endpoint,
          method: input.method ?? "GET",
          status: response.status,
          requestBytes: body?.byteLength ?? 0,
          responseBytes: response.arrayBuffer.byteLength,
          durationMs: Date.now() - startedAt
        });
        return {
          url: input.url,
          method: input.method,
          statusCode: response.status,
          statusMessage: `HTTP ${response.status}`,
          headers,
          body: responseBody(response.arrayBuffer)
        };
      } catch (error) {
        logger.warn("Git HTTP request failed", {
          endpoint,
          method: input.method ?? "GET",
          requestBytes: body?.byteLength ?? 0,
          durationMs: Date.now() - startedAt,
          error: String(error)
        });
        throw error;
      }
    }
  };
}

class GitFsError extends Error {
  constructor(message: string, public readonly code: string) {
    super(message);
    this.name = "GitFsError";
  }
}

function treeParents(paths: Iterable<string>): Set<string> {
  const parents = new Set(["."]);
  for (const path of paths) {
    for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) parents.add(path.slice(0, slash));
  }
  return parents;
}

function cleanPath(path: string): string {
  return path.replace(/^\/+/, "").replace(/\\/g, "/");
}

function basename(path: string): string {
  const clean = cleanPath(path).replace(/\/$/, "");
  return clean.slice(clean.lastIndexOf("/") + 1);
}

export function createGitFs(vault: BinaryVault) {
  const read = async (path: string, options?: { encoding?: string }): Promise<string | Uint8Array> => {
    const file = cleanPath(path);
    let data: ArrayBuffer;
    try {
      data = await vault.read(file);
    } catch (error) {
      if (!isControlFile(file)) throw new GitFsError(String(error), "ENOENT");
      try {
        if (!await restoreControlFile(vault, file)) throw new GitFsError(String(error), "ENOENT");
        data = await vault.read(file);
      } catch (retryError) {
        // isomorphic-git turns read failures into a missing (empty) staging
        // area. Force a parse error and a direct recheck on actual I/O failure.
        if (file === INDEX_PATH && !(retryError instanceof GitFsError)) return new Uint8Array();
        throw retryError;
      }
    }
    return options?.encoding === "utf8" ? new TextDecoder().decode(data) : new Uint8Array(data);
  };
  const write = async (path: string, data: string | Uint8Array | ArrayBuffer): Promise<void> => {
    const value = typeof data === "string" ? new TextEncoder().encode(data) : data instanceof Uint8Array ? data : new Uint8Array(data);
    const file = cleanPath(path);
    if (isControlFile(file)) await writeControlFile(vault, file, copyToArrayBuffer(value));
    else await vault.write(file, copyToArrayBuffer(value));
  };
  return {
    promises: {
      readFile: read,
      writeFile: write,
      unlink: (path: string) => {
        const file = cleanPath(path);
        return isControlFile(file) ? removeControlFile(vault, file) : vault.remove(file);
      },
      rmdir: (path: string) => vault.rmdir(cleanPath(path)),
      mkdir: (path: string) => vault.mkdir(cleanPath(path)),
      rename: (from: string, to: string) => vault.rename(cleanPath(from), cleanPath(to)),
      readdir: async (path: string) => {
        const cleaned = cleanPath(path);
        const listed = await vault.list(cleaned === "." ? "" : cleaned);
        const names = [...(listed.files ?? []), ...(listed.folders ?? [])].map(basename);
        if (cleaned === ".git" || cleaned.startsWith(".git/refs")) return names.filter(name => !isMetadataScratch(name));
        return names;
      },
      stat: async (path: string) => {
        const value = await vault.stat(cleanPath(path));
        if (!value) throw new GitFsError(`Not found: ${path}`, "ENOENT");
        // A missing Android mtime is deliberately treated as unstable, forcing
        // a content check instead of trusting a same-size external overwrite.
        const mtimeMs = value.mtime || Date.now();
        return {
          isFile: () => value.type === "file",
          isDirectory: () => value.type === "folder",
          isSymbolicLink: () => false,
          size: value.size,
          mtimeMs,
          ctimeMs: mtimeMs,
          dev: 0,
          ino: 0,
          mode: value.type === "file" ? 0o100644 : 0o40755,
          uid: 0,
          gid: 0
        };
      },
      lstat: async (path: string) => {
        const value = await vault.stat(cleanPath(path));
        if (!value) throw new GitFsError(`Not found: ${path}`, "ENOENT");
        const mtimeMs = value.mtime || Date.now();
        return {
          isFile: () => value.type === "file",
          isDirectory: () => value.type === "folder",
          isSymbolicLink: () => false,
          size: value.size,
          mtimeMs,
          ctimeMs: mtimeMs,
          dev: 0,
          ino: 0,
          mode: value.type === "file" ? 0o100644 : 0o40755,
          uid: 0,
          gid: 0
        };
      },
      readlink: async () => { throw new GitFsError("Symlinks are not supported", "EINVAL"); },
      symlink: async () => { throw new GitFsError("Symlinks are not supported", "EINVAL"); }
    }
  };
}

export class GitRepository {
  readonly fs;
  private readonly http: ReturnType<typeof createGitHttp>;
  /** Git trees are immutable; reuse security validation within one operation. */
  private readonly validatedManagedTrees = new Map<string, { files: string[]; sharedPluginIds: string[] }>();
  // Cache only immutable per-commit deltas on the author service's repository.
  // The current history order, rename matching and attribution are re-evaluated.
  private readonly authorChanges = new Map<string, Promise<AuthorChange[]>>();
  constructor(
    private readonly vault: BinaryVault,
    private readonly settings: TeamCoreSettings,
    private readonly logger: Logger,
    private readonly configDir: string,
    private readonly sharedPluginIds: readonly string[] = []
  ) {
    this.fs = createGitFs(vault);
    this.http = createGitHttp(logger);
  }

  private auth() {
    return this.settings.gitUsername || this.settings.gitPassword ? { username: this.settings.gitUsername, password: this.settings.gitPassword } : undefined;
  }

  private async gitOptions() {
    const credentials = this.auth();
    return { fs: this.fs, dir: "", http: this.http, onAuth: credentials ? () => credentials : undefined };
  }

  async exists(): Promise<boolean> {
    return restoreControlFile(this.vault, ".git/HEAD");
  }

  /** Only replay index reads and idempotent staging, never a commit or merge. */
  private async withHealthyIndex<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation(); }
    catch (error) {
      if (!isIndexParseError(error)) throw error;
      const repair = pendingIndexRepair.then(() => this.repairCorruptIndexIfNeeded());
      pendingIndexRepair = repair.catch(() => undefined);
      await repair;
      return operation();
    }
  }

  private async indexSnapshot(): Promise<ArrayBuffer> {
    await restoreControlFile(this.vault, INDEX_PATH);
    // A repair may replace the file. Capture the CAS baseline only afterwards.
    await this.withHealthyIndex(() => git.listFiles({ fs: this.fs, dir: "" }));
    return this.vault.read(INDEX_PATH);
  }

  private async repairCorruptIndexIfNeeded(): Promise<void> {
    const original = await this.vault.read(INDEX_PATH);
    if (!await corruptIndex(original)) return;
    if (await this.vault.exists(".git/index.lock")) throw new Error("重建期间 Git 状态发生变化，已保留原索引，请稍后重试");
    const head = await git.resolveRef({ fs: this.fs, dir: "", ref: "HEAD" }).catch((error: unknown) => {
      if (error && typeof error === "object" && "code" in error && error.code === "NotFoundError") return undefined;
      throw error;
    });
    const entries: IndexEntry[] = [];
    // TREE resolves an unborn symbolic HEAD as an empty tree; missing/corrupt
    // objects and other unresolved refs still abort the repair.
    await walk({ fs: this.fs, dir: "", trees: [TREE({ ref: head ?? "HEAD" })], map: async (filepath, [entry]) => {
      if (entry && await entry.type() !== "tree") entries.push({ filepath, oid: await entry.oid(), mode: await entry.mode() });
    } });

    // Build a private HEAD baseline in memory. Only Git objects and the final
    // complete index may reach disk; no checkout or worktree rewrite is needed.
    let candidate = await buildIndex(entries);
    const conflict = await this.readConflictState();
    if (!conflict) {
      const shadow = createGitFs(this.vault);
      const { readFile, writeFile, lstat } = shadow.promises;
      const tracked = new Map(entries.map(entry => [entry.filepath, entry]));
      // Record the stat *before* hashing. Reuse it only for verified matches,
      // so retrying status won't rehash and rewrite the index per clean file.
      shadow.promises.lstat = async path => {
        const stat = await lstat(path);
        const entry = tracked.get(cleanPath(path));
        if (entry && stat.isFile()) {
          entry.size = stat.size;
          entry.mtimeMs = stat.mtimeMs;
        }
        return stat;
      };
      shadow.promises.readFile = async (path, opts) => cleanPath(path) === INDEX_PATH ? new Uint8Array(candidate) : readFile(path, opts);
      shadow.promises.writeFile = async (path, bytes) => {
        const file = cleanPath(path);
        if (file === INDEX_PATH && bytes instanceof Uint8Array) candidate = copyToArrayBuffer(bytes);
        else if (file.startsWith(".git/objects/")) await writeFile(path, bytes);
        else throw new Error(`重建索引时拒绝写入：${file}`);
      };
      const shared = await this.currentSharedPluginIds();
      const changes = await this.readStatusMatrix(shadow, shared, undefined, true);
      const modified: string[] = [];
      for (const [path, baseline, workdir] of changes) {
        if (baseline === workdir) continue;
        if (workdir === 0) {
          if (await this.vault.exists(path)) throw new Error(`重建索引时无法确认文件状态：${path}`);
          tracked.delete(path);
        } else modified.push(path);
      }
      candidate = await buildIndex([...tracked.values()]);
      if (modified.length) await git.add({ fs: shadow, dir: "", filepath: modified });
    }

    if (await corruptIndex(candidate)) throw new Error("重建的 Git 索引未通过校验");
    const current = new Uint8Array(await this.vault.read(INDEX_PATH));
    const previous = new Uint8Array(original);
    if (await this.headOid() !== head || await this.vault.exists(".git/index.lock") ||
        current.length !== previous.length || !current.every((byte, i) => byte === previous[i])) {
      throw new Error("重建期间 Git 状态发生变化，已保留原索引，请稍后重试");
    }
    await writeControlFile(this.vault, INDEX_PATH, candidate);
    this.logger.warn("本地 Git 索引损坏，已从 HEAD 重建并保留工作区文件", { head, previousBytes: original.byteLength, conflict: Boolean(conflict) });
  }

  async init(): Promise<void> {
    if (!(await this.exists())) await git.init({ fs: this.fs, dir: "", defaultBranch: DEFAULT_BRANCH });
    await this.configureWorktreeMode();
  }

  /** Standardize knowledge-base repositories on content-only file tracking. */
  async configureWorktreeMode(): Promise<void> {
    if (await git.getConfig({ fs: this.fs, dir: "", path: "core.filemode" }) !== false) {
      await git.setConfig({ fs: this.fs, dir: "", path: "core.filemode", value: "false" });
    }
    await this.withHealthyIndex(() => this.clearIgnoredModeOnlyIndexChanges());
    await ensureGitCliGuardHooks(this.vault, this.configDir);
  }

  async ensureRemote(): Promise<void> {
    await this.configureWorktreeMode();
    await this.ensureOrigin();
  }

  private async ensureOrigin(): Promise<void> {
    const gitUrl = normalizeGitUrl(this.settings.gitUrl);
    if (!gitUrl) throw new Error("Git URL is not configured");
    const remotes = await git.listRemotes({ fs: this.fs, dir: "" });
    if (remotes.some((remote) => remote.remote === "origin")) {
      const current = await this.remoteUrl();
      if (current && normalizeGitUrl(current) !== gitUrl) throw new Error("本地和远端知识库不一致：origin URL 不同");
      if (current !== gitUrl) await git.setConfig({ fs: this.fs, dir: "", path: "remote.origin.url", value: gitUrl });
      return;
    }
    await git.addRemote({ fs: this.fs, dir: "", remote: "origin", url: gitUrl });
  }

  async clone(onProgress?: (progress: GitProgressEvent) => void): Promise<void> {
    const gitUrl = normalizeGitUrl(this.settings.gitUrl);
    if (!gitUrl) throw new Error("Git URL is not configured");
    // Older plugin versions created this state file during startup, before a
    // remote clone had a chance to materialize the tracked version. Remove a
    // valid bootstrap file when no local repository exists so checkout can
    // proceed without weakening Git's protection for real local files.
    let bootstrapState: ArrayBuffer | undefined;
    if (!(await this.exists()) && await this.vault.exists(SHARED_PLUGIN_STATE_PATH)) {
      try {
        await readSharedPluginState(this.vault);
        bootstrapState = await this.vault.read(SHARED_PLUGIN_STATE_PATH);
        await this.vault.remove(SHARED_PLUGIN_STATE_PATH);
      } catch {
        // Preserve malformed state rather than deleting unknown content.
      }
    }
    const personalPluginFiles = await this.snapshotPersonalPluginFiles();
    try {
      await git.clone({ ...(await this.gitOptions()), url: gitUrl, ref: DEFAULT_BRANCH, singleBranch: true, noCheckout: true, onProgress });
      await this.configureWorktreeMode();
      const remoteTree = await this.validateManagedTree("HEAD");
      for (const path of remoteTree.files) {
        if (isSharedPluginPath(path, this.configDir, remoteTree.sharedPluginIds) && await this.vault.exists(path)) {
          await this.vault.remove(path);
        }
      }
      await git.checkout({ fs: this.fs, dir: "", ref: DEFAULT_BRANCH });
      await this.materializeSharedPluginFiles();
      await this.restorePersonalPluginFiles(personalPluginFiles);
    } catch (error) {
      if (await this.vault.exists(".git")) await this.vault.rmdir(".git", true).catch(() => undefined);
      await this.restoreAllPluginFiles(personalPluginFiles).catch(() => undefined);
      if (bootstrapState) await this.vault.write(SHARED_PLUGIN_STATE_PATH, bootstrapState).catch(() => undefined);
      throw error;
    }
  }

  private async validateManagedTree(ref: string): Promise<{ files: string[]; sharedPluginIds: string[] }> {
    const oid = /^[0-9a-f]{40}$/i.test(ref)
      ? ref.toLowerCase()
      : await git.resolveRef({ fs: this.fs, dir: "", ref });
    const cached = this.validatedManagedTrees.get(oid);
    if (cached) return { files: [...cached.files], sharedPluginIds: [...cached.sharedPluginIds] };
    const files = await git.listFiles({ fs: this.fs, dir: "", ref: oid });
    let sharedPluginIds: string[] = [];
    if (files.includes(".gitignore")) {
      const { blob } = await git.readBlob({ fs: this.fs, dir: "", oid, filepath: ".gitignore" });
      sharedPluginIds = readSharedPluginIdsFromGitignore(new TextDecoder().decode(blob), this.configDir);
    }
    if (sharedPluginIds.length && files.includes(SHARED_PLUGIN_STATE_PATH)) {
      const { blob } = await git.readBlob({ fs:this.fs, dir:"", oid, filepath:SHARED_PLUGIN_STATE_PATH });
      if (isSharedPluginManifestV2Content(new TextDecoder().decode(blob))) throw new Error("新版公共插件清单不允许包含 Git 插件白名单");
    }
    const forbidden = files.filter((path) => !isManagedPath(path, this.configDir, sharedPluginIds));
    if (forbidden.length) {
      const preview = forbidden.slice(0, 5).join(", ");
      const remaining = forbidden.length > 5 ? ` 等 ${forbidden.length} 个文件` : "";
      throw new Error(`远端仓库包含禁止同步路径，已拒绝写入本地：${preview}${remaining}`);
    }
    const result = { files: [...files], sharedPluginIds: [...sharedPluginIds] };
    this.validatedManagedTrees.set(oid, result);
    return { files: [...result.files], sharedPluginIds: [...result.sharedPluginIds] };
  }

  async remoteInfo(): Promise<GitRemoteInfo> {
    const gitUrl = normalizeGitUrl(this.settings.gitUrl);
    if (!gitUrl) throw new Error("Git URL is not configured");
    const credentials = this.auth();
    const info = await git.getRemoteInfo({ url: gitUrl, http: this.http, onAuth: credentials ? () => credentials : undefined });
    return normalizeRemoteInfo(info);
  }

  async remoteUrl(): Promise<string | undefined> {
    const value: unknown = await git.getConfig({ fs: this.fs, dir: "", path: "remote.origin.url" }).catch(() => undefined);
    return typeof value === "string" ? value : undefined;
  }

  /** Current local HEAD, exposed for durable synchronization checkpoints. */
  async headOid(): Promise<string | undefined> {
    return git.resolveRef({ fs: this.fs, dir: "", ref: "HEAD" }).catch(() => undefined);
  }

  /** Fail closed on a missing/corrupt HEAD or index, including delayed restore events. */
  async isNewWorktreeNote(path:string):Promise<boolean> {
    const head = await git.resolveRef({fs:this.fs,dir:'',ref:'HEAD'});
    const rows = await git.statusMatrix({fs:this.fs,dir:"",filepaths:[path],refresh:false});
    return rows.some(([name,base,local,stage]) => name === path && !base && !!local && !stage) && await this.headOid() === head;
  }

  /** A clean index does not mean a commit survived a failed push on the server. */
  async hasUnpublishedCommits(): Promise<boolean> {
    const head = await this.headOid();
    if (!head) return false;
    const remote = await git.resolveRef({ fs: this.fs, dir: "", ref: `refs/remotes/origin/${DEFAULT_BRANCH}` }).catch(() => undefined);
    if (!remote) return true;
    return head !== remote && !await git.isDescendent({ fs: this.fs, dir: "", oid: remote, ancestor: head });
  }

  async publishedCatalog(): Promise<string | undefined> {
    const remote = await git.resolveRef({ fs:this.fs, dir:"", ref:`refs/remotes/origin/${DEFAULT_BRANCH}` }).catch(() => undefined);
    return remote ? this.readRevision(remote, SHARED_PLUGIN_STATE_PATH) : undefined;
  }

  // A V1 client may already have staged a personal setting when an administrator
  // publishes V2. Keep its bytes in place, out of the stash and the merge.
  private retiringPlugins = false;
  async preparePluginTransition(remote: string | undefined): Promise<boolean> {
    this.retiringPlugins = false;
    if (!remote || !this.sharedPluginIds.length) return false;
    const doc = await this.readRevision(remote, SHARED_PLUGIN_STATE_PATH);
    if (!doc || parseSharedPluginDocument(doc).version !== 2) return false;
    const head = await this.headOid();
    if (!head || !await git.isDescendent({fs:this.fs,dir:"",oid:remote,ancestor:head})) throw new Error("插件迁移遇到分叉，请先核对本地提交");
    await this.validateManagedTree(remote);
    const original = await this.indexSnapshot();
    const delta = new Map<string, IndexEntry | undefined>();
    await this.withHealthyIndex(() => walk({fs:this.fs,dir:"",trees:[STAGE(),TREE({ref:head})],map:async(path,[stage,base])=>{
      if (!isSharedPluginPath(path,this.configDir,this.sharedPluginIds)) return undefined;
      if ((stage && await stage.type() !== 'blob') || (base && await base.type() !== 'blob')) return undefined;
      const oid = await stage?.oid();
      if (oid === await base?.oid()) return undefined;
      if (oid !== await this.localBlobOid(path)) throw new Error(`插件存在仅暂存的修改，已停止迁移：${path}`);
      delta.set(path,base ? {filepath:path,oid:await base.oid(),mode:await base.mode()} : undefined);
      return undefined;
    }}));
    if (delta.size) await installIndexDelta(this.vault,original,delta);
    this.retiringPlugins = true;
    return delta.size > 0;
  }

  /** Read one file from the current local HEAD without touching the worktree. */
  async readHeadFile(path: string): Promise<ArrayBuffer | undefined> {
    const filepath = normalizeVaultPath(path);
    if (!filepath) return undefined;
    const head = await git.resolveRef({ fs: this.fs, dir: "", ref: "HEAD" }).catch(() => undefined);
    if (!head) return undefined;
    try {
      const { blob } = await git.readBlob({ fs: this.fs, dir: "", oid: head, filepath });
      return copyToArrayBuffer(blob);
    } catch {
      return undefined;
    }
  }

  /**
   * Restore exact managed worktree paths from HEAD.  It deliberately does not
   * perform checkout/reset for any other path, so unrelated local edits and
   * additions remain untouched.
   */
  async restoreManagedPathsFromHead(paths: readonly string[]): Promise<string[]> {
    const head = await git.resolveRef({ fs: this.fs, dir: "", ref: "HEAD" }).catch(() => undefined);
    if (!head) return [];
    const sharedPluginIds = await this.currentSharedPluginIds();
    const tracked = new Set(await git.listFiles({ fs: this.fs, dir: "", ref: head }));
    const restored: string[] = [];
    for (const candidate of [...new Set(paths.map(normalizeVaultPath).filter(Boolean))].sort()) {
      if (candidate === MANIFEST_PATH || !isManagedPath(candidate, this.configDir, sharedPluginIds) || !tracked.has(candidate)) continue;
      const { blob } = await git.readBlob({ fs: this.fs, dir: "", oid: head, filepath: candidate });
      if (await this.vault.exists(candidate)) throw new Error(`删除确认期间文件已重新出现，已保留本地修改：${candidate}`);
      await this.vault.write(candidate, copyToArrayBuffer(blob));
      await this.withHealthyIndex(() => git.resetIndex({ fs: this.fs, dir: "", filepath: candidate }));
      restored.push(candidate);
    }
    return restored;
  }

  /** Discard exactly one public index/worktree change without touching peers. */
  async discardManagedPathChange(path: string): Promise<"restored" | "removed" | undefined> {
    const filepath = normalizeVaultPath(path);
    if (!filepath || isAssetPath(filepath)) return undefined;
    const sharedPluginIds = await this.currentSharedPluginIds();
    if (!isManagedPath(filepath, this.configDir, sharedPluginIds)) return undefined;
    const head = await git.resolveRef({ fs: this.fs, dir: "", ref: "HEAD" }).catch(() => undefined);
    if (!head) return undefined;
    const tracked = new Set(await git.listFiles({ fs: this.fs, dir: "", ref: head }));
    if (tracked.has(filepath)) {
      await this.writeTreeFile(head, filepath);
      await this.withHealthyIndex(() => git.resetIndex({ fs: this.fs, dir: "", filepath }));
      return "restored";
    }
    // A locally added file has no HEAD counterpart. Removing it is the Git
    // equivalent of discarding an uncommitted addition.
    if (await this.vault.exists(filepath)) await this.vault.remove(filepath);
    await this.withHealthyIndex(() => git.remove({ fs: this.fs, dir: "", filepath }));
    return "removed";
  }

  private async readConflictState(): Promise<GitConflictState | undefined> {
    if (!(await restoreControlFile(this.vault, CONFLICT_STATE_PATH))) return undefined;
    try {
      const value = JSON.parse(new TextDecoder().decode(await this.vault.read(CONFLICT_STATE_PATH))) as Partial<GitConflictState>;
      if (value.version !== 1
        || typeof value.localOid !== "string" || !/^[0-9a-f]{40}$/i.test(value.localOid)
        || typeof value.remoteOid !== "string" || !/^[0-9a-f]{40}$/i.test(value.remoteOid)
        || !Array.isArray(value.files) || !value.files.length || new Set(value.files).size !== value.files.length
        || !value.files.every((path) => typeof path === "string" && !!path && path === normalizeVaultPath(path) && !isPrivatePath(path))
        || typeof value.detectedAt !== "string"
        || (value.mode !== undefined && value.mode !== "branch-merge" && value.mode !== "index-replay")
        || (value.mode === "index-replay" && (!value.transactionId || value.headOid !== value.remoteOid))
        || (value.headOid !== undefined && (typeof value.headOid !== "string" || !/^[0-9a-f]{40}$/i.test(value.headOid)))
        || (value.transactionId !== undefined && (typeof value.transactionId !== "string" || !/^[0-9a-f]{24}$/i.test(value.transactionId)))) throw new Error("invalid shape");
      return value as GitConflictState;
    } catch (error) {
      throw new Error(`本地 Git 冲突状态记录损坏，已停止同步：${String(error)}`);
    }
  }

  private async writeConflictState(state: GitConflictState): Promise<void> {
    const encoded = new TextEncoder().encode(`${JSON.stringify(state, null, 2)}\n`);
    await writeControlFile(this.vault, CONFLICT_STATE_PATH, copyToArrayBuffer(encoded));
  }

  private async clearConflictState(): Promise<void> {
    await removeControlFile(this.vault, CONFLICT_STATE_PATH);
  }

  private async requireConflictState(): Promise<GitConflictState> {
    const state = await this.readConflictState();
    if (!state) throw new Error("当前没有待解决的同步冲突");
    const head = await git.resolveRef({ fs: this.fs, dir: "", ref: "HEAD" }).catch(() => undefined);
    const expectedHead = state.mode === "index-replay" ? state.headOid : state.localOid;
    if (!expectedHead || head !== expectedHead) throw new Error("冲突发生后本地提交已变化，请重新同步并重新打开冲突编辑器");
    return state;
  }

  async verifyReplayConflict(transaction: PublicSyncTransaction): Promise<string[]> {
    const state = await this.requireConflictState();
    if (state.mode !== "index-replay" || state.transactionId !== transaction.id || state.localOid !== transaction.stashOid
      || state.remoteOid !== transaction.remoteOid || !await this.findTeamCoreStash(transaction.id, transaction.stashOid, transaction.baseOid)) {
      throw new Error("冲突记录与同步事务不匹配，已停止恢复");
    }
    return [...state.files];
  }

  private async readConflictText(oid: string, filepath: string): Promise<string | undefined> {
    try {
      const { blob } = await git.readBlob({ fs: this.fs, dir: "", oid, filepath });
      if (blob.includes(0)) throw new Error(`冲突文件不是文本，无法在内置编辑器中处理：${filepath}`);
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(blob);
      } catch {
        throw new Error(`冲突文件不是有效的 UTF-8 文本，无法在内置编辑器中处理：${filepath}`);
      }
    } catch (error) {
      if (error && typeof error === "object" && (error as { code?: unknown }).code === "NotFoundError") return undefined;
      throw error;
    }
  }

  private async mergeFileVersions(
    path: string,
    branches: [string, string, string],
    [base, local, remote]: (string | undefined)[],
    resolutions: ReadonlyMap<string, string | undefined>
  ): Promise<string | undefined> {
    // Carry unchanged objects by ID. Only divergent blobs need decoding;
    // an unreadable object must never be interpreted as a deletion.
    if (local === remote) return local;
    if (local === base) return remote;
    if (remote === base) return local;
    const write = (content: string) => git.writeBlob({ fs: this.fs, dir: "", blob: new TextEncoder().encode(content) });
    if (resolutions.has(path)) {
      const content = resolutions.get(path);
      return content === undefined ? undefined : write(content);
    }
    if (!local || !remote) throw new Error(`文件仍存在未解决的删除冲突：${path}`);
    const read = async (oid: string) => (await git.readBlob({ fs: this.fs, dir: "", oid })).blob;
    const [original, ours, theirs] = await Promise.all([base ? read(base) : undefined, read(local), read(remote)]);
    try {
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM:true });
      const merged = teamCoreMergeDriver({
        path,
        branches,
        contents: [original ? decoder.decode(original) : "", decoder.decode(ours), decoder.decode(theirs)]
      }, this.configDir);
      if (merged.cleanMerge) return write(merged.mergedText);
    } catch {
      // Binary or invalid UTF-8 content requires an explicit external resolution.
    }
    throw new Error(`文件仍存在未解决的内容冲突：${path}`);
  }

  async getConflictEditorSession(): Promise<ConflictEditorSession> {
    const state = await this.requireConflictState();
    const mergeBases: unknown = await git.findMergeBase({ fs: this.fs, dir: "", oids: [state.localOid, state.remoteOid] });
    const baseOid = Array.isArray(mergeBases) ? mergeBases.find((oid): oid is string => typeof oid === "string" && /^[0-9a-f]{40}$/i.test(oid)) : undefined;
    if (!baseOid) throw new Error("无法确定冲突的共同版本，请使用外部 Git 工具处理");
    const files = await Promise.all(state.files.map(async (path) => ({
      path,
      base: await this.readConflictText(baseOid, path),
      local: await this.readConflictText(state.localOid, path),
      remote: await this.readConflictText(state.remoteOid, path)
    })));
    return { baseOid, localOid: state.localOid, remoteOid: state.remoteOid, files };
  }

  /** Build an editor result without changing HEAD, index or worktree. */
  private async planResolution(state: GitConflictState, files: ReadonlyMap<string, string>): Promise<string> {
    const directories = new Map<string, TreeEntry[]>([["", []]]);
    const append = (path: string, entry: Omit<TreeEntry, "path">) => {
      const slash = path.lastIndexOf("/");
      const parent = path.slice(0, Math.max(0, slash));
      if (!directories.has(parent)) directories.set(parent, []);
      directories.get(parent)!.push({ ...entry, path: path.slice(slash + 1) });
    };
    for (const [path, oid] of files) {
      append(path, { type: "blob", mode: "100644", oid });
    }
    // Include intermediate directories even if they have no direct files.
    for (const path of directories.keys()) {
      const slash = path.lastIndexOf("/");
      if (slash > 0 && !directories.has(path.slice(0, slash))) directories.set(path.slice(0, slash), []);
    }
    for (const path of [...directories.keys()].filter(Boolean).sort((a, b) => b.length - a.length)) {
      const oid = await git.writeTree({ fs: this.fs, dir: "", tree: directories.get(path)! });
      append(path, { type: "tree", mode: "040000", oid });
    }
    const tree = await git.writeTree({ fs: this.fs, dir: "", tree: directories.get("")! });
    const replay = state.mode === "index-replay";
    const name = this.settings.gitUsername.trim() || "unknown";
    const email = `${name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")}@knowledgebase.local`;
    const oid = await git.commit({ fs: this.fs, dir: "", tree, noUpdateBranch: true,
      parent: replay ? [state.remoteOid, state.localOid] : [state.localOid, state.remoteOid],
      message: replay ? `Team Core resolved replay ${state.transactionId}` : "Resolve synchronization conflicts", author: { name, email } });
    await this.validateManagedTree(oid);
    return oid;
  }

  async clearReplayConflict(transactionId: string, stashOid: string): Promise<void> {
    const state = await this.readConflictState();
    if (!state) return;
    if (state.mode !== "index-replay" || state.transactionId !== transactionId || state.localOid !== stashOid) {
      throw new Error("冲突记录与同步暂存不匹配，已停止恢复");
    }
    await this.clearConflictState();
  }

  async resolveConflicts(resolutions: readonly ConflictResolution[], checkpoint?: {
    replay?: PublicSyncTransaction; save: (baseOid: string, mergedOid: string) => Promise<void>;
  }): Promise<string> {
    const state = await this.requireConflictState();
    const replay = checkpoint?.replay;
    if (checkpoint && (state.mode === "index-replay") !== !!replay) throw new Error("冲突记录与同步事务不匹配，已停止恢复");
    if (replay) await this.verifyReplayConflict(replay);
    if (await this.hasUncommittedChanges()) {
      throw new Error("冲突发生后本地文件又有修改，已拒绝覆盖；请先备份或提交这些修改，再重新打开冲突编辑器");
    }
    const expected = [...state.files].sort();
    const provided = resolutions.map(({ path }) => path).sort();
    if (new Set(provided).size !== provided.length || provided.length !== expected.length || provided.some((path, index) => path !== expected[index])) {
      throw new Error("必须为每个冲突文件提交且仅提交一个解决结果");
    }

    const normalized = resolutions.map((resolution) => {
      if (resolution.path !== normalizeVaultPath(resolution.path)
        || (!isManagedPath(resolution.path, this.configDir, this.sharedPluginIds) && !isPotentialPluginPath(resolution.path, this.configDir))) {
        throw new Error(`冲突文件路径无效：${resolution.path}`);
      }
      if (resolution.path === MANIFEST_PATH) {
        if (resolution.content === undefined) throw new Error("附件清单不能删除，请选择或编辑一个有效版本");
        try {
          return { path: resolution.path, content: serializeManifest(parseAssetManifest(resolution.content)) };
        } catch (error) {
          throw new Error(`附件清单格式无效：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (resolution.path === ".gitignore" && resolution.content !== undefined) {
        try {
          const ids = readSharedPluginIdsFromGitignore(resolution.content, this.configDir);
          return { path: resolution.path, content: updateSharedPluginsInGitignore(resolution.content, this.configDir, ids) };
        } catch (error) {
          throw new Error(`公共插件配置格式无效：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (resolution.path === SHARED_PLUGIN_STATE_PATH && resolution.content !== undefined) {
        try {
          return { path: resolution.path, content: serializeSharedPluginDocument(parseSharedPluginDocument(resolution.content)) };
        } catch (error) {
          throw new Error(`公共插件启用状态格式无效：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (resolution.path === FILE_AUTHORS_PATH && resolution.content !== undefined) {
        try {
          return { path: resolution.path, content: serializeFileAuthorRegistry(parseFileAuthorRegistry(resolution.content)) };
        } catch (error) {
          throw new Error(`文件作者归属表格式无效：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return { ...resolution };
    });

    const mergeBases: unknown = await git.findMergeBase({ fs: this.fs, dir: "", oids: [state.localOid, state.remoteOid] });
    const baseOid = Array.isArray(mergeBases) ? mergeBases.find((oid): oid is string => typeof oid === "string" && /^[0-9a-f]{40}$/i.test(oid)) : undefined;
    if (!baseOid) throw new Error("无法确定冲突的共同版本，请使用外部 Git 工具处理");
    const resolutionMap = new Map(normalized.map(({ path, content }) => [path, content]));
    const mergedFiles = new Map<string, string>();
    const branches: [string, string, string] = [baseOid, state.localOid, state.remoteOid];
    const files = new Map<string, (string | undefined)[]>();
    await walk({ fs: this.fs, dir: "", trees: branches.map(ref => TREE({ ref })), map: async (path, entries) => {
      const types = new Set<string>();
      for (const entry of entries) if (entry) types.add(await entry.type());
      if (types.size === 1 && types.has("tree")) return;
      if (types.size !== 1 || !types.has("blob")) throw new Error(`无法合并不同类型的文件：${path}`);
      const versions = [];
      for (const entry of entries) versions.push(await entry?.oid());
      files.set(path, versions);
    } });
    for (const [path, versions] of files) {
      const oid = await this.mergeFileVersions(path, branches, versions, resolutionMap);
      if (oid) mergedFiles.set(path, oid);
    }

    if (state.mode === "index-replay") {
      if (!state.transactionId) throw new Error("冲突记录缺少同步事务标识");
      const mergedOid = await this.planResolution(state, mergedFiles);
      await checkpoint?.save(state.remoteOid, mergedOid);
      const changedPaths = await this.applyTeamCoreMergedSnapshot(mergedOid, state.remoteOid, state.localOid);
      await this.clearReplayConflict(state.transactionId, state.localOid);
      this.logger.debug("Resolved pull-first replay conflicts into the public index", {
        transactionId: state.transactionId,
        files: expected,
        changedPaths
      });
      return state.remoteOid;
    }
    const gitignore = mergedFiles.get(".gitignore");
    const mergedSharedPluginIds = gitignore
      ? readSharedPluginIdsFromGitignore(new TextDecoder().decode((await git.readBlob({ fs: this.fs, dir: "", oid: gitignore })).blob), this.configDir)
      : [];
    for (const path of mergedFiles.keys()) {
      if (!isManagedPath(path, this.configDir, mergedSharedPluginIds)) mergedFiles.delete(path);
    }
    const oid = await this.planResolution(state, mergedFiles);
    await this.guardPublicBlobs(new Map([...mergedFiles].filter(([path, oid]) => {
      const versions = files.get(path)!;
      return resolutionMap.has(path) || (oid !== versions[1] && oid !== versions[2]);
    })));
    const commit = await git.readCommit({ fs: this.fs, dir: "", oid });
    if (commit.commit.parent[0] !== state.localOid || commit.commit.parent[1] !== state.remoteOid) {
      throw new Error("冲突解决提交未包含完整的本地和远端历史，已停止同步");
    }
    await checkpoint?.save(state.localOid, oid);
    await this.integrateCommit(state.localOid, oid);
    await this.clearConflictState();
    this.logger.debug("Created conflict resolution commit", { oid, files: expected });
    return oid;
  }

  async conflictedFiles(): Promise<string[]> {
    const state = await this.readConflictState();
    if (!state) return [];
    const head = await git.resolveRef({ fs: this.fs, dir: "", ref: "HEAD" }).catch(() => undefined);
    if (head && head !== state.localOid) {
      const includesLocal = await git.isDescendent({ fs: this.fs, dir: "", oid: head, ancestor: state.localOid }).catch(() => false);
      const includesRemote = await git.isDescendent({ fs: this.fs, dir: "", oid: head, ancestor: state.remoteOid }).catch(() => false);
      if (includesLocal && includesRemote) {
        await this.clearConflictState();
        return [];
      }
    }
    return [...state.files];
  }

  async ensureGitignore(): Promise<boolean> {
    return writeSharedPluginIds(this.vault, this.configDir, this.sharedPluginIds);
  }

  async ensureAgentsGuide(): Promise<boolean> {
    return ensureAgentsGuide(this.vault, this.configDir);
  }

  private async currentSharedPluginIds(): Promise<readonly string[]> {
    // The ignore file is the source of truth. Re-read it before staging so a
    // remote checkout or a settings change cannot leave a stale constructor
    // snapshot capable of untracking shared plugin files.
    if (await this.vault.exists(".gitignore")) return readSharedPluginIds(this.vault, this.configDir);
    return this.sharedPluginIds;
  }

  async stageManagedChanges(excludedPaths: readonly string[] | (() => readonly string[]) = [], paths?: readonly string[]): Promise<string[]> {
    const sharedPluginIds = await this.currentSharedPluginIds();
    await this.repairPrivateIndexBoundary();
    const currentExcluded = (): Set<string> => new Set(
      (typeof excludedPaths === "function" ? excludedPaths() : excludedPaths).map(normalizeVaultPath)
    );
    const matrix = await this.publicStatusMatrix(sharedPluginIds, paths);
    const preserveDivergent = matrix.some(([, , , stage]) => stage === 3) && Boolean(await this.headOid());
    const changed: string[] = [];
    for (const [filepath, head, workdir, stage] of matrix) {
      if (currentExcluded().has(normalizeVaultPath(filepath))) {
        if (head !== stage) await git.resetIndex({ fs: this.fs, dir: "", filepath });
        continue;
      }
      if (isManagedPath(filepath, this.configDir, sharedPluginIds) && (head !== workdir || workdir !== stage)) {
        changed.push(filepath);
        // Stage 3 differs from both HEAD and disk, including when disk is
        // missing. Only history-aware reconciliation can discard these bytes.
        if (stage === 3 && (workdir === 0 || preserveDivergent)) continue;
        if (workdir === 0) await git.remove({ fs: this.fs, dir: "", filepath });
        // An index-only change is already Git's authoritative desired state.
        // In particular, this preserves a staged executable-bit change instead
        // of replacing it with whatever mode the current mount exposes.
        else if (head !== workdir) await git.add({ fs: this.fs, dir: "", filepath });
      } else if (!isManagedPath(filepath, this.configDir, sharedPluginIds) && (head !== 0 || stage !== 0)) {
        // Any path outside the synchronization boundary is removed from the
        // index without deleting its local bytes. This also repairs histories
        // produced by older clients that tracked private/config/asset paths.
        changed.push(filepath);
        await git.remove({ fs: this.fs, dir: "", filepath });
      }
    }
    const excludedAfterStaging = currentExcluded();
    const included = changed.filter((filepath) => !excludedAfterStaging.has(normalizeVaultPath(filepath)));
    for (const filepath of changed) {
      if (excludedAfterStaging.has(normalizeVaultPath(filepath))) {
        await git.resetIndex({ fs: this.fs, dir: "", filepath });
      }
    }
    return this.changedIndexPaths(included);
  }

  /**
   * Stages an event-derived batch without asking isomorphic-git to walk the
   * entire worktree. This is the normal synchronization path; the full public
   * recovery scan above is retained only for explicit recovery boundaries.
   */
  async stageManagedPaths(paths: readonly string[], excludedPaths: readonly string[] | (() => readonly string[]) = []): Promise<string[]> {
    const sharedPluginIds = await this.currentSharedPluginIds();
    await this.repairPrivateIndexBoundary();
    const excluded = new Set((typeof excludedPaths === "function" ? excludedPaths() : excludedPaths).map(normalizeVaultPath));
    const candidates = [...new Set(paths.map(normalizeVaultPath).filter(Boolean))].filter((path) => !isPrivatePath(path));
    const statusByPath = new Map((await this.publicStatusMatrix(sharedPluginIds, candidates))
      .map((entry) => [normalizeVaultPath(entry[0]), entry]));
    for (const path of candidates) {
      if (excluded.has(path)) {
        await git.resetIndex({ fs: this.fs, dir: "", filepath: path });
      } else if (isManagedPath(path, this.configDir, sharedPluginIds)) {
        const status = statusByPath.get(path);
        if (status && status[1] === status[2]) continue;
        if (await this.vault.exists(path)) await git.add({ fs: this.fs, dir: "", filepath: path });
        else await git.remove({ fs: this.fs, dir: "", filepath: path });
      } else {
        await git.remove({ fs: this.fs, dir: "", filepath: path });
      }
    }
    return this.changedIndexPaths(candidates.filter((path) => !excluded.has(path)));
  }

  /** Stage one public Vault event immediately; this is the durable public-change journal. */
  async stageManagedEventPath(path: string): Promise<void> {
    const filepath = normalizeVaultPath(path);
    if (!filepath || isPrivatePath(filepath)) return;
    const sharedPluginIds = await this.currentSharedPluginIds();
    if (!isManagedPath(filepath, this.configDir, sharedPluginIds)) return;
    await this.withHealthyIndex(async () => {
      if (await this.vault.exists(filepath)) {
        try {
          await git.add({ fs: this.fs, dir: "", filepath });
          return;
        } catch (error: unknown) {
          // A rename can overtake the original create/modify event. Only
          // reconcile its vanished source, never a missing Git object or I/O error.
          const failure = error as { code?: string; data?: { what?: string } } | undefined;
          if (failure?.code !== "NotFoundError" || failure.data?.what !== filepath || await this.vault.exists(filepath)) throw error;
        }
      }
      await git.remove({ fs: this.fs, dir: "", filepath });
    });
  }

  /**
   * Reconcile only the explicitly shared plugin folders with the index.
   *
   * Community plugins commonly write their own data.json through an adapter
   * or native module, bypassing Obsidian's Vault events.  Their files are
   * nevertheless part of the public boundary when the plugin is whitelisted.
   * This narrow scan is the recovery boundary for those direct writes; it does
   * not inspect notes, assets, private notes, personal plugins, or Team Core's
   * own local configuration.
   */
  async stageSharedPluginWorktreeChanges(): Promise<string[]> {
    const sharedPluginIds = await this.currentSharedPluginIds();
    if (!sharedPluginIds.length) return [];
    // Known index/HEAD paths are consulted only after a change is detected,
    // so a deleted config file can be removed from the index too.
    const candidates = await this.sharedPluginWorktreePaths(sharedPluginIds, true);
    if (!candidates.length) return [];
    // Direct writes can keep both size and mtime. Compare actual bytes to
    // the index, but avoid rewriting the index for every unchanged plugin.
    const indexed = new Map<string, string>();
    const wanted = new Set(candidates);
    await this.withHealthyIndex(() => walk({ fs: this.fs, dir: "", trees: [STAGE()], map: async (path, [entry]) => {
      if (entry && wanted.has(path) && await entry.type() === "blob") indexed.set(path, await entry.oid());
    } }));
    for (const path of candidates) {
      if (await this.vault.exists(path)) {
        if (indexed.has(path) && (await git.hashBlob({ object: new Uint8Array(await this.vault.read(path)) })).oid === indexed.get(path)) continue;
        await git.add({ fs: this.fs, dir: "", filepath: path });
      } else if (indexed.has(path)) {
        const original = await this.readHeadFile(path);
        if (original && (await git.hashBlob({ object: new Uint8Array(original) })).oid === indexed.get(path)) {
          await git.remove({ fs: this.fs, dir: "", filepath: path });
        }
      }
    }
    return this.changedIndexPaths(candidates);
  }

  /** Cheap directory fingerprint for background shared-plugin polling. */
  /** Removes legacy Git-tracked plugin files from the Git index while leaving local files untouched. */
  async untrackLegacySharedPlugins(): Promise<string[]> {
    if (!(await this.exists())) return [];
    const indexed = await git.listFiles({ fs: this.fs, dir: "" });
    const removed: string[] = [];
    for (const rawPath of indexed) {
      const path = normalizeVaultPath(rawPath);
      if (!isPotentialPluginPath(path, this.configDir)) continue;
      await git.remove({ fs: this.fs, dir: "", filepath: path });
      removed.push(path);
    }
    return removed;
  }

  async sharedPluginWorktreeFingerprint(): Promise<string> {
    const sharedPluginIds = await this.currentSharedPluginIds();
    const candidates = await this.sharedPluginWorktreePaths(sharedPluginIds);
    const parts: string[] = [];
    for (const path of candidates) {
      const stat = await this.vault.stat(path);
      parts.push(`${path}\u0000${stat?.type ?? "missing"}\u0000${stat?.size ?? -1}\u0000${stat?.mtime ?? -1}`);
    }
    return parts.join("\u0001");
  }

  private async sharedPluginWorktreePaths(sharedPluginIds: readonly string[], includeKnownGitPaths = false): Promise<string[]> {
    const config = normalizeVaultPath(this.configDir);
    const roots = sharedPluginIds.map((id) => `${config}/plugins/${id}`);
    if (!roots.length) return [];
    const candidates = new Set<string>();
    const collectKnownPaths = (paths: readonly string[]): void => {
      for (const rawPath of paths) {
        const path = normalizeVaultPath(rawPath);
        if (isSharedPluginPath(path, this.configDir, sharedPluginIds)) candidates.add(path);
      }
    };
    if (includeKnownGitPaths) {
      collectKnownPaths(await this.withHealthyIndex(() => git.listFiles({ fs: this.fs, dir: "" })));
      collectKnownPaths(await git.listFiles({ fs: this.fs, dir: "", ref: "HEAD" }).catch(() => [] as string[]));
    }
    const collectWorktreePaths = async (folder: string): Promise<void> => {
      const entries = await this.vault.list(folder).catch(() => undefined);
      if (!entries) return;
      collectKnownPaths(entries.files);
      await Promise.all(entries.folders.map((child) => collectWorktreePaths(normalizeVaultPath(child))));
    };
    await Promise.all(roots.map((root) => collectWorktreePaths(root)));
    return [...candidates].sort();
  }

  /** A raw journal read must stay available during conflict/checkpoint recovery.
   * At stable boundaries, verify just the outgoing paths against actual bytes. */
  async listPublicStagedChanges(reconcile = false, committing = false): Promise<PublicWorktreeChange[]> {
    const changes = await this.withHealthyIndex(() => this.readPublicStagedChanges());
    if (!reconcile || !changes.length) return changes;
    const candidates = new Set(changes.map(c => c.path));
    const head = await this.headOid();
    if (!head || await this.readConflictState()) return changes;
    const original = await this.vault.read(INDEX_PATH);
    const delta = new Map<string, IndexEntry | undefined>();
    const stale = new Map<string, { head?: IndexEntry; staged: string; mode: number }>();
    const proven = new Map<string, number>();
    const missing = new Set<string>();
    const parents = treeParents(candidates);
    await walk({ fs: this.fs, dir: "", trees: [TREE({ ref: head }), STAGE()], map: async (path, [base, staged]) => {
      if (!candidates.has(path)) return parents.has(path) ? undefined : null;
      if (!base && staged && await staged.type() === "blob") {
        // An old index can also *add back* a file deleted or moved by a peer.
        // Only a previous blob at this exact path proves it is recoverable.
        const oid = await staged.oid();
        if (await this.localBlobOid(path) !== oid) stale.set(path, { staged: oid, mode: await staged.mode() });
        return;
      }
      if (!base || await base.type() !== "blob") return;
      const entry = { filepath: path, oid: await base.oid(), mode: await base.mode() };
      if (!staged) { delta.set(path, entry); missing.add(path); }
      else if (await staged.oid() !== entry.oid && await this.localBlobOid(path) !== await staged.oid()) {
        stale.set(path, { head: entry, staged: await staged.oid(), mode: entry.mode });
      }
      return undefined;
    } });
    // Never remove a unique staged edit just because the file was reverted.
    // A former HEAD blob is recoverable from history, unlike a third version.
    if (stale.size) {
      const cache = {};
      for (const { oid } of await git.log({ fs: this.fs, dir: "", ref: head, depth: 32, cache })) {
        if (!stale.size) break;
        if (oid === head) continue;
        await walk({ fs: this.fs, dir: "", trees: [TREE({ ref: oid })], cache, map: async (path, [entry]) => {
          const candidate = stale.get(path);
          if (!candidate) return parents.has(path) ? undefined : null;
          if (entry && await entry.oid() === candidate.staged) {
            delta.set(path, candidate.head);
            proven.set(path, candidate.mode);
            stale.delete(path);
          }
          return undefined;
        } });
      }
    }
    for (const [path, candidate] of stale) {
      if (!candidate.head || !await this.vault.exists(path)) {
        throw new Error(`暂存内容与本地不一致，已停止同步并保留暂存内容：${path}`);
      }
    }
    for (const [path, target] of delta) {
      const local = await this.localBlobOid(path);
      if (!local) {
        if (target && !missing.has(path)) throw new Error(`暂存记录与本地文件不一致，已停止同步：${path}`);
        if (target) delta.delete(path);
        continue;
      }
      if (!committing && local !== target?.oid) {
        // Restage a missed edit only over a missing or proven historical entry.
        const blob = new Uint8Array(await this.vault.read(path));
        const oid = await git.writeBlob({ fs: this.fs, dir: "", blob });
        if (oid === local) { delta.set(path, { filepath: path, mode: target?.mode ?? proven.get(path)!, oid }); continue; }
      }
      if (local !== target?.oid) {
        throw new Error(`暂存记录与本地文件不一致，已停止同步以保护新修改：${path}`);
      }
    }
    if (!delta.size) return changes;
    if (await this.headOid() !== head) throw new Error("核对暂存记录期间 HEAD 已变化，请重试");
    await installIndexDelta(this.vault, original, delta);
    this.logger.warn("Reconciled stale public index entries against HEAD and local bytes", { count: delta.size });
    return this.readPublicStagedChanges();
  }

  private async localBlobOid(path: string): Promise<string | undefined> {
    if (!await this.vault.exists(path)) return undefined;
    return (await git.hashBlob({ object: new Uint8Array(await this.vault.read(path)) })).oid;
  }

  private async readPublicStagedChanges(): Promise<PublicWorktreeChange[]> {
    const sharedPluginIds = await this.currentSharedPluginIds();
    const changes = await walk({
      fs: this.fs,
      dir: "",
      trees: [TREE({ ref: "HEAD" }), STAGE()],
      map: async (path, [head, stage]) => {
        if (path === ".") return undefined;
        const entry = head ?? stage;
        if (!entry) return undefined;
        if (await entry.type() === "tree") return isPrivatePath(normalizeVaultPath(path)) ? null : undefined;
        if (!isManagedPath(path, this.configDir, sharedPluginIds)) return undefined;
        if (head && stage && await head.oid() === await stage.oid() && await head.mode() === await stage.mode()) return undefined;
        return {
          path: normalizeVaultPath(path),
          status: !stage ? "deleted" : !head ? "added" : "modified"
        } satisfies PublicWorktreeChange;
      }
    }) as PublicWorktreeChange[];
    return changes.sort((left, right) => left.path.localeCompare(right.path));
  }

  async hasStagedPublicChanges(): Promise<boolean> {
    return (await this.listPublicStagedChanges()).length > 0;
  }

  /**
   * Checks whether a fetched remote can be merged while the current public
   * index is temporarily checkpointed. Same-path changes are allowed because
   * the checkpoint is replayed with a real three-way merge; only unstaged
   * worktree drift is rejected because it is not represented by the index.
   */
  async assessPullFirstStash(): Promise<PullFirstStashAssessment> {
    const local = await git.resolveRef({ fs: this.fs, dir: "", ref: "HEAD" }).catch(() => undefined);
    const remote = await git.resolveRef({ fs: this.fs, dir: "", ref: `refs/remotes/origin/${DEFAULT_BRANCH}` }).catch(() => undefined);
    if (!local || !remote || local === remote) return { remoteChanged: false, canStash: false };
    const remotePaths = await this.changedTreePaths(local, remote);
    if (!remotePaths.length) return { remoteChanged: false, canStash: false };
    const staged = await this.listPublicStagedChanges();
    if (!staged.length) return { remoteChanged: true, canStash: false, reason: "没有本地公共修改" };
    const fastForward = await git.isDescendent({ fs: this.fs, dir: "", oid: remote, ancestor: local }).catch(() => false);
    if (!fastForward) {
      return { remoteChanged: true, canStash: false, reason: "本地与远端已产生提交分叉，先沿用现有提交级冲突流程" };
    }
    if (await this.hasUnstagedPublicChanges()) {
      return { remoteChanged: true, canStash: false, reason: "存在尚未进入 Git 暂存区的公共修改" };
    }
    return { remoteChanged: true, canStash: true };
  }

  /** Paths a fetched remote would materialize into the managed worktree. */
  async remoteChangedPaths(): Promise<string[]> {
    const local = await git.resolveRef({ fs: this.fs, dir: "", ref: "HEAD" }).catch(() => undefined);
    const remote = await git.resolveRef({ fs: this.fs, dir: "", ref: `refs/remotes/origin/${DEFAULT_BRANCH}` }).catch(() => undefined);
    if (!local || !remote || local === remote) return [];
    return this.changedTreePaths(local, remote);
  }

  private async writeRefOnce(ref: string, value: string, force = false): Promise<void> {
    // isomorphic-git retries *any* failed write after mkdir. Our adapter
    // already creates parents. Don't replay a failed ref update against a
    // branch that may have changed since we checked it.
    const { promises } = this.fs;
    let attempt: Promise<void> | undefined;
    const writeFile: typeof promises.writeFile = (...args) => attempt ??= promises.writeFile(...args);
    const fs = { promises: { ...promises, writeFile } };
    await git.writeRef({ fs, dir: "", ref, value, force });
  }

  /** Create a single-use Team Core checkpoint without touching refs/stash or its reflog. */
  async createTeamCoreStash(transactionId: string): Promise<string> {
    if (!/^[a-f0-9]{24}$/i.test(transactionId)) throw new Error("同步暂存事务标识无效");
    // Snapshot the index only. A generic stash scans the whole worktree and
    // can silently absorb an edit made after the unstaged-change check.
    const base = await this.headOid();
    if (!base) throw new Error("同步暂存缺少基线提交");
    const username = this.settings.gitUsername.trim() || "unknown";
    const email = `${username.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")}@knowledgebase.local`;
    const oid = await git.commit({ fs: this.fs, dir: "", noUpdateBranch: true, parent: [base], disallowEmpty: true,
      message: `Team Core sync ${transactionId}: index`, author: { name: username, email } });
    await this.validateManagedTree(oid);
    if (await this.headOid() !== base) throw new Error("创建同步暂存期间 HEAD 已变化，已停止写入");
    const paths = await this.changedTreePaths(base, oid);
    await this.writeRefOnce(this.teamCoreStashRef(transactionId), oid);
    // Until the checkpoint can be located by a cold start, the worktree and
    // index may be the only recoverable copies of these edits.
    if (!await this.findTeamCoreStash(transactionId, oid, base)) throw new Error("同步暂存引用未落盘，已保留本地修改");
    await this.materializeIndexTreePaths(base, paths, oid);
    const verified = await this.findTeamCoreStash(transactionId, oid, base);
    if (!verified) throw new Error("创建同步暂存后无法验证临时引用，已停止继续同步");
    return verified;
  }

  async findTeamCoreStash(transactionId: string, expectedOid?: string, expectedBase?: string): Promise<string | undefined> {
    const ref = this.teamCoreStashRef(transactionId);
    const oid = await git.resolveRef({ fs: this.fs, dir: "", ref }).catch(async (error: unknown) => {
      if (error && typeof error === "object" && "code" in error && error.code === "NotFoundError"
        && !await this.vault.exists(`.git/${ref}`)) return undefined;
      throw error;
    });
    if (!oid) return undefined;
    const { commit } = await git.readCommit({ fs: this.fs, dir: "", oid });
    if ((expectedOid && oid !== expectedOid) || (expectedBase && commit.parent[0] !== expectedBase)
      || !commit.message.startsWith(`Team Core sync ${transactionId}:`)) {
      throw new Error("同步暂存与事务记录不匹配，已停止恢复并保留暂存");
    }
    return oid;
  }

  /**
   * A recovery probe for the narrow interruption window after stash apply.
   * The transaction is considered restored only if all paths contained by the
   * stash have reached its final index tree; partial application stays
   * recoverable and is never applied a second time automatically.
   */
  async isTeamCoreStashRestored(stashOid: string): Promise<boolean> {
    const stash = await git.readCommit({ fs: this.fs, dir: "", oid: stashOid });
    const baseOid = stash.commit.parent?.[0];
    if (!baseOid) return false;
    const paths = await this.changedTreePaths(baseOid, stashOid);
    return this.indexMatchesTreePaths(stashOid, paths);
  }

  async teamCoreStashPaths(stashOid: string): Promise<string[]> {
    return this.changedTreePaths(await this.stashBaseOid(stashOid), stashOid);
  }

  /**
   * Merge the local checkpoint commit into the already-integrated remote HEAD
   * without moving the current branch. The returned commit is only a durable
   * carrier for the resulting tree; it is never pushed as repository history.
   */
  async planTeamCoreStashReplay(transactionId: string, stashOid: string): Promise<TeamCoreReplayPlan> {
    if (!(await this.findTeamCoreStash(transactionId, stashOid))) {
      throw new Error("同步暂存已改变或不属于 Team Core，拒绝执行三方恢复");
    }
    const remoteOid = await this.headOid();
    if (!remoteOid) throw new Error("无法读取远端合并后的本地 HEAD");
    const currentBranch = await git.currentBranch({ fs: this.fs, dir: "", fullname: false }).catch(() => undefined);
    const username = this.settings.gitUsername.trim() || "unknown";
    const email = `${username.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")}@knowledgebase.local`;
    try {
      const result = await git.merge({
        fs: this.fs,
        dir: "",
        ours: currentBranch ? `refs/heads/${currentBranch}` : "HEAD",
        theirs: this.teamCoreStashRef(transactionId),
        fastForward: false,
        noUpdateBranch: true,
        abortOnConflict: true,
        message: `Team Core replay ${transactionId}`,
        author: { name: username, email },
        committer: { name: username, email },
        mergeDriver: (params) => teamCoreMergeDriver(params, this.configDir)
      });
      const mergedOid = result.oid ?? (result.alreadyMerged ? remoteOid : undefined);
      if (!mergedOid) throw new Error("三方合并未生成可恢复的结果快照");
      await this.validateManagedTree(mergedOid);
      return { remoteOid, mergedOid, conflicts: [] };
    } catch (error) {
      const conflicts = conflictFilesFromError(error);
      if (!conflicts.length) throw error;
      await this.writeConflictState({
        version: 1,
        localOid: stashOid,
        remoteOid,
        headOid: remoteOid,
        mode: "index-replay",
        transactionId,
        files: conflicts,
        detectedAt: new Date().toISOString()
      });
      this.logger.warn("Pull-first checkpoint replay requires conflict resolution", { transactionId, files: conflicts });
      return { remoteOid, conflicts };
    }
  }

  /** Idempotently materialize a planned three-way tree as HEAD ↔ index changes. */
  async applyTeamCoreMergedSnapshot(mergedOid: string, expectedHead?: string, expectedStash?: string): Promise<string[]> {
    const head = await this.headOid();
    if (!head) throw new Error("无法读取当前 HEAD，拒绝恢复三方合并结果");
    if (expectedHead && head !== expectedHead) throw new Error("恢复期间 HEAD 已变化，已保留同步暂存");
    if (expectedStash && mergedOid === head && !await git.isDescendent({ fs: this.fs, dir: "", oid: head, ancestor: expectedStash })) {
      throw new Error("合并快照与同步暂存不匹配，已停止恢复");
    }
    if (expectedStash && mergedOid !== head) {
      const { commit } = await git.readCommit({ fs: this.fs, dir: "", oid: mergedOid });
      if (commit.parent.length !== 2 || commit.parent[0] !== head || commit.parent[1] !== expectedStash) {
        throw new Error("合并快照与同步暂存不匹配，已停止恢复");
      }
    }
    await this.validateManagedTree(mergedOid);
    const paths = await this.changedTreePaths(head, mergedOid);
    // A replay can have an empty delta even when the pull added files. An
    // interrupted older installation may have advanced HEAD with a partial
    // index. Check those paths before releasing the only recovery point.
    if (expectedStash) {
      const base = await this.stashBaseOid(expectedStash);
      const replayed = new Set(paths);
      const incoming = (await this.changedTreePaths(base, head)).filter(path => !replayed.has(path));
      await this.verifyIntegratedIndex(base, head, incoming);
    }
    await this.materializeIndexTreePaths(mergedOid, paths, head);
    return paths;
  }

  async isTeamCoreMergedSnapshotApplied(mergedOid: string): Promise<boolean> {
    const head = await this.headOid();
    if (!head) return false;
    const paths = await this.changedTreePaths(head, mergedOid);
    return this.indexMatchesTreePaths(mergedOid, paths);
  }

  async applyTeamCoreStash(transactionId: string, stashOid: string): Promise<void> {
    if (!(await this.findTeamCoreStash(transactionId, stashOid))) {
      throw new Error("同步暂存已改变或不属于 Team Core，已停止恢复以保护本地修改");
    }
    const base = await this.stashBaseOid(stashOid);
    const paths = await this.changedTreePaths(base, stashOid);
    await this.materializeIndexTreePaths(stashOid, paths, base);
    if (!await this.isTeamCoreStashRestored(stashOid)) {
      throw new Error("同步暂存只恢复了一部分文件，已保留恢复点；请使用冲突编辑器或重新启动插件继续处理");
    }
  }

  async dropTeamCoreStash(transactionId: string, stashOid: string): Promise<void> {
    if (!(await this.findTeamCoreStash(transactionId, stashOid))) {
      throw new Error("同步暂存已改变或不属于 Team Core，拒绝删除");
    }
    await git.deleteRef({ fs: this.fs, dir: "", ref: this.teamCoreStashRef(transactionId) });
  }

  /** Scan immutable Git bytes, even if a newer edit has already replaced the working file. */
  private async guardPublicBlobs(blobs: ReadonlyMap<string, string>): Promise<void> {
    let current: { path: string; data: ArrayBuffer } | undefined;
    const read = async (path: string) => {
      if (current?.path === path) return current.data;
      const oid = blobs.get(path);
      if (!oid) throw new Error(`找不到待提交的 Git 对象：${path}`);
      const data = copyToArrayBuffer((await git.readBlob({ fs: this.fs, dir: "", oid })).blob);
      current = { path, data };
      return data;
    };
    const violations = await validatePublicChangesBeforeCommit({
      read, stat: async path => ({ type: "file", size: (await read(path)).byteLength, mtime: 0 })
    }, [...blobs.keys()], this.settings, this.configDir);
    if (violations.length) throw new Error(formatSyncGuardError(violations));
  }

  /**
   * Build the message from the repaired, final index when the caller wants to
   * describe a file count. Event queues are only scheduling hints and can be
   * coalesced, rewritten, or eliminated by a remote replay.
   */
  async commitStaged(message: string | ((changes: readonly PublicWorktreeChange[]) => string)): Promise<string | undefined> {
    await this.repairIndexBoundary();
    const changed = await this.listPublicStagedChanges(true, true);
    if (!changed.length) return undefined;
    return this.commitIndex(typeof message === "function" ? message(changed) : message, changed.map(change => change.path));
  }

  async commitAuthorMigration(base: string, expected: ReadonlyMap<string, string | undefined>) {
    if (!expected.size) return;
    if (await this.headOid() !== base) throw new Error("迁移期间 HEAD 已变化");
    for (const path of expected.keys()) await this.stageManagedEventPath(path);
    return this.commitIndex(AUTHOR_MIGRATION_MESSAGE, [...expected.keys()], {base,expected});
  }

  private async commitIndex(message: string, files: readonly string[], migration?: {base:string; expected:ReadonlyMap<string,string | undefined>}): Promise<string> {
    const username = this.settings.gitUsername.trim() || "unknown";
    const email = `${username.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")}@knowledgebase.local`;
    const ref = await git.currentBranch({ fs: this.fs, dir: "", fullname: true });
    if (!ref?.startsWith("refs/heads/")) throw new Error("无法确定本地分支，已停止提交");
    const head = await this.headOid();
    const oid = await git.commit({ fs: this.fs, dir: "", message, author: { name: username, email }, noUpdateBranch: true });
    const { commit } = await git.readCommit({ fs: this.fs, dir: "", oid });
    if (commit.parent[0] !== head) throw new Error("提交期间 HEAD 已变化，请重新同步");
    await this.validateManagedTree(oid);
    const blobs = new Map<string, string>();
    const deletions: string[] = [];
    await walk({ fs: this.fs, dir: "", trees: [TREE({ ref: oid }), TREE({ ref: head ?? "HEAD" })], map: async (path, [next, previous]) => {
      if (!next) {
        if (previous && await previous.type() === "blob") deletions.push(path);
        return undefined;
      }
      if (previous && await next.oid() === await previous.oid()) return null;
      if (await next.type() === "blob") blobs.set(path, await next.oid());
      return undefined;
    } });
    if (migration) {
      const {base,expected} = migration;
      if (head !== base || expected.size !== blobs.size + deletions.length) throw new Error("迁移期间暂存区已变化，已停止提交");
      for (const [path,text] of expected) {
        if (path === FILE_AUTHORS_PATH && text === undefined && deletions.includes(path)) continue;
        if (!blobs.has(path) || text === undefined || await this.readMigrationText(oid,path) !== text ||
          (path !== FILE_AUTHORS_PATH && !isAuthorMigration(await this.readMigrationText(base,path),text))) {
          throw new Error(`迁移包含其他改动，已停止提交：${path}`);
        }
      }
    }
    await this.guardPublicBlobs(blobs);
    // The immutable candidate can differ from the index we reviewed if an
    // edit raced commit creation. Never publish an older or vanished file.
    for (const [path, staged] of blobs) {
      if (await this.localBlobOid(path) !== staged) throw new Error(`暂存内容与本地不一致，已阻止提交：${path}`);
    }
    const shared = await this.currentSharedPluginIds();
    for (const path of deletions) {
      if (isManagedPath(path, this.configDir, shared) && await this.vault.exists(path)) {
        throw new Error(`提交前发现文件仍在本地，已阻止删除：${path}`);
      }
    }
    if (await this.headOid() !== head || await git.currentBranch({ fs: this.fs, dir: "", fullname: true }) !== ref) {
      throw new Error("提交期间本地分支已变化，请重新同步");
    }
    await this.writeRefOnce(ref, oid, true);
    if (await this.headOid() !== oid || await git.currentBranch({ fs: this.fs, dir: "", fullname: true }) !== ref) {
      throw new Error("提交后本地分支校验失败，已停止发布");
    }
    this.logger.debug("Created Git commit from staged public changes", { oid, files });
    return oid;
  }

  async commit(message: string, excludedPaths: readonly string[] | (() => readonly string[]) = [], paths?: readonly string[]): Promise<string | undefined> {
    const changed = paths ? await this.stageManagedPaths(paths, excludedPaths) : await this.stageManagedChanges(excludedPaths);
    if (!changed.length) return undefined;
    await this.repairIndexBoundary();
    return this.commitIndex(message, changed);
  }

  /** The cycle already prepared the worktree. Only a live advertisement that
   * agrees with both local refs can replace an actual pack negotiation. */
  async refreshRemote(): Promise<string | undefined> {
    const head = await this.headOid();
    const tracking = await git.resolveRef({ fs: this.fs, dir: "", ref: `refs/remotes/origin/${DEFAULT_BRANCH}` }).catch(() => undefined);
    if (head && head === tracking && (await this.remoteInfo()).heads[DEFAULT_BRANCH] === head) return head;
    return this.fetch();
  }

  async fetch(): Promise<string | undefined> {
    const startedAt = Date.now();
    await this.ensureRemote();
    const preparedAt = Date.now();
    const remoteRef = `refs/remotes/origin/${DEFAULT_BRANCH}`;
    const before = await git.resolveRef({ fs: this.fs, dir: "", ref: remoteRef }).catch(() => undefined);
    let lastProgress: Pick<GitProgressEvent, "phase" | "loaded" | "total"> | undefined;
    const result = await git.fetch({
      ...(await this.gitOptions()),
      remote: "origin",
      ref: DEFAULT_BRANCH,
      singleBranch: true,
      prune: false,
      onProgress: (event) => { lastProgress = { phase: event.phase, loaded: event.loaded, total: event.total }; }
    });
    const after = await git.resolveRef({ fs: this.fs, dir: "", ref: remoteRef }).catch(() => undefined);
    this.logger.debug("Git fetch completed", {
      durationMs: Date.now() - startedAt,
      repositoryPreparationMs: preparedAt - startedAt,
      transferAndPackProcessingMs: Date.now() - preparedAt,
      remoteRefChanged: before !== after,
      ...(lastProgress ? { progress: lastProgress } : {})
    });
    if (result.fetchHead && result.fetchHead !== after) throw new Error("远端提交与本地跟踪分支不一致，请重试同步");
    return result.fetchHead ?? undefined;
  }

  async mergeRemote(save?: (baseOid: string, remoteOid: string) => Promise<void>): Promise<{ merged: boolean; conflicts: string[] }> {
    const pendingConflicts = await this.conflictedFiles();
    if (pendingConflicts.length) return { merged: false, conflicts: pendingConflicts };
    const remote = await git.resolveRef({ fs: this.fs, dir: "", ref: `refs/remotes/origin/${DEFAULT_BRANCH}` }).catch(() => undefined);
    const local = await git.resolveRef({ fs: this.fs, dir: "", ref: "HEAD" }).catch(() => undefined);
    if (!remote || !local || remote === local) return { merged: false, conflicts: [] };
    await this.validateRemoteMergeBoundary(local, remote);
    const currentBranch = await git.currentBranch({ fs: this.fs, dir: "", fullname: false }).catch(() => undefined);
    try {
      const username = this.settings.gitUsername.trim() || "unknown";
      const email = `${username.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")}@knowledgebase.local`;
      const result = await git.merge({
        fs: this.fs,
        dir: "",
        // Plan first. The branch pointer is the final commit point, after
        // every changed path has been reconciled with the working tree.
        noUpdateBranch: true,
        ours: currentBranch ? `refs/heads/${currentBranch}` : undefined,
        theirs: `refs/remotes/origin/${DEFAULT_BRANCH}`,
        fastForward: true,
        message: "Merge remote changes",
        author: { name: username, email },
        committer: { name: username, email },
        mergeDriver: (params) => teamCoreMergeDriver(params, this.configDir)
      });
      const conflicts = (result as { conflictedFiles?: string[] }).conflictedFiles ?? [];
      if (!conflicts.length && !result.alreadyMerged) {
        if (!result.oid) throw new Error("无法取得远端合并结果");
        await save?.(local, result.oid);
        await this.integrateCommit(local, result.oid);
      }
      await this.clearConflictState();
      return { merged: true, conflicts };
    } catch (error) {
      const conflicts = conflictFilesFromError(error);
      if (conflicts.length) {
        await this.writeConflictState({ version: 1, localOid: local, remoteOid: remote, files: conflicts, detectedAt: new Date().toISOString() });
        this.logger.warn("Git merge blocked by conflicts", { files: conflicts });
        return { merged: false, conflicts };
      }
      throw error;
    }
  }

  /** Resume only the recorded integration. Once HEAD moved, newer edits belong
   * to the next run and must not be rematerialized from the result tree. */
  async integrateCommit(before: string, after: string): Promise<void> {
    const head = await this.headOid();
    if (head === after) {
      await this.verifyIntegratedIndex(before, after, await this.changedTreePaths(before, after));
      return;
    }
    if (head !== before || !await git.isDescendent({ fs: this.fs, dir: "", oid: after, ancestor: before })) {
      throw new Error("恢复期间 HEAD 已变化或合并目标不匹配，已停止写入");
    }
    const ref = await git.currentBranch({ fs: this.fs, dir: "", fullname: true });
    if (!ref || !ref.startsWith("refs/heads/")) throw new Error("无法确定本地分支，已停止写入");
    const changed = await this.changedTreePaths(before, after);
    await this.materializeIndexTreePaths(after, changed, before, true);
    if (await this.headOid() !== before || await git.currentBranch({ fs: this.fs, dir: "", fullname: true }) !== ref) {
      throw new Error("合并期间本地分支已变化，已停止更新 HEAD");
    }
    await this.writeRefOnce(ref, after, true);
    if (await this.headOid() !== after) throw new Error("合并后 HEAD 校验失败，已保留同步恢复点");
  }

  private async verifyIntegratedIndex(before: string, head: string, paths: readonly string[]): Promise<void> {
    if (!paths.length) return;
    const original = await this.indexSnapshot();
    const delta = new Map<string, IndexEntry | undefined>();
    if (!await this.indexMatchesTreePaths(head, paths, before, delta)) {
      throw new Error("远端合并后暂存内容已变化，已保留同步恢复点");
    }
    if (!delta.size) return;
    const { sharedPluginIds } = await this.validateManagedTree(head);
    for (const [path, target] of delta) {
      if (isManagedPath(path, this.configDir, sharedPluginIds) && await this.localBlobOid(path) !== target?.oid) {
        throw new Error(`合并后本地文件已变化，已保留同步恢复点：${path}`);
      }
    }
    if (await this.headOid() !== head) throw new Error("恢复期间 HEAD 已变化，已停止写入");
    await installIndexDelta(this.vault, original, delta);
  }

  /** Walk only differing Git trees; equal directory OIDs prune whole subtrees. */
  private async changedTreePaths(before: string, after: string): Promise<string[]> {
    const changed = (await walk({
      fs: this.fs,
      dir: "",
      trees: [TREE({ ref: before }), TREE({ ref: after })],
      map: async (path, [previous, current]) => {
        const entry = previous ?? current;
        if (!entry) return undefined;
        if (await entry.type() === "tree") {
          if (previous && current && await previous.oid() === await current.oid()) return null;
          return undefined;
        }
        return previous && current && await previous.oid() === await current.oid() && await previous.mode() === await current.mode()
          ? undefined
          : normalizeVaultPath(path);
      }
    }) as string[] | undefined) ?? [];
    return changed.map(normalizeVaultPath).sort();
  }

  /** On restart each path may be at either checkpoint, never a third staged version. */
  private async indexMatchesTreePaths(treeOid: string, paths: readonly string[], sourceOid?: string, delta?: Map<string, IndexEntry | undefined>): Promise<boolean> {
    if (!paths.length) return true;
    const wanted = new Set(paths);
    const parents = treeParents(wanted);
    const trees = [STAGE(), TREE({ ref: treeOid })];
    if (sourceOid) trees.push(TREE({ ref: sourceOid }));
    // A deleted path is absent from both walkers, so map will not visit it.
    let matches = true;
    await this.withHealthyIndex(() => walk({
      fs: this.fs,
      dir: "",
      trees,
      map: async (path, [stage, tree, source]) => {
        if (!wanted.has(path)) return parents.has(path) ? undefined : null;
        const same = async (entry: typeof tree) => !entry || !stage ? !entry && !stage
          : await stage.oid() === await entry.oid() && await stage.mode() === await entry.mode();
        if (!await same(tree)) {
          if (!sourceOid || !await same(source)) matches = false;
          else if (delta) delta.set(path, tree ? { filepath: path, oid: await tree.oid(), mode: await tree.mode() } : undefined);
        }
        return undefined;
      }
    }));
    return matches;
  }

  private teamCoreStashRef(transactionId: string): string {
    return `refs/team-core/sync/${transactionId}`;
  }

  private async stashBaseOid(stashOid: string): Promise<string> {
    const stash = await git.readCommit({ fs: this.fs, dir: "", oid: stashOid });
    const base = stash.commit.parent?.[0];
    if (!base) throw new Error("同步暂存缺少基线提交，无法安全恢复");
    return base;
  }

  /**
   * Materialize only paths allowed by the source/target Git trees and set
   * their exact index entries. The whitelist itself can change in the same
   * replay, so worktree-derived plugin IDs are not authoritative here.
   */
  private async materializeIndexTreePaths(treeOid: string, paths: readonly string[], sourceTreeOid: string, integrating = false): Promise<void> {
    if (!paths.length) return;
    const targetTree = await this.validateManagedTree(treeOid);
    const sourceTree = await this.validateManagedTree(sourceTreeOid);
    const source = new Set(sourceTree.files);
    const tracked = new Set(targetTree.files);
    const original = await this.indexSnapshot();
    const delta = new Map<string, IndexEntry | undefined>();
    if (!await this.indexMatchesTreePaths(treeOid, paths, sourceTreeOid, delta)) {
      throw new Error("同步期间 Git 索引已变化，已保留暂存修改和恢复点");
    }
    for (const path of [...new Set(paths.map(normalizeVaultPath).filter(Boolean))].sort()) {
      const targetManaged = isManagedPath(path, this.configDir, targetTree.sharedPluginIds);
      const sourceManaged = isManagedPath(path, this.configDir, sourceTree.sharedPluginIds);
      if (tracked.has(path) ? !targetManaged : !targetManaged && !sourceManaged) {
        throw new Error(`同步暂存包含禁止同步路径：${path}`);
      }
      if (integrating && !targetManaged) {
        // A plugin removed from the whitelist is now personal. Untrack only.
        continue;
      }
      // A restart may find a partially written tree, or newer user edits. Only
      // source -> target and target -> target are safe; never overwrite a third value.
      const read = async (oid: string) => (await git.readBlob({ fs: this.fs, dir: "", oid, filepath: path })).blob;
      const before = source.has(path) ? await read(sourceTreeOid) : undefined;
      const after = tracked.has(path) ? await read(treeOid) : undefined;
      const readLocal = async () => await this.vault.exists(path) ? new Uint8Array(await this.vault.read(path)) : undefined;
      let local = await readLocal();
      const matches = (blob?: Uint8Array) => local === undefined ? blob === undefined
        : blob?.length === local.length && local.every((byte, i) => byte === blob[i]);
      const applied = matches(after);
      if (!applied && !matches(before)) throw new Error(`同步暂存期间文件已变化，已保留本地修改和恢复点：${path}`);
      if (applied) continue;
      if (after) await this.vault.write(path, copyToArrayBuffer(after));
      else await this.vault.remove(path);
      local = await readLocal();
      if (!matches(after)) throw new Error(`文件写入后校验失败，已保留同步恢复点：${path}`);
    }
    // The journal still owns the whole transition here. Only advance HEAD or
    // release the stash after every changed entry is visible in a fresh read.
    await installIndexDelta(this.vault, original, delta);
    if (!await this.indexMatchesTreePaths(treeOid, paths)) throw new Error("Git 索引与目标快照不一致，已保留同步恢复点");
  }

  private async hasUnstagedPublicChanges(): Promise<boolean> {
    const sharedPluginIds = await this.currentSharedPluginIds();
    const matrix = await this.publicStatusMatrix(sharedPluginIds);
    return matrix.some(([path, _head, workdir, stage]) => (
      isManagedPath(path, this.configDir, sharedPluginIds) && workdir !== stage
      && !(this.retiringPlugins && isSharedPluginPath(path, this.configDir, sharedPluginIds))
    ));
  }

  /**
   * A normal remote merge validates only the changed tree paths. Changing the
   * shared-plugin whitelist changes the path policy itself, so it deliberately
   * falls back to the full remote-tree validation boundary.
   */
  private async validateRemoteMergeBoundary(local: string, remote: string): Promise<void> {
    const changed = await this.changedTreePaths(local, remote);
    if (changed.includes(".gitignore") || changed.includes(SHARED_PLUGIN_STATE_PATH)) {
      await this.validateManagedTree(remote);
      return;
    }
    const sharedPluginIds = await this.currentSharedPluginIds();
    const forbidden = changed.filter((path) => !isManagedPath(path, this.configDir, sharedPluginIds));
    if (!forbidden.length) return;
    const preview = forbidden.slice(0, 5).join(", ");
    const remaining = forbidden.length > 5 ? ` 等 ${forbidden.length} 个文件` : "";
    throw new Error(`远端仓库包含禁止同步路径，已拒绝写入本地：${preview}${remaining}`);
  }

  private async writeTreeFile(oid: string, path: string): Promise<void> {
    const { blob } = await git.readBlob({ fs: this.fs, dir: "", oid, filepath: path });
    const data = copyToArrayBuffer(blob);
    await this.vault.write(path, data);
  }

  private async snapshotPersonalPluginFiles(): Promise<Map<string, ArrayBuffer>> {
    const snapshot = new Map<string, ArrayBuffer>();
    const config = normalizeVaultPath(this.configDir);
    if (!config) return snapshot;
    const configPrefix = `${config}/plugins/`;
    const walk = async (path: string): Promise<void> => {
      const entries = await this.vault.list(path);
      for (const file of entries.files) {
        const normalized = normalizeVaultPath(file);
        const id = pluginIdFromPath(normalized, this.configDir);
        if (id && id !== "team-core") snapshot.set(normalized, await this.vault.read(normalized));
      }
      for (const folder of entries.folders) await walk(normalizeVaultPath(folder));
    };
    if (configPrefix !== "/" && await this.vault.exists(configPrefix.replace(/\/$/, ""))) await walk(configPrefix.replace(/\/$/, ""));
    return snapshot;
  }

  private async restorePersonalPluginFiles(snapshot: ReadonlyMap<string, ArrayBuffer>): Promise<void> {
    if (!snapshot.size) return;
    const currentIds = await readSharedPluginIds(this.vault, this.configDir);
    for (const [path, data] of snapshot) {
      const id = pluginIdFromPath(path, this.configDir);
      if (id && id !== "team-core" && !currentIds.includes(id)) await this.vault.write(path, data);
    }
  }

  private async restoreAllPluginFiles(snapshot: ReadonlyMap<string, ArrayBuffer>): Promise<void> {
    for (const [path, data] of snapshot) await this.vault.write(path, data);
  }

  private async materializeSharedPluginFiles(): Promise<void> {
    const sharedPluginIds = await readSharedPluginIds(this.vault, this.configDir);
    const head = await git.resolveRef({ fs: this.fs, dir: "", ref: "HEAD" }).catch(() => undefined);
    if (!head) return;
    const files = await git.listFiles({ fs: this.fs, dir: "", ref: head });
    for (const path of files) {
      if (!isSharedPluginPath(path, this.configDir, sharedPluginIds)) continue;
      const { blob } = await git.readBlob({ fs: this.fs, dir: "", oid: head, filepath: path });
      const data = copyToArrayBuffer(blob);
      const current = await this.vault.read(path).catch(() => undefined);
      if (current && current.byteLength === data.byteLength) {
        const expected = new Uint8Array(data);
        const actual = new Uint8Array(current);
        if (expected.every((value, index) => value === actual[index])) continue;
      }
      await this.vault.write(path, data);
    }
  }

  /** A previous version may already have committed private fields offline.
   * Inspect every new parent, even when a later commit cleaned up the tip.
   * Prune inherited subtrees, including unchanged files from the remote. */
  async guardOutgoingReading(remote:string|undefined):Promise<string|undefined> {
    const options={fs:this.fs,dir:"",cache:{}};
    const head=await git.resolveRef({...options,ref:`refs/heads/${DEFAULT_BRANCH}`}).catch((error:unknown)=>{
      if (error instanceof git.Errors.NotFoundError) return undefined;
      throw error;
    });
    if (!head || head===remote) return head;
    const pending=[head],seen=new Set<string>(),checked=new Set<string>();
    // The normal one-commit fast path stops directly at remote. For divergent
    // branches build the exclusion set once, never scan already public blobs.
    let published:Set<string>|undefined;
    const decoder=new TextDecoder();
    while (pending.length) {
      const oid=pending.pop()!;
      if (oid===remote || seen.has(oid) || published?.has(oid)) continue;
      seen.add(oid);
      const {commit:{parent}}=await git.readCommit({...options,oid});
      if (remote && !published && oid===head && (parent.length!==1 || parent[0]!==remote)) {
        published=new Set((await git.log({...options,ref:remote})).map(entry=>entry.oid));
        if (published.has(oid)) return head;
      }
      pending.push(...parent);
      await walk({...options,trees:[oid,...parent].map(ref=>TREE({ref})),map:async(path,[entry,...parents])=>{
        if (!entry) return null;
        const id=await entry.oid();
        for (const prior of parents) if (prior && await prior.oid()===id) return null;
        if (await entry.type()!=="blob" || checked.has(id)) return undefined;
        checked.add(id);
        const {blob}=await git.readBlob({...options,oid:id});
        if (hasPersonalReading(decoder.decode(blob))) {
          throw new Error(`本机未推送的提交 ${oid.slice(0,8)} 含个人阅读记录：${path}。已停止公共同步，请先备份并核对本机历史。`);
        }
        return undefined;
      }});
    }
    return head;
  }

  async push(observedRemote?:string|null): Promise<void> {
    await this.ensureOrigin();
    const remote=observedRemote===undefined ? (await this.remoteInfo()).heads[DEFAULT_BRANCH] : observedRemote ?? undefined;
    const ref=await this.guardOutgoingReading(remote);
    if (!ref) throw new Error("找不到本地主分支，已停止推送");
    await git.push({ ...(await this.gitOptions()), remote: "origin", ref, remoteRef:`refs/heads/${DEFAULT_BRANCH}`, onAuth: this.auth() ? () => this.auth() : undefined });
  }

  async deleteRemoteBranch(remoteOid: string): Promise<void> {
    if (!/^[0-9a-f]{40}$/i.test(remoteOid)) throw new Error("远端 main 引用无效，拒绝删除");
    if (!(await this.exists())) await this.init();
    await this.ensureRemote();
    const resetRef = "refs/team-core/reset-main";
    await this.writeRefOnce(resetRef, remoteOid, true);
    try {
      await git.push({
        ...(await this.gitOptions()),
        remote: "origin",
        ref: resetRef,
        remoteRef: `refs/heads/${DEFAULT_BRANCH}`,
        delete: true,
        onAuth: this.auth() ? () => this.auth() : undefined
      });
    } finally {
      await git.deleteRef({ fs: this.fs, dir: "", ref: resetRef }).catch(() => undefined);
    }
  }

  async readRevision(oid: string, filepath: string): Promise<string | undefined> {
    if (isPrivatePath(filepath) || !/^[a-f0-9]{40}$/.test(oid)) return undefined;
    await git.readCommit({ fs: this.fs, dir: "", oid });
    return this.readBlobText(oid, filepath);
  }

  async log(filepath?: string, depth?: number, since?: number): Promise<CommitSummary[]> {
    // Private notes are intentionally outside Git. The active editor can be
    // private immediately after a successful sync, so never ask
    // isomorphic-git to traverse history for one.
    if (filepath && isPrivatePath(filepath)) return [];
    const entries = await git.log({
      fs: this.fs,
      dir: "",
      filepath,
      ...(since === undefined ? { depth: depth ?? 200 } : { since: new Date(since) })
    }).catch((error: unknown) => {
      // A new/moved worktree file may not have been committed at this path yet.
      const failure = error as { code?: string; data?: { what?: unknown } } | null;
      const what = failure?.data?.what;
      if (filepath && failure?.code === "NotFoundError" && typeof what === "string" && what.endsWith(`:${filepath}"`)) return [];
      throw error;
    });
    return entries.map((entry) => ({
      oid: entry.oid,
      shortOid: entry.oid.slice(0, 7),
      parents: [...entry.commit.parent],
      message: entry.commit.message.trim(),
      author: entry.commit.author.name,
      email: entry.commit.author.email,
      timestamp: entry.commit.author.timestamp * 1000
    }));
  }

  async logSince(since: number, filepath?: string): Promise<CommitSummary[]> {
    return this.log(filepath, undefined, since);
  }

  /** Share one history pass between the contribution wall and weekly list.
   * Only inspect trees for the last week and possible migration commits. */
  async dashboardActivity(since:number, weekStart:number) {
    const commits:CommitSummary[] = [];
    const latest = new Map<string,number>();
    const initialized = await this.vault.exists('.git/HEAD') && !!await this.headOid();
    if (!initialized) return {initialized, commits, latest};
    for (const entry of await this.logSince(since)) {
      const {oid, parents, timestamp, message} = entry;
      const candidate = parents.length === 1 && isMigrationMessage(message);
      if (timestamp >= weekStart || candidate) {
        let paths = await this.changedTreePaths(parents[0] ?? EMPTY_TREE_OID,oid);
        // A merge inheriting a parent blob did not update that article again.
        for (const parent of parents.slice(1)) {
          const changed = new Set(await this.changedTreePaths(parent,oid));
          paths = paths.filter(path=>changed.has(path));
        }
        let pure = candidate && paths.length > 0;
        for (const path of paths) {
          if (candidate && path === FILE_AUTHORS_PATH && await this.readRevision(oid,path) === undefined) continue;
          const article = isAuthorableFilePath(path);
          if (candidate && article && await this.migratedAuthorOnly({oid,commit:{message,parent:parents}},path)) continue;
          pure = false;
          if (article && timestamp >= weekStart && timestamp > (latest.get(path) ?? 0)) latest.set(path,timestamp);
        }
        if (pure) continue;
      }
      commits.push(entry);
    }
    return {initialized, commits, latest};
  }

  async localArticleChanges(paths: string[]):Promise<Set<string>> {
    const filepaths = paths.filter(isAuthorableFilePath);
    if (!filepaths.length) return new Set();
    const matrix = await git.statusMatrix({fs:this.fs,dir:'',filepaths,refresh:false});
    return new Set(matrix.filter(([,head,work,stage])=>work !== 0 && (head !== work || stage !== head)).map(([path])=>path));
  }

  /**
   * Computes the visible change categories only when a history row is opened.
   * This keeps the initial history page bounded even for a long-lived vault.
   */
  async commitChanges(oid: string): Promise<CommitChangeDetails> {
    const commit = await git.readCommit({ fs: this.fs, dir: "", oid });
    const parent = commit.commit.parent[0] ?? EMPTY_TREE_OID;
    const changedPaths = (await walk({
      fs: this.fs,
      dir: "",
      trees: [TREE({ ref: oid }), TREE({ ref: parent })],
      cache: {},
      map: async (filepath, [current, previous]) => {
        const entry = current ?? previous;
        if (!entry || await entry.type() === "tree") return undefined;
        const currentOid = current ? await current.oid() : undefined;
        const previousOid = previous ? await previous.oid() : undefined;
        return currentOid === previousOid ? undefined : normalizeVaultPath(filepath);
      }
    }) as string[]).sort();

    const configPrefix = `${normalizeVaultPath(this.configDir)}/`;
    const markdownPaths = changedPaths.filter((path) => path.endsWith(".md")
      && !path.startsWith(configPrefix)
      && !path.startsWith(".team/")
      && !isPrivatePath(path));
    const documentTexts = new Map<string, string>();
    const documentChanges = await Promise.all(markdownPaths.map(async (path): Promise<CommitDocumentChange> => {
      const current = await this.readBlobText(oid, path);
      const previous = await this.readBlobText(parent, path);
      const text = current ?? previous;
      if (text !== undefined) documentTexts.set(path, text);
      return {
        path,
        status: current === undefined ? "deleted" : previous === undefined ? "added" : "modified",
        ...(previous === undefined ? {} : { previousLineCount: countTextLines(previous) }),
        ...(current === undefined ? {} : { currentLineCount: countTextLines(current) })
      };
    }));
    const pluginIds = [...new Set(changedPaths.map((path) => pluginIdFromPath(path, this.configDir)).filter((id): id is string => Boolean(id)))].sort();
    const pluginChanges = await Promise.all(pluginIds.map((id) => this.pluginChangeAtCommit(id, oid, parent, changedPaths)));
    const pluginNames = pluginChanges.map((change) => change.name);
    const changedAssetPaths = new Set<string>(changedPaths.filter(isAssetPath));
    if (changedPaths.includes(MANIFEST_PATH)) {
      for (const path of await this.changedManifestAssetPaths(oid, parent)) changedAssetPaths.add(path);
    }

    const attachmentDocumentPaths: string[] = [];
    if (changedAssetPaths.size) {
      for (const path of markdownPaths) {
        const text = documentTexts.get(path);
        if (text !== undefined && collectMarkdownReferences(text, path).some((reference) => changedAssetPaths.has(reference))) {
          attachmentDocumentPaths.push(path);
        }
      }
    }

    const pluginPaths = new Set(changedPaths.filter((path) => pluginIdFromPath(path, this.configDir) !== undefined));
    const knownPaths = new Set([
      ...markdownPaths,
      ...pluginPaths,
      ...changedAssetPaths,
      MANIFEST_PATH,
      SHARED_PLUGIN_STATE_PATH,
      FILE_AUTHORS_PATH,
      ".gitignore"
    ]);
    return {
      markdownPaths,
      documentChanges,
      pluginNames,
      pluginChanges,
      attachmentDocumentPaths,
      hasUnassociatedAttachmentChanges: changedAssetPaths.size > 0 && attachmentDocumentPaths.length === 0,
      sharedPluginStateChanged: changedPaths.includes(SHARED_PLUGIN_STATE_PATH),
      fileAuthorsChanged: changedPaths.includes(FILE_AUTHORS_PATH),
      sharedPluginRulesChanged: changedPaths.includes(".gitignore"),
      hasOtherChanges: changedPaths.some((path) => !knownPaths.has(path))
    };
  }

  private async readBlobText(oid: string, filepath: string): Promise<string | undefined> {
    try {
      const { blob } = await git.readBlob({ fs: this.fs, dir: "", oid, filepath });
      return new TextDecoder("utf-8", { fatal: true }).decode(blob);
    } catch {
      return undefined;
    }
  }

  private async changedManifestAssetPaths(oid: string, parent: string): Promise<string[]> {
    const current = await this.readBlobText(oid, MANIFEST_PATH);
    const previous = await this.readBlobText(parent, MANIFEST_PATH);
    const currentManifest = current ? parseManifestContent(current) : undefined;
    const previousManifest = previous ? parseManifestContent(previous) : undefined;
    if (!currentManifest && !previousManifest) return [];
    const currentFiles = currentManifest?.files ?? {};
    const previousFiles = previousManifest?.files ?? {};
    return [...new Set([...Object.keys(currentFiles), ...Object.keys(previousFiles)])]
      .filter((path) => JSON.stringify(currentFiles[path]) !== JSON.stringify(previousFiles[path]))
      .sort();
  }

  private async pluginChangeAtCommit(id: string, oid: string, parent: string, changedPaths: readonly string[]): Promise<CommitPluginChange> {
    const manifestPath = `${normalizeVaultPath(this.configDir)}/plugins/${id}/manifest.json`;
    let name = id;
    let version: string | undefined;
    for (const ref of [oid, parent]) {
      const text = await this.readBlobText(ref, manifestPath);
      if (!text) continue;
      try {
        const manifest = JSON.parse(text) as { name?: unknown; version?: unknown };
        if (typeof manifest.name === "string" && manifest.name.trim()) name = manifest.name.trim();
        if (typeof manifest.version === "string" && manifest.version.trim()) version = manifest.version.trim();
        break;
      } catch {
        // Deleted or malformed plugin metadata falls back to its stable ID.
      }
    }
    return {
      name,
      ...(version ? { version } : {}),
      changedFileCount: changedPaths.filter((path) => pluginIdFromPath(path, this.configDir) === id).length
    };
  }

  private isBulkInitialImportCommit(parentCount: number, message: string, changedMarkdownCount?: number): boolean {
    if (parentCount !== 0) return false;
    if (/^Initialize vault\b/i.test(message.trim())) return true;
    return typeof changedMarkdownCount === "number" && changedMarkdownCount >= 10;
  }

  private async readMigrationText(oid:string, filepath:string) {
    const {blob} = await git.readBlob({fs:this.fs,dir:"",oid,filepath});
    return new TextDecoder("utf-8", {fatal:true,ignoreBOM:true}).decode(blob);
  }

  private async migratedAuthorOnly(entry: {oid:string;commit:{message:string;parent:string[]}}, path:string) {
    if (entry.commit.parent.length !== 1 || !isMigrationMessage(entry.commit.message)) return false;
    try {
      return isAuthorMigration(await this.readMigrationText(entry.commit.parent[0],path), await this.readMigrationText(entry.oid,path));
    } catch { return false; }
  }

  async fileAuthors(filepath: string): Promise<string[]> {
    if (isPrivatePath(filepath)) return [];
    const entries = await git.log({ fs: this.fs, dir: "", filepath }).catch((error: unknown) => {
      if (error && typeof error === "object" && "code" in error && error.code === "NotFoundError") return [];
      throw error;
    });
    const authors = new Set<string>();
    let seenInBulkInit = false;
    for (const entry of entries.reverse()) {
      if (await this.migratedAuthorOnly(entry, filepath)) continue;
      // A merge records who integrated histories, not necessarily who wrote
      // each path inherited from a parent. Retain it only if the resulting
      // blob differs from every parent: that is a genuine conflict-resolution
      // or manual merge edit by the merger.
      if (entry.commit.parent.length > 1
        && !await this.mergeIntroducesPathContent(entry.oid, entry.commit.parent, filepath)) continue;
      if (this.isBulkInitialImportCommit(entry.commit.parent.length, entry.commit.message)) {
        seenInBulkInit = true;
        continue;
      }
      const author = entry.commit.author.name.trim();
      if (author) authors.add(author);
    }
    if (!authors.size && seenInBulkInit) return [UNCLAIMED_AUTHOR];
    return [...authors];
  }

  /** Expensive maintenance query: collect every attachment object referenced by Git history. */
  async historicalAttachmentObjects(): Promise<Set<string>> {
    const referenced = new Set<string>();
    const commits = await git.log({ fs: this.fs, dir: "" });
    for (const commit of commits) {
      const text = await this.readBlobText(commit.oid, MANIFEST_PATH);
      if (!text) continue;
      try {
        const manifest = parseAssetManifest(text);
        for (const entry of Object.values(manifest.files)) referenced.add(assetObjectId(entry));
      } catch {
        // Invalid historical manifests are not a reason to delete an object.
        return new Set([...referenced, "*"]);
      }
    }
    return referenced;
  }

  async headMarkdownBlobPaths(): Promise<Map<string, string[]>> {
    const byOid = new Map<string, string[]>();
    const configDirectory = normalizeVaultPath(this.configDir);
    const hasHead = await this.headOid().catch(() => undefined);
    if (!hasHead) return byOid;
    await walk({
      fs: this.fs,
      dir: "",
      trees: [TREE({ ref: "HEAD" })],
      map: async (filepath, [head]) => {
        if (!head) return undefined;
        if (await head.type() === "tree") {
          return filepath === "assets" || filepath === configDirectory || filepath === "私人笔记" || filepath === ".trash" ? null : undefined;
        }
        if (!filepath.endsWith(".md") || filepath.startsWith(".team/")) return undefined;
        const oid = await head.oid();
        const list = byOid.get(oid) ?? [];
        list.push(filepath);
        byOid.set(oid, list);
        return undefined;
      }
    });
    return byOid;
  }

  async fileAuthorsIndex(onProgress?: (current: number, total: number) => void): Promise<Map<string, string[]>> {
    const cache = {};
    const commits = (await git.log({ fs: this.fs, dir: "", cache })).reverse();
    const authorsByPath = new Map<string, Set<string>>();
    const bulkInitPaths = new Set<string>();
    const configDirectory = normalizeVaultPath(this.configDir);
    const reachable = new Set(commits.map(entry => entry.oid));
    for (const oid of this.authorChanges.keys()) if (!reachable.has(oid)) this.authorChanges.delete(oid);

    const changesFor = async (entry: typeof commits[number]): Promise<AuthorChange[]> => {
      return (await walk({
        fs: this.fs,
        dir: "",
        trees: [TREE({ ref: entry.oid }), ...entry.commit.parent.map((oid) => TREE({ ref: oid }))],
        cache,
        map: async (filepath, [current, ...parents]) => {
          const treeEntry = current ?? parents.find(Boolean);
          if (!treeEntry) return undefined;
          if (await treeEntry.type() === "tree") {
            if (filepath === "assets" || filepath === configDirectory || filepath === "私人笔记" || filepath === ".trash") return null;
            if (current && parents.length === 1 && parents[0] && await current.oid() === await parents[0].oid()) return null;
            return undefined;
          }
          if (!filepath.endsWith(".md") || filepath.startsWith(".team/")) return undefined;
          const currentOid = current ? await current.oid() : undefined;
          const parentOids = await Promise.all(parents.map(async (candidate) => candidate ? candidate.oid() : undefined));
          if (entry.commit.parent.length > 1) {
            // The path was inherited unchanged from at least one parent:
            // this merge did not author it. A new blob relative to every
            // parent is a deliberate merge-resolution contribution.
            return currentOid && !parentOids.includes(currentOid)
              ? { path: filepath, currentOid, parentOid: parentOids[0] }
              : undefined;
          }
          if (currentOid === parentOids[0] || await this.migratedAuthorOnly(entry, filepath)) return undefined;
          return { path: filepath, currentOid, parentOid: parentOids[0] };
        }
      }) as AuthorChange[] | undefined)?.filter(Boolean) ?? [];
    };

    for (const [index, entry] of commits.entries()) {
      const author = entry.commit.author.name.trim();
      let request = this.authorChanges.get(entry.oid);
      if (!request) {
        request = changesFor(entry).catch((error: unknown) => {
          this.authorChanges.delete(entry.oid);
          throw error;
        });
        this.authorChanges.set(entry.oid, request);
      }
      const changed = await request;

      if (this.isBulkInitialImportCommit(entry.commit.parent.length, entry.commit.message, changed.length)) {
        for (const item of changed) {
          if (item.currentOid) bulkInitPaths.add(item.path);
        }
      } else {
        // Pair deleted and added Markdown blobs with identical OIDs as pure renames
        // so reorganizing folders preserves original authors and UNCLAIMED status
        // without falsely attributing moved notes to the person who moved them.
        const deletedByOid = new Map<string, string[]>();
        const deletedByBase = new Map<string, string[]>();
        const added: AuthorChange[] = [];
        const modified: AuthorChange[] = [];

        for (const item of changed) {
          if (!item.currentOid && item.parentOid) {
            const oidList = deletedByOid.get(item.parentOid) ?? [];
            oidList.push(item.path);
            deletedByOid.set(item.parentOid, oidList);
            const base = item.path.slice(item.path.lastIndexOf("/") + 1);
            const baseList = deletedByBase.get(base) ?? [];
            baseList.push(item.path);
            deletedByBase.set(base, baseList);
          } else if (item.currentOid && !item.parentOid) {
            added.push(item);
          } else if (item.currentOid) {
            modified.push(item);
          }
        }

        const matchedDeleted = new Set<string>();
        const inheritHistory = (oldPath: string, newPath: string): void => {
          const prevAuthors = authorsByPath.get(oldPath);
          if (prevAuthors?.size) {
            const nextAuthors = authorsByPath.get(newPath) ?? new Set<string>();
            for (const prev of prevAuthors) nextAuthors.add(prev);
            authorsByPath.set(newPath, nextAuthors);
          }
          if (bulkInitPaths.has(oldPath)) {
            bulkInitPaths.add(newPath);
          }
        };

        const EMPTY_GIT_BLOB_OID = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
        for (const item of added) {
          const base = item.path.slice(item.path.lastIndexOf("/") + 1);
          const isEmptyBlob = item.currentOid === EMPTY_GIT_BLOB_OID;
          const exactCandidates = item.currentOid ? deletedByOid.get(item.currentOid) : undefined;
          const exactOld = exactCandidates?.find((candidate) =>
            !matchedDeleted.has(candidate)
            && (!isEmptyBlob || candidate.slice(candidate.lastIndexOf("/") + 1) === base)
          );
          if (exactOld) {
            matchedDeleted.add(exactOld);
            inheritHistory(exactOld, item.path);
            continue;
          }
          const baseCandidates = deletedByBase.get(base);
          const baseOld = baseCandidates?.length === 1 && !matchedDeleted.has(baseCandidates[0]) ? baseCandidates[0] : undefined;
          if (baseOld) {
            matchedDeleted.add(baseOld);
            inheritHistory(baseOld, item.path);
          }
          if (author) {
            const authors = authorsByPath.get(item.path) ?? new Set<string>();
            authors.add(author);
            authorsByPath.set(item.path, authors);
          }
        }

        if (author) {
          for (const item of modified) {
            const authors = authorsByPath.get(item.path) ?? new Set<string>();
            authors.add(author);
            authorsByPath.set(item.path, authors);
          }
        }

        // Remove deleted paths (including rename sources whose history has been
        // transferred to their new paths) so deleted files do not linger as ghost
        // entries or leak onto a brand-new file later created at the same path.
        for (const item of changed) {
          if (!item.currentOid && item.parentOid) {
            authorsByPath.delete(item.path);
            bulkInitPaths.delete(item.path);
          }
        }
      }
      onProgress?.(index + 1, commits.length);
    }
    const result = new Map<string, string[]>();
    for (const [path, authors] of authorsByPath.entries()) {
      result.set(path, [...authors].reverse());
    }
    for (const path of bulkInitPaths) {
      if (!result.has(path)) result.set(path, [UNCLAIMED_AUTHOR]);
    }
    return result;
  }

  private async mergeIntroducesPathContent(oid: string, parents: readonly string[], filepath: string): Promise<boolean> {
    const current = await git.readBlob({ fs: this.fs, dir: "", oid, filepath }).then((result) => result.oid).catch(() => undefined);
    if (!current) return false;
    const parentOids = await Promise.all(parents.map((parent) => (
      git.readBlob({ fs: this.fs, dir: "", oid: parent, filepath }).then((result) => result.oid).catch(() => undefined)
    )));
    return !parentOids.includes(current);
  }

  async hasUncommittedChanges(): Promise<boolean> {
    const sharedPluginIds = await this.currentSharedPluginIds();
    const matrix = await this.publicStatusMatrix(sharedPluginIds);
    return matrix.some(([filepath, head, workdir, stage]) => {
      if (isManagedPath(filepath, this.configDir, sharedPluginIds)) return head !== workdir || workdir !== stage;
      return head !== 0 || stage !== 0;
    });
  }

  /**
   * Fast, event-scoped Git check for the status bar. This reads only the
   * supplied paths and never stages, rewrites the index, or contacts remote.
   */
  async hasManagedPathChanges(paths: readonly string[]): Promise<boolean> {
    const candidates = [...new Set(paths.map(normalizeVaultPath).filter(Boolean))].filter((path) => !isPrivatePath(path));
    if (!candidates.length) return false;
    const sharedPluginIds = await this.currentSharedPluginIds();
    const matrix = await this.publicStatusMatrix(sharedPluginIds, candidates);
    return matrix.some(([filepath, head, workdir, stage]) => (
      isManagedPath(filepath, this.configDir, sharedPluginIds) && (head !== workdir || workdir !== stage)
    ));
  }

  /**
   * Rebuilds the coordinator's event-derived queue after a reload, crash, or
   * external filesystem edit. Ordinary sync cycles stay incremental; this is
   * deliberately an explicit recovery boundary backed by Git's full matrix.
   */
  async recoverManagedWorktree(): Promise<ManagedWorktreeRecovery> {
    const sharedPluginIds = await this.currentSharedPluginIds();
    const matrix = await this.publicStatusMatrix(sharedPluginIds);
    const changedManagedPaths: string[] = [];
    const pathsToStage: string[] = [];
    let hasBoundaryRepair = false;
    for (const [path, head, workdir, stage] of matrix) {
      // A clean but accidentally tracked local config still needs untracking.
      if (head === workdir && workdir === stage) {
        if (head && isConfigPath(path, this.configDir) && !isManagedPath(path, this.configDir, sharedPluginIds)) {
          hasBoundaryRepair = true;
          pathsToStage.push(path);
        }
        continue;
      }
      // Purely untracked, unmanaged files are outside Git's boundary. They
      // must not trigger a second full status scan and staging pass.
      if (head === 0 && stage === 0 && !isManagedPath(path, this.configDir, sharedPluginIds)) continue;
      if (isManagedPath(path, this.configDir, sharedPluginIds)) {
        changedManagedPaths.push(normalizeVaultPath(path));
        pathsToStage.push(path);
      } else if (head !== 0 || stage !== 0) {
        hasBoundaryRepair = true;
        pathsToStage.push(path);
      }
    }
    this.logger.debug("Managed worktree recovery scan", {
      scannedFiles: matrix.length,
      changedPaths: pathsToStage.length,
      changedManagedPaths: changedManagedPaths.length,
      boundaryRepairs: hasBoundaryRepair ? 1 : 0
    });
    return {
      changedManagedPaths: [...new Set(changedManagedPaths)].sort(),
      pathsToStage: [...new Set(pathsToStage)].sort(),
      scannedFiles: matrix.length,
      hasBoundaryRepair,
      hasChanges: changedManagedPaths.length > 0 || hasBoundaryRepair
    };
  }

  /**
   * Lists actual public worktree/index changes without staging, committing, or
   * reading remote state. Private and otherwise unmanaged paths stay outside
   * this boundary by design.
   */
  async listPublicWorktreeChanges(): Promise<PublicWorktreeChange[]> {
    const sharedPluginIds = await this.currentSharedPluginIds();
    const matrix = await this.publicStatusMatrix(sharedPluginIds);
    const changes: PublicWorktreeChange[] = [];
    for (const [path, head, workdir, stage] of matrix) {
      if (!isManagedPath(path, this.configDir, sharedPluginIds)) continue;
      if (head === workdir && workdir === stage) continue;
      changes.push({
        path: normalizeVaultPath(path),
        status: workdir === 0 ? "deleted" : head === 0 ? "added" : "modified"
      });
    }
    return changes.sort((left, right) => left.path.localeCompare(right.path));
  }

  /**
   * Keep event-derived rename hints only when Git still observes their final
   * delete-plus-add shape. Folder moves can emit duplicate or late descendant
   * events; this is the authoritative guard against a stale move prompt.
   */
  async actualPublicMoves(moves: readonly PendingPublicMove[]): Promise<PendingPublicMove[]> {
    const candidates = moves
      .map((move) => ({ from: normalizeVaultPath(move.from), to: normalizeVaultPath(move.to) }))
      .filter((move) => move.from && move.to && move.from !== move.to);
    if (!candidates.length) return [];
    const sharedPluginIds = await this.currentSharedPluginIds();
    const gitCandidates = candidates.filter((move) => isManagedPath(move.from, this.configDir, sharedPluginIds)
      && isManagedPath(move.to, this.configDir, sharedPluginIds));
    const statuses = new Map((await this.publicStatusMatrix(sharedPluginIds, gitCandidates.flatMap((move) => [move.from, move.to])))
      .map((status) => [normalizeVaultPath(status[0]), status]));
    const actual: PendingPublicMove[] = [];
    for (const move of candidates) {
      if (isAssetPath(move.from) && isAssetPath(move.to)) {
        // Attachments are deliberately outside Git. Their final on-disk shape
        // still tells us whether this event-derived move remains real.
        if (!(await this.vault.exists(move.from)) && await this.vault.exists(move.to)) actual.push(move);
        continue;
      }
      const source = statuses.get(move.from);
      const target = statuses.get(move.to);
      if (source && target && source[1] !== 0 && source[2] === 0 && target[1] === 0 && target[2] !== 0) actual.push(move);
    }
    return actual.sort((left, right) => left.from.localeCompare(right.from));
  }

  /** Return only event-hinted paths that Git currently records as deletions. */
  async actualPublicDeletedPaths(paths: readonly string[]): Promise<string[]> {
    const sharedPluginIds = await this.currentSharedPluginIds();
    const candidates = [...new Set(paths.map(normalizeVaultPath).filter((path) => (
      path && isManagedPath(path, this.configDir, sharedPluginIds)
    )))];
    if (!candidates.length) return [];
    const matrix = await this.publicStatusMatrix(sharedPluginIds, candidates);
    return matrix
      .filter(([path, head, workdir]) => isManagedPath(path, this.configDir, sharedPluginIds) && head !== 0 && workdir === 0)
      .map(([path]) => normalizeVaultPath(path))
      .sort();
  }

  private async publicStatusMatrix(sharedPluginIds: readonly string[], paths?: readonly string[]): Promise<Array<[string, number, number, number]>> {
    return this.withHealthyIndex(() => this.readStatusMatrix(this.fs, sharedPluginIds, paths));
  }

  private async readStatusMatrix(fs: ReturnType<typeof createGitFs>, sharedPluginIds: readonly string[], paths?: readonly string[], rebuilding = false): Promise<Array<[string, number, number, number]>> {
    if (paths) {
      const filepaths = [...new Set(paths.map(normalizeVaultPath).filter(Boolean))].filter((path) => !isPrivatePath(path));
      if (!filepaths.length) return [];
      return git.statusMatrix({ fs, dir: "", filepaths, filter: (filepath) => !isPrivatePath(normalizeVaultPath(filepath)) });
    }
    const root = await this.vault.list("");
    const indexed = await git.listFiles({ fs, dir: "" });
    // Never prune from a partial HEAD listing. Only an unborn branch has no tree.
    const headed = await git.listFiles({ fs, dir: "", ref: "HEAD" }).catch(async (error: unknown) => {
      if (error instanceof git.Errors.NotFoundError && !await this.headOid()) return [];
      throw error;
    });
    const tracked = [...new Set([...indexed, ...headed])].map(normalizeVaultPath);
    const trackedAssets = new Set(rebuilding ? [] : tracked.filter(isAssetPath));
    const config = normalizeVaultPath(this.configDir);
    const underConfig = (path: string) => !!config && (path === config || path.startsWith(`${config}/`));
    // Both sides matter: a staged deletion exists only in HEAD, a new entry
    // only in the index. Keep their ancestors without exposing sibling trees.
    const trackedConfig = tracked.filter(underConfig);
    const configPaths = treeParents([...trackedConfig, ...sharedPluginIds.map(id => `${config}/plugins/${id}`)]);
    for (const path of trackedConfig) configPaths.add(path);
    const trackedPaths = treeParents(tracked);
    for (const path of tracked) trackedPaths.add(path);
    const visible = (path: string) => configPaths.has(path) || isManagedPath(path, config, sharedPluginIds) || trackedPaths.has(path);
    const roots = [...[...(root.files ?? []), ...(root.folders ?? [])].map(normalizeVaultPath), ...tracked]
      .map((path) => path.split("/", 1)[0])
      .filter((path) => path && !isPrivatePath(path) && path !== ".git" && path !== "assets");
    const filepaths = [...new Set([...roots, ...trackedAssets])].sort();
    // isomorphic-git reads children before calling filter; filtering there
    // alone still walks the directory. Scope pruning to this matrix only.
    const readdir = async (path: string) => {
      const dir = normalizeVaultPath(path);
      const names = await fs.promises.readdir(path);
      if (dir && !underConfig(dir) && !config.startsWith(`${dir}/`)) return names;
      return names.filter(name => {
        if (!dir && name === "assets") return trackedAssets.size > 0;
        return visible(dir ? `${dir}/${name}` : name);
      });
    };
    return git.statusMatrix({
      fs: { promises: { ...fs.promises, readdir } },
      refresh: !rebuilding,
      dir: "",
      filepaths: filepaths.length ? filepaths : [".team"],
      filter: (filepath) => {
        const normalized = normalizeVaultPath(filepath);
        if (rebuilding && !isManagedPath(normalized, config, sharedPluginIds)) return false;
        if (isPrivatePath(normalized)) return false;
        if (normalized === "assets" || isAssetPath(normalized)) return trackedAssets.has(normalized) || (normalized === "assets" && trackedAssets.size > 0);
        return visible(normalized);
      }
    });
  }

  /** Clear pre-existing staged executable-bit noise after opting out of file modes. */
  private async clearIgnoredModeOnlyIndexChanges(): Promise<void> {
    if (!(await git.resolveRef({ fs: this.fs, dir: "", ref: "HEAD" }).catch(() => undefined))) return;
    const sharedPluginIds = await this.currentSharedPluginIds();
    const paths = await walk({
      fs: this.fs,
      dir: "",
      trees: [TREE({ ref: "HEAD" }), STAGE()],
      map: async (path, [head, stage]) => {
        if (path === ".") return undefined;
        const entry = head ?? stage;
        if (!entry) return undefined;
        if (await entry.type() === "tree") return undefined;
        if (!head || !stage || !isManagedPath(path, this.configDir, sharedPluginIds)) return undefined;
        return await head.oid() === await stage.oid() && await head.mode() !== await stage.mode() ? normalizeVaultPath(path) : undefined;
      }
    }) as string[];
    for (const filepath of paths) await git.resetIndex({ fs: this.fs, dir: "", filepath });
  }

  /** Compare HEAD and the index only. Neither walker touches Vault files. */
  private async changedIndexPaths(candidates: readonly string[]): Promise<string[]> {
    if (!candidates.length) return [];
    const wanted = new Set(candidates.map(normalizeVaultPath));
    const ancestors = new Set<string>();
    for (const path of wanted) {
      const parts = path.split("/");
      for (let index = 1; index < parts.length; index += 1) ancestors.add(parts.slice(0, index).join("/"));
    }
    const changed = await walk({
      fs: this.fs,
      dir: "",
      trees: [TREE({ ref: "HEAD" }), STAGE()],
      map: async (path, [head, stage]) => {
        if (path === ".") return undefined;
        const entry = head ?? stage;
        if (!entry) return undefined;
        if (await entry.type() === "tree") return ancestors.has(path) ? undefined : null;
        if (!wanted.has(path)) return undefined;
        return await head?.oid() === await stage?.oid() ? undefined : path;
      }
    }) as string[];
    return changed.map(normalizeVaultPath).sort();
  }

  private async repairPrivateIndexBoundary(): Promise<void> {
    let hasPrivateTree = false;
    await this.withHealthyIndex(() => walk({
      fs: this.fs,
      dir: "",
      trees: [STAGE()],
      map: async (path, [stage]) => {
        if (path === PRIVATE_FOLDER) {
          hasPrivateTree = Boolean(stage);
          return null;
        }
        // Normal incremental commits inspect only root index entries. This is
        // deliberately not a statusMatrix/listFiles traversal of the vault.
        return path === "." ? undefined : null;
      }
    }));
    if (!hasPrivateTree) return;
    const privatePaths = await walk({
      fs: this.fs,
      dir: "",
      trees: [STAGE()],
      map: async (path, [stage]) => {
        if (path === ".") return undefined;
        if (path === PRIVATE_FOLDER || path.startsWith(`${PRIVATE_FOLDER}/`)) {
          return await stage?.type() === "tree" ? undefined : normalizeVaultPath(path);
        }
        return null;
      }
    }) as string[];
    for (const filepath of privatePaths) await git.remove({ fs: this.fs, dir: "", filepath });
  }

  /** Remove every index entry outside the managed public boundary before committing. */
  private async repairIndexBoundary(): Promise<void> {
    await this.repairPrivateIndexBoundary();
    const sharedPluginIds = await this.currentSharedPluginIds();
    const staged = await this.withHealthyIndex(() => git.listFiles({ fs: this.fs, dir: "" }));
    const forbidden = staged
      .map(normalizeVaultPath)
      .filter((path) => path && !isManagedPath(path, this.configDir, sharedPluginIds));
    for (const filepath of forbidden) await git.remove({ fs: this.fs, dir: "", filepath });
  }
}
