import { Platform, TFile, type App } from "obsidian";
import { MANIFEST_PATH } from "./constants";
import { sha256Hex } from "./crypto";
import { type SyncStep } from "./sync-progress";
import { metadataOnlyEbook } from "./book-index";
import { GitRepository } from "./git";
import { assetObjectId, createEmptyManifest, readManifest, removeManifestEntry, updateManifestEntry, writeManifest } from "./manifest";
import { createAttachmentStore } from "./attachment-store";
import { S3_CHUNKED_DOWNLOAD_THRESHOLD, S3HttpError, S3NotFoundError } from "./s3";
import { mimeFromPath } from "./mime";
import type { AssetManifest, AssetManifestEntry, Logger, SyncProgress, SyncSnapshot, SyncState, TeamCoreSettings } from "./types";
import { assetPathForHash, collectManifestAttachmentReferences, collectMarkdownReferences, hashFromAssetPath, isAssetPath, isPrivatePath, legacyHashFromAssetPath, normalizeVaultPath, readVaultInChunks, VAULT_TRANSFER_CHUNK_SIZE, type BinaryVault } from "./vault";
import { ATTACHMENT_UPLOAD_CONCURRENCY, runWithConcurrency, shouldMaterializeRemoteAttachment, shouldProtectMismatchedLocalAttachment } from "./sync-policy";
import { sha256VaultFile } from "./attachment-planner";
import type { SyncCallbacks } from "./sync-callbacks";

/** Initial full imports should survive a short-lived object-store refusal. */
const FULL_IMPORT_ATTACHMENT_RETRY_DELAYS_MS = [1_000, 3_000] as const;
/** Three distinct access denials are overwhelmingly a configuration issue, not one bad object. */
const FULL_IMPORT_MAX_DISTINCT_403 = 3;
/**
 * Obsidian may emit a modified event shortly after a vault.rename/write has
 * resolved. Keep one short-lived proof of a just-materialized remote object,
 * so that delayed event is not mistaken for a user edit and re-synchronized.
 */
const SETTLED_REMOTE_ATTACHMENT_EVENT_TTL_MS = 10_000;

function isVaultFile(value: unknown): value is TFile {
  return typeof TFile === "function" && value instanceof TFile;
}

interface AttachmentPlan {
  sourcePath: string;
  targetPath: string;
  hash: string;
  size: number;
  mime: string;
  data?: ArrayBuffer;
  requiresUpload: boolean;
}

export interface AttachmentMaterializationOptions {
  /** Continue a full import after a retryable object-store failure. */
  deferRetryableFailures?: boolean;
  /** Internal test seam; production uses bounded exponential backoff. */
  retryDelaysMs?: readonly number[];
  /** Optional subset of manifest asset paths to materialize on demand. */
  targetPaths?: ReadonlySet<string>;
  /** Moving a note must not treat a hash in the filename as proof of its contents. */
  verifyLocalBytes?: boolean;
}

interface DeferredAttachmentDownload {
  path: string;
  entry: AssetManifestEntry;
  error: unknown;
}

interface SettledRemoteAttachmentWrite {
  sha256: string;
  size: number;
  expiresAt: number;
  /** A rename event is normally consumed immediately; allow one later change event. */
  remainingEvents: number;
}

interface SyncAttachmentsHost {
  readonly logger: Logger;
  createVault(): BinaryVault;
  readonly settings: () => TeamCoreSettings;
  readonly app: App;
  startProgress(phase: string, total: number, step?: SyncStep): void;
  advanceProgress(item?: string): void;
  readonly internalAssetWrites: Set<string>;
  rewriteLinksForRenames(renames: ReadonlyMap<string, string>): Promise<boolean>;
  createRepository(vault?: BinaryVault, settings?: TeamCoreSettings, sharedPluginIds?: readonly string[]): GitRepository;
  hasPublicStagedChanges: boolean;
  runExclusive<T>(operation: () => Promise<T>): Promise<T>;
  progress: SyncProgress | undefined;
  readonly callbacks: SyncCallbacks;
  snapshot(): SyncSnapshot;
  updateProgress(phase: string, current: number, total: number, item?: string): void;
  isOffline(error: unknown): boolean;
  lastError: string;
  setState(state: SyncState): void;
}

