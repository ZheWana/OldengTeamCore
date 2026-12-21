import { Platform, TFile, type App } from "obsidian";
import { MANIFEST_PATH } from "./constants";
import { sha256Hex } from "./crypto";
import { type SyncStep } from "./sync-progress";
import { metadataOnlyEbook } from "./book-index";
import { hasPersonalReading } from "./reading-markdown";
import { GitRepository } from "./git";
import { assetObjectId, createEmptyManifest, readManifest, removeManifestEntry, updateManifestEntry, writeManifest, type ManifestCache } from "./manifest";
import { createAttachmentStore, type AttachmentStore } from "./attachment-store";
import { S3_CHUNKED_DOWNLOAD_THRESHOLD, S3HttpError, S3NotFoundError } from "./s3";
import { mimeFromPath } from "./mime";
import type { AssetManifest, AssetManifestEntry, Logger, SyncProgress, TeamCoreSettings } from "./types";
import { assetPathForHash, collectManifestAttachmentReferences, collectMarkdownReferences, hashFromAssetPath, isAssetPath, isCanonicalAssetPath, isPrivatePath, legacyHashFromAssetPath, normalizeVaultPath, readVaultInChunks, sha256VaultFile, VAULT_TRANSFER_CHUNK_SIZE, type BinaryVault } from "./vault";
import { ATTACHMENT_UPLOAD_CONCURRENCY, runWithConcurrency, shouldMaterializeRemoteAttachment, shouldProtectMismatchedLocalAttachment } from "./sync-policy";
import { AttachmentTransfers, publicStoreId } from "./attachment-transfers";
import { downloadRoot, matchesFile, publicationHolds, publishNew, replaceOrEvict } from "./attachment-install";
import { TransferCancelled, type DemandPhase, type DownloadProgress, type Priority } from "./attachment-transfer-machine";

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

/** Inspect the exact bytes being hashed, regardless of file extension. A
 * renamed ledger can have a long handwritten prefix or a split marker. */
function readingGuard(path:string) {
  const decoder=new TextDecoder();
  let tail="";
  return (chunk:ArrayBuffer)=>{
    const text=tail+decoder.decode(chunk);
    if (hasPersonalReading(text)) throw new Error(`公共附件包含个人阅读记录：${path}`);
    tail=text.slice(-64);
  };
}

function isVaultFile(value: unknown): value is TFile {
  return typeof TFile === "function" && value instanceof TFile;
}

interface UploadSource extends Pick<AssetManifestEntry, "sha256" | "size" | "mime"> {
  sourcePath: string;
  data?: ArrayBuffer;
  chunkHashes?: string[];
}

interface AttachmentPlan extends UploadSource {
  targetPath: string;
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
  external?: { epoch: number; priority: Priority; signal?: AbortSignal; live?: () => boolean; batch?: DownloadBatch; onProgress?: DownloadProgress };
}

interface DownloadBatch {
  epoch: number;
  phase: DemandPhase;
  controller: AbortController;
  current: number;
  total: number;
  wake?: () => void;
  message?: string;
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
  currentSettings?(): TeamCoreSettings;
  pending?(path: string): boolean;
  readonly app: App;
  startProgress(phase: string, total: number, step?: SyncStep): void;
  advanceProgress(item?: string): void;
  readonly internalAssetWrites: Set<string>;
  materialized?(path: string): Promise<void>;
  rewriteLinksForRenames(renames: ReadonlyMap<string, string>): Promise<boolean>;
  createRepository(vault?: BinaryVault, settings?: TeamCoreSettings, sharedPluginIds?: readonly string[]): GitRepository;
  hasPublicStagedChanges: boolean;
  runExclusive<T>(operation: () => Promise<T>): Promise<T>;
  readonly progress: SyncProgress | undefined;
  endPreview(): void;
  updateProgress(phase: string, current: number, total: number, item?: string): void;
  isOffline(error: unknown): boolean;
}