export class SyncAttachments {
  constructor(private readonly host: SyncAttachmentsHost) {}

  /** Successful remote attachment writes awaiting one delayed Vault event. */
  private settledRemoteAttachmentWrites = new Map<string, SettledRemoteAttachmentWrite>();

  /** Paths whose remote bytes could not be materialized in the current session. */
  remoteAttachmentIssues = new Map<string, string>();

  rememberSettledRemoteAttachmentWrite(path: string, entry: AssetManifestEntry): void {
    const normalized = normalizeVaultPath(path);
    if (!normalized) return;
    const now = Date.now();
    this.pruneSettledRemoteAttachmentWrites(now);
    this.settledRemoteAttachmentWrites.set(normalized, {
      sha256: entry.sha256,
      size: entry.size,
      expiresAt: now + SETTLED_REMOTE_ATTACHMENT_EVENT_TTL_MS,
      remainingEvents: 1
    });
  }

  /**
   * A delayed event is safe to ignore only for the canonical, content-addressed
   * destination and expected byte size. Any mismatch immediately gives control
   * back to the normal local-change path.
   */
  consumeSettledRemoteAttachmentWrite(path: string, size: number): boolean {
    const normalized = normalizeVaultPath(path);
    const now = Date.now();
    this.pruneSettledRemoteAttachmentWrites(now);
    const write = this.settledRemoteAttachmentWrites.get(normalized);
    if (!write) return false;
    if (size !== write.size || hashFromAssetPath(normalized) !== write.sha256) {
      this.settledRemoteAttachmentWrites.delete(normalized);
      return false;
    }
    write.remainingEvents -= 1;
    if (write.remainingEvents <= 0) this.settledRemoteAttachmentWrites.delete(normalized);
    this.host.logger.debug("Ignored delayed Vault event for materialized remote attachment", {
      path: normalized,
      size,
      remainingEvents: Math.max(0, write.remainingEvents)
    });
    return true;
  }

  private pruneSettledRemoteAttachmentWrites(now = Date.now()): void {
    for (const [path, write] of this.settledRemoteAttachmentWrites) {
      if (write.expiresAt <= now) this.settledRemoteAttachmentWrites.delete(path);
    }
  }

  async prepareAttachments(pendingNotes: ReadonlySet<string>, pendingAssets: ReadonlySet<string>, forceFullScan = false, approvedRemovals: readonly string[] = []): Promise<boolean> {
    const vault = this.host.createVault();
    const manifest = await readManifest(vault);
    let next = manifest;
    if (!this.host.settings().lazyAttachments) {
      // An upload candidate can disappear after confirmation. Only the paths
      // reviewed by this cycle (including confirmed moves) may be retired.
      for (const path of approvedRemovals) {
        const normalized = normalizeVaultPath(path);
        if (isAssetPath(normalized) && next.files[normalized] && !(await vault.exists(normalized))) {
          next = removeManifestEntry(next, normalized);
        }
      }
    }
    const discovered = await this.collectAttachmentCandidates(pendingNotes, pendingAssets, forceFullScan);
    // Full scans are explicit normalization/recovery boundaries. Re-hash all
    // assets there, including valid-looking hash-named files, so a same-sized
    // external overwrite cannot escape content verification.
    const candidates = discovered;
    this.host.logger.debug("Attachment candidates selected", { count: candidates.size, fullScan: forceFullScan, pendingAssets: pendingAssets.size, pendingNotes: pendingNotes.size });
    if (!candidates.size) {
      const manifestMissing = !(await vault.exists(MANIFEST_PATH));
      next = this.recordRetiredAttachments(manifest, next);
      if (next !== manifest || manifestMissing) await writeManifest(vault, next);
      return next !== manifest || manifestMissing;
    }

    const plans: AttachmentPlan[] = [];
    const knownObjects = new Set(Object.values(next.files).map((entry) => `${entry.sha256}:${entry.size}`));
    this.host.startProgress(forceFullScan ? "筛选待规范附件" : "检查改动附件", candidates.size, "assets");
    for (const sourcePath of candidates) {
      const file = this.host.app.vault.getAbstractFileByPath(sourcePath);
      if (!(file instanceof TFile) || isPrivatePath(file.path) || (!isAssetPath(file.path) && !pendingAssets.has(normalizeVaultPath(file.path)))) {
        this.host.advanceProgress(sourcePath);
        continue;
      }
      const normalizedSource = normalizeVaultPath(file.path);
      const current = next.files[normalizedSource];
      const namedHash = hashFromAssetPath(normalizedSource) ?? legacyHashFromAssetPath(normalizedSource);
      const isExplicitlyDirty = pendingAssets.has(normalizedSource);
      const trustedNamedHash = !forceFullScan && !isExplicitlyDirty
        && namedHash
        && current?.sha256 === namedHash
        && current.size === file.stat.size;
      let hash: string | undefined = trustedNamedHash ? namedHash : undefined;
      let size = current?.size;
      let data: ArrayBuffer | undefined;
      if (!hash || size === undefined) {
        const readStartedAt = Date.now();
        size = file.stat.size;
        this.host.logger.debug("Attachment hash started", { path: normalizedSource, expectedSize: size, chunked: size > VAULT_TRANSFER_CHUNK_SIZE });
        if (size > VAULT_TRANSFER_CHUNK_SIZE) {
          hash = await sha256VaultFile(vault, normalizedSource, size);
        } else {
          data = await vault.read(normalizedSource);
          hash = await sha256Hex(data);
          size = data.byteLength;
        }
        this.host.logger.debug("Attachment hash completed", { path: normalizedSource, size, durationMs: Date.now() - readStartedAt, hash });
      }
      const targetPath = assetPathForHash(hash, file.extension);
      const objectId = `${hash}:${size}`;
      const requiresUpload = !knownObjects.has(objectId);
      if (requiresUpload) knownObjects.add(objectId);
      plans.push({ sourcePath: normalizedSource, targetPath, hash, size, mime: mimeFromPath(targetPath), data, requiresUpload });
      this.host.advanceProgress(normalizedSource);
    }

    const uploads = plans.filter((plan) => plan.requiresUpload);
    if (uploads.length) {
      const attachmentStore = createAttachmentStore(this.host.settings(), this.host.logger);
      if (!attachmentStore.enabled()) throw new Error("公共附件对象存储配置不完整");
      this.host.startProgress("上传新附件", uploads.length, "upload");
      await runWithConcurrency(uploads, ATTACHMENT_UPLOAD_CONCURRENCY, async (plan) => {
        const uploadStartedAt = Date.now();
        this.host.logger.debug("Attachment upload started", { path: plan.sourcePath, hash: plan.hash, size: plan.size, mime: plan.mime });
        if (plan.size > VAULT_TRANSFER_CHUNK_SIZE) {
          await attachmentStore.ensureUploadedFromChunks(plan.hash, plan.size, plan.mime, (onChunk) => readVaultInChunks(vault, plan.sourcePath, plan.size, onChunk));
        } else {
          const data = plan.data ?? await vault.read(plan.sourcePath);
          if (data.byteLength !== plan.size || await sha256Hex(data) !== plan.hash) {
            this.host.logger.error("Attachment changed before upload", { path: plan.sourcePath, expectedSize: plan.size, actualSize: data.byteLength, hash: plan.hash });
            throw new Error(`附件在同步时发生变化：${plan.sourcePath}`);
          }
          await attachmentStore.ensureUploaded(plan.hash, data, plan.mime);
        }
        this.host.logger.debug("Attachment upload completed", { path: plan.sourcePath, hash: plan.hash, size: plan.size, durationMs: Date.now() - uploadStartedAt });
        this.host.advanceProgress(plan.sourcePath);
      });
    }

    const renames = new Map<string, string>();
    for (const plan of plans) {
      if (plan.sourcePath !== plan.targetPath) {
        const source = this.host.app.vault.getAbstractFileByPath(plan.sourcePath);
        if (!(source instanceof TFile)) continue;
        const destination = this.host.app.vault.getAbstractFileByPath(plan.targetPath);
        this.host.internalAssetWrites.add(plan.sourcePath);
        this.host.internalAssetWrites.add(plan.targetPath);
        try {
          if (destination instanceof TFile) {
            const destinationHash = await sha256VaultFile(vault, plan.targetPath, destination.stat.size);
            if (destinationHash !== plan.hash) throw new Error(`哈希附件路径已被不同内容占用：${plan.targetPath}`);
          } else if (destination || await vault.exists(plan.targetPath)) {
            throw new Error(`哈希附件路径无法使用：${plan.targetPath}`);
          }
          if (await sha256VaultFile(vault, plan.sourcePath, plan.size) !== plan.hash || source.path !== plan.sourcePath) {
            throw new Error(`附件在整理期间已变化：${plan.sourcePath}`);
          }
          if (destination instanceof TFile) {
            if (destination.path !== plan.targetPath) throw new Error(`附件在整理期间已移动：${plan.targetPath}`);
            await this.host.app.fileManager.trashFile(source);
          } else {
            // Links are updated in one batched pass below, independent of user preferences.
            await this.host.app.vault.rename(source, plan.targetPath);
          }
        } finally {
          this.host.internalAssetWrites.delete(plan.sourcePath);
          this.host.internalAssetWrites.delete(plan.targetPath);
        }
        renames.set(plan.sourcePath, plan.targetPath);
        next = removeManifestEntry(next, plan.sourcePath);
      }
      const previous = next.files[plan.targetPath];
      if (!previous || previous.sha256 !== plan.hash || previous.size !== plan.size || previous.mime !== plan.mime) {
        next = updateManifestEntry(next, plan.targetPath, this.manifestEntry(plan));
      }
    }
    const linksChanged = await this.host.rewriteLinksForRenames(renames);
    next = this.recordRetiredAttachments(manifest, next);
    const manifestChanged = JSON.stringify(next) !== JSON.stringify(manifest);
    if (manifestChanged) await writeManifest(vault, next);
    return manifestChanged || linksChanged;
  }