export class SyncAttachments {
  readonly transfers: AttachmentTransfers;
  constructor(private readonly host: SyncAttachmentsHost) {
    this.transfers = new AttachmentTransfers(() => host.currentSettings?.() ?? host.settings(), Platform?.isMobile ? 4 : undefined);
  }

  async checkDelayedWrite(path: string, size: number): Promise<boolean> {
    try { return await this.hashLocalAttachment(this.host.createVault(), path, size) === hashFromAssetPath(path); }
    catch { return false; }
  }

  private readonly manifestCache: ManifestCache = {};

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

  private async heldPublications(vault: BinaryVault): Promise<Set<string>> {
    const root = publicationHolds(this.host.app.vault.configDir);
    if (!await vault.exists(root)) return new Set();
    return new Set((await vault.list(root)).files.map(path => path.slice(path.lastIndexOf("/") + 1)));
  }

  async publicHash(vault:BinaryVault,path:string,size:number,chunkHashes:string[]):Promise<string> {
    if (size>VAULT_TRANSFER_CHUNK_SIZE && /\.md$/i.test(path)) throw new Error(`公共 Markdown 附件过大，无法核对个人阅读记录：${path}`);
    const inspect=readingGuard(path);
    return sha256VaultFile(vault,path,size,async chunk=>{
      inspect(chunk);
      if (size>VAULT_TRANSFER_CHUNK_SIZE) chunkHashes.push(await sha256Hex(chunk));
    });
  }

  async uploadSource(vault: BinaryVault, store: AttachmentStore, source: UploadSource, epoch: number, target: TeamCoreSettings): Promise<void> {
    const { sourcePath: path, sha256, size, mime } = source;
    this.transfers.assert(epoch, target);
    if (await vault.exists(`${publicationHolds(this.host.app.vault.configDir)}/${sha256}`)) throw new Error(`附件迁移未完成，请核对：${path}`);
    if (size > VAULT_TRANSFER_CHUNK_SIZE) {
      const hashes=source.chunkHashes;
      if (!hashes?.length) throw new Error(`公共附件缺少分片校验记录：${path}`);
      // A final digest/abort cannot retract bytes already sent to the server.
      return this.transfers.upload(epoch, sha256, size, () => store.ensureUploadedFromChunks(sha256, size, mime, async onChunk => {
        let index=0;
        await readVaultInChunks(vault,path,size,async(chunk,start,total)=>{
          if (await sha256Hex(chunk)!==hashes[index++]) throw new Error(`附件在同步时发生变化：${path}`);
          await onChunk(chunk,start,total);
        });
        if (index!==hashes.length) throw new Error(`附件分片数量不一致：${path}`);
      }));
    }
    const data = source.data ?? await vault.read(path);
    source.data = undefined;
    if (data.byteLength !== size || await sha256Hex(data) !== sha256) {
      this.host.logger.error("Attachment changed before upload", { path, expectedSize: size, actualSize: data.byteLength, hash: sha256 });
      throw new Error(`附件在同步时发生变化：${path}`);
    }
    this.transfers.assert(epoch, target);
    readingGuard(path)(data);
    return this.transfers.upload(epoch, sha256, size, () => store.ensureUploaded(sha256, data, mime));
  }