  /** Update shared object tombstones after the last live reference is removed. */
  recordRetiredAttachments(before: AssetManifest, after: AssetManifest, preserveRemoteRetirements = false): AssetManifest {
    const referencedBefore = new Set(Object.values(before.files).map(assetObjectId));
    const referencedAfter = new Set(Object.values(after.files).map(assetObjectId));
    const now = new Date().toISOString();
    const retired = { ...after.retired };
    // A live reference revives the object and cancels any prior retirement.
    for (const id of referencedAfter) delete retired[id];
    // If an object had been revived and is deleted again, it receives a new
    // full recovery window rather than inheriting an old tombstone timestamp.
    for (const id of referencedBefore) {
      if (!referencedAfter.has(id) && !(preserveRemoteRetirements && after.retired[id])) delete retired[id];
    }
    for (const entry of Object.values(before.files)) {
      const id = assetObjectId(entry);
      if (!referencedAfter.has(id) && !(preserveRemoteRetirements && retired[id])) {
        retired[id] = { sha256: entry.sha256, size: entry.size, markedAt: now };
      }
    }
    const sorted = Object.fromEntries(Object.entries(retired).sort(([left], [right]) => left.localeCompare(right)));
    if (JSON.stringify(sorted) === JSON.stringify(after.retired)) return after;
    return { version: after.version, files: after.files, retired: sorted };
  }

  async collectExpiredAttachmentRetention(vault: BinaryVault): Promise<void> {
    const manifest = await readManifest(vault);
    const records = Object.values(manifest.retired);
    if (!records.length) return;
    // The physical key contains only the hash, even if a stale record has a different size.
    const referenced = new Set(Object.values(manifest.files).map(entry => entry.sha256));
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const expired = records.filter((entry) => Date.parse(entry.markedAt) <= cutoff && !referenced.has(entry.sha256));
    if (!expired.length) return;
    const store = createAttachmentStore({ ...this.host.settings() }, this.host.logger);
    for (const entry of expired) await store.removeObject(entry.sha256);
    const retired = { ...manifest.retired };
    for (const entry of expired) delete retired[assetObjectId(entry)];
    await writeManifest(vault, { version: manifest.version, files: manifest.files, retired });
    const git = this.host.createRepository(vault);
    await git.stageManagedEventPath(MANIFEST_PATH);
    this.host.hasPublicStagedChanges = true;
    // Persist the completed collection so every device stops considering this
    // object eligible for another cleanup request.
    this.host.logger.debug("Expired public attachment retention records collected", { count: expired.length });
  }

  private async collectAttachmentCandidates(pendingNotes: ReadonlySet<string>, pendingAssets: ReadonlySet<string>, fullScan: boolean): Promise<Set<string>> {
    const candidates = new Set([...pendingAssets].map(normalizeVaultPath).filter(path => !isPrivatePath(path)));
    if (fullScan) {
      for (const file of this.host.app.vault.getFiles()) if (isAssetPath(file.path)) candidates.add(normalizeVaultPath(file.path));
    }
    const notes = [...pendingNotes]
      .map((path) => this.host.app.vault.getAbstractFileByPath(path))
      .filter((file): file is TFile => file instanceof TFile && file.extension === "md" && !isPrivatePath(file.path));
    if (!notes.length) return candidates;
    this.host.startProgress("检查改动笔记", notes.length, "notes");
    for (const file of notes) {
      const source = file.path;
      if (isPrivatePath(source)) continue;
      const content = await this.host.app.vault.read(file);
      if (file.path !== source) continue;
      for (const path of collectMarkdownReferences(content, source)) if (isAssetPath(path)) candidates.add(path);
      this.host.advanceProgress(file.path);
    }
    return candidates;
  }

  private manifestEntry(plan: AttachmentPlan): AssetManifestEntry {
    return {
      sha256: plan.hash,
      size: plan.size,
      mime: plan.mime,
      uploadedAt: new Date().toISOString(),
      uploadedBy: this.host.settings().gitUsername.trim() || "unknown",
      ...(this.host.settings().installationId ? { uploadedFrom: this.host.settings().installationId } : {})
    };
  }

  /** Fetch only the requested cover or book; browsing never prefetches ebooks. */
  async ensurePublicAsset(path: string): Promise<void> {
    if (!isAssetPath(path) || normalizeVaultPath(path) !== path) return;
    await this.host.runExclusive(async () => {
      const vault = this.host.createVault();
      if (await vault.exists(path)) return;
      const manifest = await readManifest(vault);
      if (!manifest.files[path]) throw new Error(`未找到附件：${path}`);
      try {
        await this.materializeRemoteAttachments(createEmptyManifest(), manifest, { targetPaths: new Set([path]), deferRetryableFailures: true });
        if (!(await vault.exists(path))) throw new Error(this.remoteAttachmentIssues.get(path) ?? `附件不可用：${path}`);
      } finally {
        this.host.progress = undefined;
        this.host.callbacks.onSnapshot(this.host.snapshot());
      }
    });
  }

  async ensureAttachmentsForFile(file: TFile): Promise<void> {
    if (file.extension !== "md") return;
    await this.host.runExclusive(() => this.ensureActiveNoteAttachments(file)).catch((error: unknown) => {
      this.host.logger.warn("On-demand attachment download failed", { path: file.path, error: String(error) });
    });
  }

  async ensureActiveNoteAttachments(file: TFile): Promise<void> {
    const vault = this.host.createVault();
    const manifest = await readManifest(vault);
    if (!Object.keys(manifest.files).length) return;
    const sourcePath = file.path;
    const content = await this.host.app.vault.cachedRead(file);
    if (file.path !== sourcePath) return;
    const resolve = (target: string) => this.host.app.metadataCache?.getFirstLinkpathDest?.(target, sourcePath)?.path;
    const references = (text: string) => collectManifestAttachmentReferences(text, sourcePath, (path) => path in manifest.files,
      (target, path) => !resolve(target) || resolve(target) === path, resolve);
    const deferred = this.host.settings().lazyAttachments ? metadataOnlyEbook(content, sourcePath, resolve, references) : undefined;
    const needed = new Set<string>();
    for (const path of references(content)) if (path !== deferred && (await vault.stat(path))?.type !== "file") needed.add(path);
    if (!needed.size) return;
    try {
      await this.materializeRemoteAttachments(createEmptyManifest(), manifest, { targetPaths: needed, deferRetryableFailures: true });
    } finally {
      this.host.progress = undefined;
      this.host.callbacks.onSnapshot(this.host.snapshot());
    }
  }