  async prepareAttachments(pendingNotes: ReadonlySet<string>, pendingAssets: ReadonlySet<string>, forceFullScan = false, approvedRemovals: readonly string[] = []): Promise<boolean> {
    const epoch = this.transfers.refresh();
    const target = { ...this.host.settings() };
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
    const held = await this.heldPublications(vault);
    // Keep at most one chunk of small-file snapshots across the entire scan.
    // Anything else is re-read and revalidated by a bounded upload worker.
    let remainingCacheBytes = VAULT_TRANSFER_CHUNK_SIZE;
    const knownObjects = new Set(Object.values(next.files).map(assetObjectId));
    this.host.startProgress(forceFullScan ? "筛选待规范附件" : "检查改动附件", candidates.size, "assets");
    for (const sourcePath of candidates) {
      const indexed = this.host.app.vault.getAbstractFileByPath(sourcePath);
      // A verified migration may reach the disk before the Vault's create event.
      // Never reinterpret a missing index entry for an existing manifest file
      // as a new upload, especially while reviewing a pending deletion.
      const unindexedHash = !indexed && !manifest.files[sourcePath] && pendingAssets.has(sourcePath) && isCanonicalAssetPath(sourcePath)
        ? hashFromAssetPath(sourcePath) : undefined;
      const stat = unindexedHash ? await vault.stat(sourcePath) : null;
      const file = indexed instanceof TFile ? indexed : stat?.type === "file"
        ? { path: sourcePath, stat, extension: sourcePath.split(".").pop() } : undefined;
      if (!file || isPrivatePath(file.path) || (!isAssetPath(file.path) && !pendingAssets.has(normalizeVaultPath(file.path)))) {
        this.host.advanceProgress(sourcePath);
        continue;
      }
      const normalizedSource = normalizeVaultPath(file.path);
      const current = next.files[normalizedSource];
      const namedHash = hashFromAssetPath(normalizedSource) ?? legacyHashFromAssetPath(normalizedSource);
      if (namedHash && held.has(namedHash)) throw new Error(`附件迁移未完成，请核对：${normalizedSource}`);
      const isExplicitlyDirty = pendingAssets.has(normalizedSource);
      const trustedNamedHash = !forceFullScan && !isExplicitlyDirty
        && namedHash
        && current?.sha256 === namedHash
        && current.size === file.stat.size;
      let hash: string | undefined = trustedNamedHash ? namedHash : undefined;
      let size = current?.size;
      let data: ArrayBuffer | undefined;
      const chunkHashes:string[]=[];
      if (!hash || size === undefined) {
        const readStartedAt = Date.now();
        size = file.stat.size;
        this.host.logger.debug("Attachment hash started", { path: normalizedSource, expectedSize: size, chunked: size > VAULT_TRANSFER_CHUNK_SIZE });
        if (size > VAULT_TRANSFER_CHUNK_SIZE) {
          hash = await this.publicHash(vault, normalizedSource, size,chunkHashes);
        } else {
          data = await vault.read(normalizedSource);
          readingGuard(normalizedSource)(data);
          hash = await sha256Hex(data);
          size = data.byteLength;
        }
        this.host.logger.debug("Attachment hash completed", { path: normalizedSource, size, durationMs: Date.now() - readStartedAt, hash });
      }
      if (unindexedHash && unindexedHash !== hash) throw new Error(`待索引附件内容已变化：${normalizedSource}`);
      if (held.has(hash)) throw new Error(`附件迁移未完成，请核对：${normalizedSource}`);
      const targetPath = assetPathForHash(hash, file.extension);
      const objectId = assetObjectId({ sha256: hash, size });
      const requiresUpload = !knownObjects.has(objectId);
      if (requiresUpload) knownObjects.add(objectId);
      if (!requiresUpload || size > remainingCacheBytes) data = undefined;
      else if (data) remainingCacheBytes -= size;
      plans.push({ sourcePath: normalizedSource, targetPath, sha256: hash, size, mime: mimeFromPath(targetPath), data, chunkHashes, requiresUpload });
      this.host.advanceProgress(normalizedSource);
    }

    const uploads = plans.filter((plan) => plan.requiresUpload);
    if (uploads.length) {
      const attachmentStore = createAttachmentStore(this.host.settings(), this.host.logger);
      if (!attachmentStore.enabled()) throw new Error("公共附件对象存储配置不完整");
      this.host.startProgress("上传新附件", uploads.length, "upload");
      await runWithConcurrency(uploads, ATTACHMENT_UPLOAD_CONCURRENCY, async (plan) => {
        const uploadStartedAt = Date.now();
        this.host.logger.debug("Attachment upload started", { path: plan.sourcePath, hash: plan.sha256, size: plan.size, mime: plan.mime });
        await this.uploadSource(vault, attachmentStore, plan, epoch, target);
        this.host.logger.debug("Attachment upload completed", { path: plan.sourcePath, hash: plan.sha256, size: plan.size, durationMs: Date.now() - uploadStartedAt });
        this.host.advanceProgress(plan.sourcePath);
      });
    }

    const renames = new Map<string, string>();
    for (const plan of plans) {
      this.transfers.assert(epoch, target);
      if (plan.requiresUpload && plan.sourcePath === plan.targetPath && ((await vault.stat(plan.sourcePath))?.size !== plan.size
        || await this.hashLocalAttachment(vault, plan.sourcePath, plan.size) !== plan.sha256)) throw new Error(`附件在上传期间已变化：${plan.sourcePath}`);
      if (plan.sourcePath !== plan.targetPath) {
        const source = this.host.app.vault.getAbstractFileByPath(plan.sourcePath);
        if (!(source instanceof TFile)) continue;
        const destination = this.host.app.vault.getAbstractFileByPath(plan.targetPath);
        this.host.internalAssetWrites.add(plan.sourcePath);
        this.host.internalAssetWrites.add(plan.targetPath);
        try {
          if (destination instanceof TFile) {
            const destinationHash = await sha256VaultFile(vault, plan.targetPath, destination.stat.size);
            if (destinationHash !== plan.sha256) throw new Error(`哈希附件路径已被不同内容占用：${plan.targetPath}`);
          } else if (destination || await vault.exists(plan.targetPath)) {
            throw new Error(`哈希附件路径无法使用：${plan.targetPath}`);
          }
          if (await sha256VaultFile(vault, plan.sourcePath, plan.size) !== plan.sha256 || source.path !== plan.sourcePath) {
            throw new Error(`附件在整理期间已变化：${plan.sourcePath}`);
          }
          this.transfers.assert(epoch, target);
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
      if (!previous || previous.sha256 !== plan.sha256 || previous.size !== plan.size || previous.mime !== plan.mime) {
        next = updateManifestEntry(next, plan.targetPath, this.manifestEntry(plan));
      }
    }
    this.transfers.assert(epoch, target);
    const linksChanged = await this.host.rewriteLinksForRenames(renames);
    next = this.recordRetiredAttachments(manifest, next);
    const manifestChanged = JSON.stringify(next) !== JSON.stringify(manifest);
    this.transfers.assert(epoch, target);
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

  async collectExpiredAttachmentRetention(vault: BinaryVault, stillPublished: () => Promise<boolean>): Promise<void> {
    const manifest = await readManifest(vault);
    const records = Object.values(manifest.retired);
    if (!records.length) return;
    // The physical key contains only the hash, even if a stale record has a different size.
    const referenced = new Set(Object.values(manifest.files).map(entry => entry.sha256));
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const expired = records.filter((entry) => Date.parse(entry.markedAt) <= cutoff && !referenced.has(entry.sha256) && !this.transfers.busy(entry));
    // A teammate may have revived an object since our initial remote check.
    if (!expired.length || !await stillPublished()) return;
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
      sha256: plan.sha256,
      size: plan.size,
      mime: plan.mime,
      uploadedAt: new Date().toISOString(),
      uploadedBy: this.host.settings().gitUsername.trim() || "unknown",
      ...(this.host.settings().installationId ? { uploadedFrom: this.host.settings().installationId } : {})
    };
  }

  private readonly planning = new Map<string, Promise<AssetManifest | undefined>>();

  /** Coalesce only immutable reads. A demand still owns its own cancellation and write check. */
  async ensurePublicAsset(path: string, signal?: AbortSignal, cover = false, onProgress?: DownloadProgress): Promise<void> {
    if (!isCanonicalAssetPath(path)) return;
    if (signal?.aborted) throw new TransferCancelled();
    const epoch = this.transfers.refresh();
    const key = `${epoch}:${path}`;
    let pending = this.planning.get(key);
    if (!pending) {
      pending = this.host.runExclusive(async () => {
        const vault = this.host.createVault();
        if (await vault.exists(path)) return;
        const manifest = await readManifest(vault, this.manifestCache);
        if (!manifest.files[path]) throw new Error(`未找到附件：${path}`);
        return manifest;
      }).finally(() => this.planning.delete(key));
      this.planning.set(key, pending);
    }
    const manifest = await pending;
    if (manifest) await this.materializeRemoteAttachments(createEmptyManifest(), manifest, {
      targetPaths: new Set([path]), deferRetryableFailures: true, external: { epoch, priority: cover ? 3 : 0, signal, onProgress }
    });
  }

  async repair(path: string): Promise<void> {
    const epoch = this.transfers.refresh();
    const manifest = await this.host.runExclusive(() => readManifest(this.host.createVault()));
    if (!manifest.files[path]) throw new Error("清单中没有该附件");
    await this.materializeRemoteAttachments(createEmptyManifest(), manifest, {
      verifyLocalBytes: true, targetPaths: new Set([path]), external: { epoch, priority: 0 }
    });
  }

  private batch?: DownloadBatch;
  private batchTask?: Promise<void>;

  status() {
    const batch = this.batch;
    return { jobs: this.transfers.snapshot(), batch: batch && { phase: batch.phase, current: batch.current, total: batch.total, message: batch.message } };
  }

  control(action: "pause" | "resume" | "cancel"): void {
    const batch = this.batch;
    if (!batch || !this.batchTask) return;
    if (action === "cancel") {
      batch.phase = "cancelled";
      batch.controller.abort();
      batch.wake?.();
    } else if (action === "pause" && batch.phase !== "cancelled") {
      batch.phase = "paused";
      batch.controller.abort();
    } else if (action === "resume" && batch.phase === "paused") {
      batch.phase = "waiting";
      batch.wake?.();
    }
  }

  refreshTarget(): number {
    const epoch = this.transfers.refresh();
    if (this.batchTask && this.batch?.epoch !== epoch) {
      // A sleeping/paused batch has no pool lease left to cancel. Wake it
      // explicitly so new credentials can start a fresh batch immediately.
      this.control("cancel");
      this.batchTask = undefined;
    }
    return epoch;
  }

  downloadAll(): Promise<void> {
    const epoch = this.refreshTarget();
    if (this.batchTask) return this.batchTask;
    const batch: DownloadBatch = { epoch, controller: new AbortController(), phase: "checking", total: 0, current: 0 };
    this.batch = batch;
    this.batchTask = this.runBatch(batch).catch((error: unknown) => {
      batch.phase = error instanceof TransferCancelled ? "cancelled" : "failed";
      batch.message = error instanceof Error ? error.message : String(error);
      throw error;
    }).finally(() => { if (this.batch === batch) this.batchTask = undefined; });
    return this.batchTask;
  }

  private async runBatch(batch: DownloadBatch): Promise<void> {
    const { epoch } = batch;
    for (;;) {
      if (batch.phase === "paused") await new Promise<void>(resolve => { batch.wake = resolve; });
      if (batch.phase === "cancelled") throw new TransferCancelled();
      const controller = batch.controller = new AbortController();
      const manifest = await this.host.runExclusive(() => readManifest(this.host.createVault()));
      if (controller.signal.aborted) continue;
      batch.phase = "waiting";
      batch.current = 0;
      batch.total = Object.keys(manifest.files).length;
      try {
        await this.materializeRemoteAttachments(createEmptyManifest(), manifest, {
          deferRetryableFailures: true, external: { epoch, priority: 2, signal: controller.signal, batch }
        });
        if (controller.signal.aborted) continue;
        batch.phase = "delivered";
        return;
      } catch (error) { if (!controller.signal.aborted) throw error; }
    }
  }

  async ensureAttachmentsForFile(file: TFile): Promise<void> {
    if (file.extension !== "md" || isPrivatePath(file.path)) return;
    const epoch = this.transfers.refresh();
    const path = file.path;
    await this.host.runExclusive(() => this.planNote(file)).then(async plan => {
      if (plan) await this.materializeRemoteAttachments(createEmptyManifest(), plan.manifest, {
        targetPaths: plan.needed, deferRetryableFailures: true, external: { epoch, priority: 1, live: () => file.path === path }
      });
    }).catch((error: unknown) => {
      this.host.logger.warn("On-demand attachment download failed", { path: file.path, error: String(error) });
    });
  }

  private async planNote(file: TFile) {
    const sourcePath = file.path;
    if (isPrivatePath(sourcePath)) return;
    const vault = this.host.createVault();
    const manifest = await readManifest(vault, this.manifestCache);
    if (file.path !== sourcePath) return;
    const content = await this.host.app.vault.cachedRead(file);
    if (file.path !== sourcePath) return;
    const resolve = (target: string) => this.host.app.metadataCache?.getFirstLinkpathDest?.(target, sourcePath)?.path;
    const references = (text: string) => collectManifestAttachmentReferences(text, sourcePath, (path) => path in manifest.files,
      (target, path) => !resolve(target) || resolve(target) === path, resolve);
    const deferred = this.host.settings().lazyAttachments ? metadataOnlyEbook(content, sourcePath, resolve, references) : undefined;
    const paths = Array.from(references(content)).filter(path => path !== deferred);
    const present = new Set<string>();
    await runWithConcurrency(paths, this.transfers.concurrency, async path => {
      if ((await vault.stat(path))?.type === "file") present.add(path);
    });
    const needed = new Set(paths.filter(path => !present.has(path)));
    if (!needed.size || file.path !== sourcePath) return;
    return { manifest, needed };
  }

  hashLocalAttachment(vault: BinaryVault, path: string, size: number): Promise<string> {
    return size > S3_CHUNKED_DOWNLOAD_THRESHOLD ? sha256VaultFile(vault, path, size) : vault.read(path).then(sha256Hex);
  }

  async materializeRemoteAttachments(before: AssetManifest, after: AssetManifest, options: AttachmentMaterializationOptions = {}): Promise<void> {
    const { external } = options;
    const epoch = external?.epoch ?? this.transfers.refresh();
    const target = { ...(external ? this.host.currentSettings?.() ?? this.host.settings() : this.host.settings()) };
    const check = () => {
      this.transfers.assert(epoch, target);
      if (external?.signal?.aborted || external?.live?.() === false) throw new TransferCancelled();
    };
    check();
    const issues = external ? new Map<string, string>() : this.remoteAttachmentIssues;
    if (!external) this.pruneRemoteAttachmentIssues(after);
    const targetPaths = options.targetPaths;
    const candidates = targetPaths ? Array.from(targetPaths, path => [path, after.files[path]] as [string, AssetManifestEntry]) : Object.entries(after.files);
    const entries = candidates.filter(([path, entry]) => {
      if (!entry) return false;
      const previous = before.files[path];
      const localFileExists = isVaultFile(this.host.app.vault.getAbstractFileByPath(path));
      return this.remoteAttachmentIssues.has(path) || shouldMaterializeRemoteAttachment(previous, entry, localFileExists);
    });
    if (!entries.length) {
      this.host.logger.debug("Remote attachment materialization skipped", { candidates: 0 });
      return;
    }
    const vault = this.host.createVault();
    const attachmentStore = createAttachmentStore(target, this.host.logger);
    if (!attachmentStore.enabled()) throw new Error("公共附件对象存储配置不完整");
    const username = target.gitUsername.trim() || "unknown";
    const installationId = target.installationId;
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
    if (!external) this.host.startProgress("下载远端附件", entries.length, "download");
    const watch = this.transfers.watch(entries.map(([path]) => path));
    const folders = new Set<string>();
    const root = downloadRoot(this.host.app.vault.configDir);
    let stagingReady: Promise<void> | undefined;

    const materializeOne = async (path: string, entry: AssetManifestEntry): Promise<void> => {
      check();
      watch.assert(path);
      const localStat = await vault.stat(path);
      const localHashNameMatches = hashFromAssetPath(path) === entry.sha256 && localStat?.type === "file" && localStat.size === entry.size;
      let matches = !options.verifyLocalBytes && localHashNameMatches;
      if (!matches && localStat?.type === "file" && localStat.size === entry.size
        && (options.verifyLocalBytes || entry.size <= S3_CHUNKED_DOWNLOAD_THRESHOLD)) {
        matches = await this.hashLocalAttachment(vault, path, localStat.size) === entry.sha256;
      }
      if (matches) {
        alreadyPresent += 1;
        issues.delete(path);
        return;
      }
      if (localStat && (!options.verifyLocalBytes || shouldProtectMismatchedLocalAttachment(localStat.type === "file", entry.uploadedBy, entry.uploadedFrom, installationId, username))) {
        protectedLocal += 1;
        issues.set(path, `本地附件与远端清单不一致，已保留本地文件：${path}`);
        this.host.logger.warn("Local attachment differs from same-user manifest entry", { path, hash: entry.sha256 });
        return;
      }
      const original = localStat && await this.hashLocalAttachment(vault, path, localStat.size);
      check();
      await this.transfers.download(epoch, vault, root, attachmentStore, entry, external?.priority ?? 0, external?.signal, async payload => {
        const sole = payload.claim?.() ?? false;
        const temporary = sole && payload.temporary ? payload.temporary : `${root}/${crypto.randomUUID()}.part`;
        let staged = false;
        const stage = async () => {
          if (payload.data && vault.stageDownload) {
            await (stagingReady ??= vault.mkdir(root));
            await vault.stageDownload(temporary, payload.data);
            staged = true;
            return;
          }
          staged = true;
          if (payload.data) await vault.write(temporary, payload.data);
          else if (payload.temporary && temporary !== payload.temporary) {
            await readVaultInChunks(vault, payload.temporary, entry.size, chunk => vault.append(temporary, chunk));
          }
        };
        const install = async () => {
          check();
          const folder = path.slice(0, path.lastIndexOf("/"));
          if (!folders.has(folder)) { await vault.mkdir(folder); folders.add(folder); }
          if (external) {
            const live = (await readManifest(vault, this.manifestCache)).files[path];
            if (!live || assetObjectId(live) !== assetObjectId(entry)) throw new Error(`附件清单已变化：${path}`);
          }
          const current = sole && vault.publishNew && !localStat ? null : await vault.stat(path);
          if (current?.type === "file" && current.size === entry.size && await this.hashLocalAttachment(vault, path, current.size) === entry.sha256) return;
          if (current?.type === "folder" || current?.type !== localStat?.type || current?.size !== localStat?.size || current?.mtime !== localStat?.mtime) {
            throw new Error(`附件路径在下载期间发生变化：${path}，请重试。`);
          }
          const guard = () => {
            check();
            watch.assert(path);
            if (this.host.pending?.(path)) throw new Error(`附件有待处理的本地修改：${path}`);
          };
          guard();
          try {
            if (!staged) await stage();
            // The network digest does not cover a silently corrupted adapter write.
            if (!await matchesFile(vault, temporary, entry)) throw new Error(`附件暂存校验失败：${path}`);
            guard();
            this.host.internalAssetWrites.add(path);
            if (original && localStat) {
              await replaceOrEvict(vault, root, await sha256Hex(publicStoreId(target)), path, { sha256: original, size: localStat.size }, () => {
                guard();
                this.host.internalAssetWrites.add(path);
              }, { temporary, sha256: entry.sha256, size: entry.size });
            } else await publishNew(vault, temporary, path, entry);
            staged = false;
            this.rememberSettledRemoteAttachmentWrite(path, entry);
            await this.host.materialized?.(path);
          } finally {
            this.host.internalAssetWrites.delete(path);
          }
        };
        try {
          check();
          // With multiple consumers, defer copying until the previous installer
          // has had a chance to satisfy the same path. Never clone a PDF per tab.
          if (sole) await stage();
          if (external) await this.host.runExclusive(install);
          else await install();
        } finally {
          if (staged && await vault.exists(temporary)) await vault.remove(temporary);
        }
      }, !external, external?.onProgress);
      downloaded += 1;
      downloadedBytes += entry.size;
      issues.delete(path);
    };

    try { while (pending.length) {
      const deferred: DeferredAttachmentDownload[] = [];
      const state: { abortError: Error | null } = { abortError: null };
      const runOne = async ([path, entry]: [string, AssetManifestEntry]): Promise<void> => {
        if (state.abortError) return;
        try {
          await materializeOne(path, entry);
          if (external?.batch) external.batch.current++;
          if (!external) this.host.advanceProgress(path);
        } catch (error) {
          if (error instanceof S3NotFoundError) {
            issues.set(path, `远端附件对象暂不可用：${path}（${entry.sha256}）`);
            this.host.logger.warn("Remote attachment object is missing", { path, hash: entry.sha256 });
            if (!external) this.host.advanceProgress(path);
            return;
          }
          if (error instanceof TransferCancelled && external?.signal?.aborted) {
            state.abortError ??= error;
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

      // A queue of large objects must not occupy all producers waiting on the
      // single large-file slot. Keep one producer feeding it alongside small GETs.
      const large = pending.filter(([, entry]) => entry.size > S3_CHUNKED_DOWNLOAD_THRESHOLD);
      const concurrency = this.transfers.concurrency;
      if (large.length && external) {
        const small = pending.filter(([, entry]) => entry.size <= S3_CHUNKED_DOWNLOAD_THRESHOLD);
        await Promise.all([runWithConcurrency(large, 1, runOne), runWithConcurrency(small, concurrency, runOne)]);
      } else await runWithConcurrency(pending, concurrency, runOne);
      if (state.abortError) throw state.abortError;
      if (!deferred.length) break;
      if (retryRound >= retryDelays.length) {
        for (const { path, entry, error } of deferred) {
          issues.set(path, `远端附件下载暂未完成：${path}（${entry.sha256}；已重试 ${retryRound} 次）`);
          this.host.logger.error("Attachment download retries exhausted", { path, hash: entry.sha256, attempts: retryRound + 1, error: String(error) });
          if (!external) this.host.advanceProgress(path);
        }
        break;
      }
      const delayMs = deferred.reduce((delay, { error }) => {
        if (!(error instanceof S3HttpError)) return delay;
        const ms = error.retryDelayMs();
        // Do not hold the sync queue for a long server cooldown. Interactive
        // downloads wait outside that queue and may tolerate a longer delay.
        if (ms > (external ? 60_000 : 10_000)) throw error;
        return Math.max(delay, ms);
      }, retryDelays[retryRound]);
      retryRound += 1;
      if (!external) this.host.updateProgress("等待重试远端附件", this.host.progress?.current ?? 0, entries.length, `${deferred.length} 个附件将在 ${Math.ceil(delayMs / 1000)} 秒后重试`);
      this.host.logger.debug("Attachment retry round scheduled", { round: retryRound, delayMs, deferred: deferred.length });
      check();
      if (external?.batch) external.batch.phase = "backoff";
      await new Promise<void>(resolve => {
        const wake = () => { window.clearTimeout(timer); external?.signal?.removeEventListener("abort", wake); resolve(); };
        const timer = window.setTimeout(wake, delayMs);
        external?.signal?.addEventListener("abort", wake, { once: true });
      });
      check();
      if (external?.batch) external.batch.phase = "waiting";
      if (!external) this.host.updateProgress("下载远端附件", this.host.progress?.current ?? 0, entries.length, `第 ${retryRound + 1} 轮`);
      pending = deferred.map(({ path, entry }) => [path, entry]);
    } } finally { watch.release(); }
    if (external && issues.size) throw new Error(Array.from(issues.values())[0]);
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
  remoteAttachmentError(): string | undefined {
    if (!this.remoteAttachmentIssues.size) return undefined;
    const [path, message] = [...this.remoteAttachmentIssues.entries()].sort(([left], [right]) => left.localeCompare(right))[0];
    this.host.logger.error("Remote attachment materialization incomplete", { path, issues: this.remoteAttachmentIssues.size });
    return `${message}。将在下次同步重试；请确认上传该附件的设备或对象存储仍可访问。`;
  }
}