  hashLocalAttachment(vault: BinaryVault, path: string, size: number): Promise<string> {
    return size > S3_CHUNKED_DOWNLOAD_THRESHOLD ? sha256VaultFile(vault, path, size) : vault.read(path).then(sha256Hex);
  }

  async downloadAllAttachments(): Promise<void> {
    await this.host.runExclusive(async () => {
      const manifest = await readManifest(this.host.createVault());
      try {
        await this.materializeRemoteAttachments(createEmptyManifest(), manifest, {
          deferRetryableFailures: true
        });
      } finally {
        this.host.progress = undefined;
        this.host.callbacks.onSnapshot(this.host.snapshot());
      }
    });
  }

  async materializeRemoteAttachments(before: AssetManifest, after: AssetManifest, options: AttachmentMaterializationOptions = {}): Promise<void> {
    this.pruneRemoteAttachmentIssues(after);
    const targetPaths = options.targetPaths;
    const entries = Object.entries(after.files).filter(([path, entry]) => {
      if (targetPaths && !targetPaths.has(path)) return false;
      const previous = before.files[path];
      const localFileExists = isVaultFile(this.host.app.vault.getAbstractFileByPath(path));
      return this.remoteAttachmentIssues.has(path) || shouldMaterializeRemoteAttachment(previous, entry, localFileExists);
    });
    if (!entries.length) {
      this.host.logger.debug("Remote attachment materialization skipped", { candidates: 0 });
      return;
    }
    const vault = this.host.createVault();
    const attachmentStore = createAttachmentStore(this.host.settings(), this.host.logger);
    if (!attachmentStore.enabled()) throw new Error("公共附件对象存储配置不完整");
    const username = this.host.settings().gitUsername.trim() || "unknown";
    const installationId = this.host.settings().installationId;
    const startedAt = Date.now();
    const candidateBytes = entries.reduce((total, [, entry]) => total + entry.size, 0);
    const retryDelays = options.retryDelaysMs ?? FULL_IMPORT_ATTACHMENT_RETRY_DELAYS_MS;
    let downloaded = 0;
    let downloadedBytes = 0;
    let alreadyPresent = 0;
    let protectedLocal = 0;
    let deferredFailures = 0;
    let retryRound = 0;
    let pending = entries;
    const distinct403Objects = new Set<string>();
    this.host.logger.debug("Remote attachment materialization planned", {
      candidates: entries.length,
      candidateBytes,
      deferredRetries: options.deferRetryableFailures === true
    });
    this.host.startProgress("下载远端附件", entries.length, "download");

    const materializeOne = async (path: string, entry: AssetManifestEntry): Promise<void> => {
      const localStat = await vault.stat(path);
      const localHashNameMatches = hashFromAssetPath(path) === entry.sha256 && localStat?.type === "file" && localStat.size === entry.size;
      let matches = !options.verifyLocalBytes && localHashNameMatches;
      if (!matches && localStat?.type === "file" && localStat.size === entry.size
        && (options.verifyLocalBytes || entry.size <= S3_CHUNKED_DOWNLOAD_THRESHOLD)) {
        matches = await this.hashLocalAttachment(vault, path, localStat.size) === entry.sha256;
      }
      if (matches) {
        alreadyPresent += 1;
        this.remoteAttachmentIssues.delete(path);
        return;
      }
      if (shouldProtectMismatchedLocalAttachment(localStat?.type === "file", entry.uploadedBy, entry.uploadedFrom, installationId, username)) {
        protectedLocal += 1;
        this.remoteAttachmentIssues.set(path, `本地附件与远端清单不一致，已保留本地文件：${path}`);
        this.host.logger.warn("Local attachment differs from same-user manifest entry", { path, hash: entry.sha256 });
        return;
      }
      const verifyDestination = async () => {
        const current = await vault.stat(path);
        if (current?.type === "folder" || current?.type !== localStat?.type || current?.size !== localStat?.size || current?.mtime !== localStat?.mtime) {
          throw new Error(`附件路径在下载期间发生变化：${path}，请重试。`);
        }
      };
      const downloadStartedAt = Date.now();
      this.host.logger.debug("Attachment download started", { path, hash: entry.sha256, expectedSize: entry.size });
      if (entry.size > S3_CHUNKED_DOWNLOAD_THRESHOLD) {
        const temporaryPath = `${this.host.app.vault.configDir}/plugins/team-core/.downloads/${entry.sha256}.part`;
        if (await vault.exists(temporaryPath)) await vault.remove(temporaryPath);
        this.host.internalAssetWrites.add(path);
        try {
          await attachmentStore.downloadInChunks(entry.sha256, entry.size, (chunk) => vault.append(temporaryPath, chunk));
          this.host.logger.debug("Attachment Vault write started", { path, size: entry.size });
          // Unlike write(), rename() does not create parents. A cold vault may
          // not have an assets directory yet when its first download is chunked.
          await vault.mkdir(path.slice(0, path.lastIndexOf("/")));
          await verifyDestination();
          if (options.verifyLocalBytes && localStat?.type === "file") {
            // Obsidian's adapter will not rename over an existing file. Keep
            // the old bytes until the verified replacement is in place.
            const backup = `${temporaryPath}.${crypto.randomUUID()}.backup`;
            await vault.rename(path, backup);
            this.host.internalAssetWrites.add(path);
            try {
              await vault.rename(temporaryPath, path);
            } catch (error) {
              try { await vault.rename(backup, path); } catch {
                throw new Error(`附件替换失败，原文件保留在：${backup}；${String(error)}`);
              }
              throw error;
            }
            await vault.remove(backup);
          } else await vault.rename(temporaryPath, path);
          this.rememberSettledRemoteAttachmentWrite(path, entry);
        } finally {
          this.host.internalAssetWrites.delete(path);
          if (await vault.exists(temporaryPath)) await vault.remove(temporaryPath);
        }
        this.host.logger.debug("Attachment Vault write completed", { path, size: entry.size, durationMs: Date.now() - downloadStartedAt });
        this.host.logger.debug("Attachment download completed", { path, hash: entry.sha256, size: entry.size, durationMs: Date.now() - downloadStartedAt });
      } else {
        const data = await attachmentStore.download(entry.sha256);
        if (data.byteLength !== entry.size) throw new Error(`附件大小校验失败：${path}`);
        await verifyDestination();
        this.host.logger.debug("Attachment Vault write started", { path, size: data.byteLength });
        this.host.internalAssetWrites.add(path);
        try {
          await vault.write(path, data);
          this.rememberSettledRemoteAttachmentWrite(path, entry);
        } finally {
          this.host.internalAssetWrites.delete(path);
        }
        this.host.logger.debug("Attachment Vault write completed", { path, size: data.byteLength, durationMs: Date.now() - downloadStartedAt });
        this.host.logger.debug("Attachment download completed", { path, hash: entry.sha256, size: data.byteLength, durationMs: Date.now() - downloadStartedAt });
      }
      downloaded += 1;
      downloadedBytes += entry.size;
      this.remoteAttachmentIssues.delete(path);
    };

    while (pending.length) {
      const deferred: DeferredAttachmentDownload[] = [];
      const state: { abortError: Error | null } = { abortError: null };
      const runOne = async ([path, entry]: [string, AssetManifestEntry]): Promise<void> => {
        if (state.abortError) return;
        try {
          await materializeOne(path, entry);
          this.host.advanceProgress(path);
        } catch (error) {
          if (error instanceof S3NotFoundError) {
            this.remoteAttachmentIssues.set(path, `远端附件对象暂不可用：${path}（${entry.sha256}）`);
            this.host.logger.warn("Remote attachment object is missing", { path, hash: entry.sha256 });
            this.host.advanceProgress(path);
            return;
          }
          if (!options.deferRetryableFailures || !this.isRetryableAttachmentDownloadError(error)) {
            this.host.logger.error("Attachment download failed", { path, hash: entry.sha256, error: String(error) });
            state.abortError ??= error instanceof Error ? error : new Error(String(error));
            return;
          }
          deferred.push({ path, entry, error });
          deferredFailures += 1;
          if (error instanceof S3HttpError && error.status === 403) {
            distinct403Objects.add(entry.sha256);
            if (distinct403Objects.size >= FULL_IMPORT_MAX_DISTINCT_403) {
              state.abortError ??= new Error(`对象存储连续拒绝读取 ${distinct403Objects.size} 个不同附件（HTTP 403）；已停止导入，请检查附件存储访问配置后重试。`);
              return;
            }
          }
          this.host.logger.warn("Attachment download deferred", {
            path,
            hash: entry.sha256,
            attempt: retryRound + 1,
            error: String(error),
            status: error instanceof S3HttpError ? error.status : undefined,
            serviceCode: error instanceof S3HttpError ? error.serviceCode : undefined,
            requestId: error instanceof S3HttpError ? error.requestId : undefined
          });
        }
        if (Platform?.isMobile) await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      };

      const regularPending = pending.filter(([, entry]) => entry.size <= S3_CHUNKED_DOWNLOAD_THRESHOLD);
      const largePending = pending.filter(([, entry]) => entry.size > S3_CHUNKED_DOWNLOAD_THRESHOLD);
      await runWithConcurrency(regularPending, ATTACHMENT_UPLOAD_CONCURRENCY, runOne);
      for (const item of largePending) {
        if (state.abortError) break;
        await runOne(item);
      }
      if (state.abortError) throw state.abortError;
      if (!deferred.length) break;
      if (retryRound >= retryDelays.length) {
        for (const { path, entry, error } of deferred) {
          this.remoteAttachmentIssues.set(path, `远端附件下载暂未完成：${path}（${entry.sha256}；已重试 ${retryRound} 次）`);
          this.host.logger.error("Attachment download retries exhausted", { path, hash: entry.sha256, attempts: retryRound + 1, error: String(error) });
          this.host.advanceProgress(path);
        }
        break;
      }
      const delayMs = retryDelays[retryRound];
      retryRound += 1;
      this.host.updateProgress("等待重试远端附件", this.host.progress?.current ?? 0, entries.length, `${deferred.length} 个附件将在 ${Math.ceil(delayMs / 1000)} 秒后重试`);
      this.host.logger.debug("Attachment retry round scheduled", { round: retryRound, delayMs, deferred: deferred.length });
      await new Promise<void>((resolve) => window.setTimeout(resolve, delayMs));
      this.host.updateProgress("下载远端附件", this.host.progress?.current ?? 0, entries.length, `第 ${retryRound + 1} 轮`);
      pending = deferred.map(({ path, entry }) => [path, entry]);
    }
    this.host.logger.debug("Remote attachment materialization completed", {
      durationMs: Date.now() - startedAt,
      candidates: entries.length,
      candidateBytes,
      downloaded,
      downloadedBytes,
      alreadyPresent,
      protectedLocal,
      deferredFailures,
      retryRounds: retryRound,
      unresolved: this.remoteAttachmentIssues.size
    });
  }

  isRetryableAttachmentDownloadError(error: unknown): boolean {
    if (error instanceof S3HttpError) return [403, 408, 429, 500, 502, 503, 504].includes(error.status);
    if (error instanceof S3NotFoundError) return false;
    return this.host.isOffline(error);
  }

  /** Git may be up to date while attachment bytes are still temporarily unavailable. */
  pruneRemoteAttachmentIssues(manifest: AssetManifest): void {
    for (const path of this.remoteAttachmentIssues.keys()) {
      if (!manifest.files[path]) this.remoteAttachmentIssues.delete(path);
    }
  }

  /** Git may be up to date while attachment bytes are still temporarily unavailable. */
  finishRemoteAttachmentState(): boolean {
    if (!this.remoteAttachmentIssues.size) {
      this.host.lastError = "";
      return true;
    }
    const [path, message] = [...this.remoteAttachmentIssues.entries()].sort(([left], [right]) => left.localeCompare(right))[0];
    this.host.lastError = `${message}。将在下次同步重试；请确认上传该附件的设备或对象存储仍可访问。`;
    this.host.logger.error("Remote attachment materialization incomplete", { path, issues: this.remoteAttachmentIssues.size });
    this.host.setState("error");
    return false;
  }
}
