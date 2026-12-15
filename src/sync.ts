import { FileSystemAdapter, Platform, TFile, TFolder, type App, type Editor } from "obsidian";
import { AGENTS_RULES_PATH, MANIFEST_PATH, DEFAULT_BRANCH, PRIVATE_FOLDER } from "./constants";
import { ensureAgentsGuide, readTeamAgentsRules, writeTeamAgentsRules } from "./agents-guide";
import { createDesktopHookChmod, ensureGitCliGuardHooks } from "./git-guard";
import { formatSyncGuardError, validatePublicChangesBeforeCommit } from "./sync-guard";
import { sha256Hex } from "./crypto";
import { SyncTimeline, type SyncOperation, type SyncStep } from "./sync-progress";
import { metadataOnlyEbook } from "./book-index";
import { GitRepository, type ConflictEditorSession, type ConflictResolution, type PublicWorktreeChange } from "./git";
import { assertRemoteAdminPermission } from "./inbox-pull";
import { PluginLogger } from "./logger";
import { assetObjectId, createEmptyManifest, readManifest, removeManifestEntry, updateManifestEntry, validateManifest, writeManifest } from "./manifest";
import { createAttachmentStore } from "./attachment-store";
import { S3_CHUNKED_DOWNLOAD_THRESHOLD, S3HttpError, S3NotFoundError } from "./s3";
import { PrivateNotesSynchronizer, type PrivateSyncResult } from "./private-sync";
import { mimeFromPath } from "./mime";
import type { AssetManifest, AssetManifestEntry, LocalChangeItem, LocalChangeSnapshot, LocalChangeStatus, Logger, PendingPublicMove, PrivateSyncState, PublicSyncTransaction, SyncProgress, SyncSnapshot, SyncState, TeamCoreSettings } from "./types";
import { assetPathForHash, collectManifestAttachmentReferences, collectMarkdownReferences, createVaultAdapter, ensureAssetsExcluded, hashFromAssetPath, isAssetPath, isManagedPath, isPrivateAssetPath, isPrivatePath, isTrashPath, legacyHashFromAssetPath, listRemoteOverwriteFiles, normalizeVaultPath, pastedImageExtension, pastedImageTargetPath, planFastRemoteReset, pruneEmptyManagedFolders, readVaultInChunks, repairMovedAttachmentLinks, rewriteAssetReferences, VAULT_TRANSFER_CHUNK_SIZE, type BinaryVault } from "./vault";
import { applySharedPluginState as applySharedPluginStateToVault, isCommunityPluginStatePath, readCommunityPluginIds, readSharedPluginIds, readSharedPluginState, SHARED_PLUGIN_STATE_PATH, writeSharedPluginIds, writeSharedPluginState } from "./shared-plugins";
import {
  ATTACHMENT_UPLOAD_CONCURRENCY,
  classifyPrivateLocalChange,
  classifyPublicFolderDeletionPaths,
  classifyPublicLocalChange,
  groupRemoteDeletionPaths,
  isPublicPluginConfigurationPath,
  mergePendingPublicMove,
  pushWithNonFastForwardRetry,
  runWithConcurrency,
  shouldCommitManagedChanges,
  shouldMaterializeRemoteAttachment,
  shouldNormalizeMovedAttachment,
  shouldProtectMismatchedLocalAttachment,
  shouldPublishPrivateDraftRename,
  shouldTrackPrivateSyncEvent,
  shouldTrackVaultEvent,
  takePendingPaths,
  type PublicFolderDeletionPaths,
  type RemoteDeletionDecision,
  type RemoteDeletionGroups,
  type RemoteReconciliationResult
} from "./sync-policy";
import {
  planPrivateDraftPublication,
  planPublicNotePrivatization,
  sha256VaultFile,
  type MarkdownSnapshot,
  type PrivateDraftAttachmentPlan,
  type PrivateDraftPublicationPlan
} from "./attachment-planner";

export {
  classifyPrivateLocalChange,
  classifyPublicFolderDeletionPaths,
  classifyPublicLocalChange,
  groupRemoteDeletionPaths,
  isPublicPluginConfigurationPath,
  mergePendingPublicMove,
  pushWithNonFastForwardRetry,
  shouldCommitManagedChanges,
  shouldMaterializeRemoteAttachment,
  shouldNormalizeMovedAttachment,
  shouldProtectMismatchedLocalAttachment,
  shouldPublishPrivateDraftRename,
  shouldTrackPrivateSyncEvent,
  shouldTrackVaultEvent,
  takePendingPaths,
  runWithConcurrency,
  planPrivateDraftPublication,
  planPublicNotePrivatization,
  type MarkdownSnapshot,
  type PrivateDraftAttachmentPlan,
  type PrivateDraftPublicationPlan,
  type PublicFolderDeletionPaths,
  type RemoteDeletionDecision,
  type RemoteDeletionGroups,
  type RemoteReconciliationResult
};

const SHARED_PLUGIN_POLL_INTERVAL_MS = 15_000;
const SHARED_PLUGIN_FORCE_CONTENT_CHECK_EVERY = 20;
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

export interface SyncCallbacks {
  onSnapshot(snapshot: SyncSnapshot): void;
  onNotice(message: string): void;
  onRestartRequired(): void;
  onPrivateSyncState(state: PrivateSyncState): void | Promise<void>;
  onPendingDeletionPaths?(paths: string[]): void | Promise<void>;
  onPendingDeletionFolders?(folders: string[]): void | Promise<void>;
  onPendingPublicMoves?(moves: PendingPublicMove[]): void | Promise<void>;
  onPublicSyncTransaction?(transaction: PublicSyncTransaction | undefined): void | Promise<void>;
  confirmRemoteDeletions?(groups: RemoteDeletionGroups): Promise<RemoteDeletionDecision>;
  confirmPublicConfigurationChanges?(changes: readonly PublicWorktreeChange[]): Promise<boolean>;
}

export interface ConnectionInfo {
  localRepository: boolean;
  localHasManagedFiles: boolean;
  localRemoteUrl?: string;
  remoteHasCommits: boolean;
}

export interface RemoteClearResult {
  deletedS3Objects: number;
  deletedGitBranch: boolean;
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

interface AttachmentMaterializationOptions {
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

export class SyncCoordinator {
  private state: SyncState = "uninitialized";
  private pendingFiles = new Set<string>();
  private pendingAssets = new Set<string>();
  /** Cached result of the durable HEAD ↔ index public-change journal. */
  private hasPublicStagedChanges = false;
  /** Latest immediate public-index write, awaited by an explicit manual sync. */
  private publicStagePersistence: Promise<void> = Promise.resolve();
  private localCheckGeneration = 0;
  private localCheckTimer: number | undefined;
  private privateSyncDirty = false;
  /** Persisted, generation-aware private-note event journal. */
  private privatePendingPaths = new Set<string>();
  /** A recovery/import boundary may deliberately request one complete scan. */
  private privateFullScanPending = false;
  /** Serializes durable private event-journal updates. */
  private privateStatePersistence: Promise<void> = Promise.resolve();
  private internalMarkdownWrites = new Set<string>();
  private internalAssetWrites = new Set<string>();
  /** Successful remote attachment writes awaiting one delayed Vault event. */
  private settledRemoteAttachmentWrites = new Map<string, SettledRemoteAttachmentWrite>();
  /** Exact public paths written by a Team Core Git transaction, not user edits. */
  private internalManagedWrites = new Set<string>();
  private internalDraftNoteMoves = new Set<string>();
  private fileMoveRevisions = new WeakMap<TFile, number>();
  private pendingDraftPublications = new Map<symbol, { file: TFile; originalPath: string }>();
  private pendingNotePrivatizations = new Map<symbol, { file: TFile; originalPath: string }>();
  private internalCommunityPluginWriteDepth = 0;
  /** One recurring quiet-window timer for public and private automatic sync. */
  private debounceTimer: number | undefined;
  private running: Promise<void> | undefined;
  private lastError = "";
  private lastSyncAt: number | undefined;
  private currentAuthor: string | undefined;
  private progress: SyncProgress | undefined;
  private timeline: SyncTimeline | undefined;
  private fullAttachmentScanPending = false;
  private sharedPluginIds: string[] = [];
  private restartRequiredAfterSync = false;
  /** A full attachment reconciliation is scheduled only at recovery boundaries. */
  private recoveryAttachmentCheckComplete = false;
  /** A full public worktree recovery runs once at startup or after an explicit recovery boundary. */
  private publicRecoveryCheckComplete = false;
  /** Forces one authoritative stage/commit after Git restores lost event state. */
  private recoveryCommitPending = false;
  private sharedPluginPollTimer: number | undefined;
  private sharedPluginFingerprint: string | undefined;
  private sharedPluginPollCount = 0;
  /** Invalidates outstanding asynchronous poll passes after restart/unload. */
  private sharedPluginPollGeneration = 0;
  private syncRunSequence = 0;
  private activeSyncRunId: number | undefined;
  /** Paths whose remote bytes could not be materialized in the current session. */
  private remoteAttachmentIssues = new Map<string, string>();
  readonly logger: Logger;

  constructor(private readonly app: App, private readonly settings: () => TeamCoreSettings, private readonly callbacks: SyncCallbacks, logger?: Logger) {
    this.logger = logger ?? new PluginLogger();
    if (settings().privateSyncEnabled) {
      for (const path of settings().privateSyncState.pendingPaths ?? []) this.privatePendingPaths.add(path);
      this.privateFullScanPending = settings().privateSyncState.baselineEstablished !== true;
      this.privateSyncDirty = this.privatePendingPaths.size > 0 || this.privateFullScanPending;
    }
  }

  private createVault(): BinaryVault {
    return createVaultAdapter(this.app.vault.adapter);
  }

  private createRepository(vault: BinaryVault = this.createVault(), settings: TeamCoreSettings = this.settings(), sharedPluginIds: readonly string[] = this.sharedPluginIds): GitRepository {
    return new GitRepository(vault, settings, this.logger, this.app.vault.configDir, sharedPluginIds);
  }

  start(): void {
    // Persisting event journals calls start() too. Keep the local check alive
    // across settings saves, including saves made by the check itself.
    this.clearSyncTimers();
    const settings = this.settings();
    const pollGeneration = ++this.sharedPluginPollGeneration;
    void this.initializeSharedPluginPoll(pollGeneration);
    this.sharedPluginPollTimer = window.setInterval(() => void this.pollSharedPluginChanges(false, pollGeneration), SHARED_PLUGIN_POLL_INTERVAL_MS);
    if (settings.autoSync) this.armAutomaticSyncTimer();
  }

  stop(): void {
    this.localCheckGeneration++;
    if (this.localCheckTimer !== undefined) window.clearTimeout(this.localCheckTimer);
    this.localCheckTimer = undefined;
    this.clearSyncTimers();
  }

  private clearSyncTimers(): void {
    if (this.debounceTimer !== undefined) window.clearTimeout(this.debounceTimer);
    if (this.sharedPluginPollTimer !== undefined) window.clearInterval(this.sharedPluginPollTimer);
    this.debounceTimer = undefined;
    this.sharedPluginPollTimer = undefined;
    this.sharedPluginFingerprint = undefined;
    this.sharedPluginPollCount = 0;
    this.sharedPluginPollGeneration += 1;
  }

  /**
   * Community plugins often save their own `data.json` through an adapter
   * which bypasses Obsidian's Vault events.  Keep that narrow boundary
   * observable even while automatic sync is off: polling records a local
   * Git change, but only the user's enabled automatic-sync mode may publish.
   */
  private async initializeSharedPluginPoll(generation: number): Promise<void> {
    await this.pollSharedPluginChanges(true, generation);
  }

  private async pollSharedPluginChanges(forceContentCheck: boolean, generation: number): Promise<void> {
    if (generation !== this.sharedPluginPollGeneration) return;
    try {
      const outcome = await this.runExclusive(async () => {
        if (generation !== this.sharedPluginPollGeneration) return undefined;
        const vault = this.createVault();
        this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
        const git = this.createRepository(vault);
        if (!(await git.exists())) return { detected: false, hasChanges: false };

        // Ordinary ticks read only path, size and mtime under explicitly
        // shared plugin folders.  A bounded full content check covers
        // adapters with coarse timestamps or same-size rewrites.
        const fingerprint = await git.sharedPluginWorktreeFingerprint();
        if (generation !== this.sharedPluginPollGeneration) return undefined;
        this.sharedPluginPollCount += 1;
        const contentCheckRequired = forceContentCheck
          || this.sharedPluginFingerprint === undefined
          || this.sharedPluginPollCount % SHARED_PLUGIN_FORCE_CONTENT_CHECK_EVERY === 0;
        if (!contentCheckRequired && fingerprint === this.sharedPluginFingerprint) {
          return { detected: false, hasChanges: this.hasPublicStagedChanges };
        }

        const staged = await git.stageSharedPluginWorktreeChanges();
        this.sharedPluginFingerprint = await git.sharedPluginWorktreeFingerprint();
        this.hasPublicStagedChanges = await git.hasStagedPublicChanges();
        return { detected: staged.length > 0, hasChanges: this.hasPublicStagedChanges };
      });
      if (!outcome || generation !== this.sharedPluginPollGeneration || !outcome.detected) return;

      this.logger.debug("Background shared-plugin configuration change detected", {
        sharedPluginCount: this.sharedPluginIds.length,
        hasPublicChanges: outcome.hasChanges,
        automaticSync: this.settings().autoSync
      });
      if (outcome.hasChanges && this.canReconcileLocalChanges()) this.setState("local-changes");
      // scheduleSync itself is a local state refresh when automatic sync is
      // disabled, and only arms the existing debounce when it is enabled.
      this.scheduleSync();
    } catch (error) {
      // This is observational recovery for third-party writes. An unavailable
      // adapter must never surface as a synchronization failure on its own.
      this.logger.debug("Unable to poll shared-plugin configuration", { error: String(error) });
    }
  }

  markFileChanged(file: TFile): void {
    const path = normalizeVaultPath(file.path);
    if (this.internalManagedWrites.delete(path)) return;
    if (this.internalAssetWrites.delete(path)) return;
    if (this.consumeSettledRemoteAttachmentWrite(path, file.stat.size)) return;
    if (isPrivatePath(path)) {
      if (!shouldTrackPrivateSyncEvent(this.settings())) return;
      this.queuePrivatePaths([this.privateRelativePath(path)]);
      this.schedulePrivateSync();
      return;
    }
    if (isCommunityPluginStatePath(path, this.app.vault.configDir)) {
      if (this.internalCommunityPluginWriteDepth > 0) return;
      this.stagePublicEvent(SHARED_PLUGIN_STATE_PATH);
      return;
    }
    // Attachments are managed through S3 rather than Git, but their Vault
    // events still need to enter the attachment preparation queue.
    if (!shouldTrackVaultEvent(path, this.app.vault.configDir, this.sharedPluginIds)) return;
    if (isAssetPath(path)) {
      this.pendingAssets.add(path);
      this.scheduleSync();
      return;
    }
    if (this.internalMarkdownWrites.delete(path)) return;
    // Markdown paths remain in this small queue only so attachment-reference
    // rewriting can inspect the note incrementally. Public Git state itself
    // is staged immediately and never inferred from this queue.
    if (path.endsWith(".md")) this.pendingFiles.add(path);
    this.stagePublicEvent(path);
  }

  private rememberSettledRemoteAttachmentWrite(path: string, entry: AssetManifestEntry): void {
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
  private consumeSettledRemoteAttachmentWrite(path: string, size: number): boolean {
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
    this.logger.debug("Ignored delayed Vault event for materialized remote attachment", {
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

  markManagedPathChanged(path: string): void {
    const normalized = normalizeVaultPath(path);
    if (!isManagedPath(normalized, this.app.vault.configDir, this.sharedPluginIds)) return;
    if (normalized.endsWith(".md")) this.pendingFiles.add(normalized);
    this.stagePublicEvent(normalized);
  }

  markFileDeleted(file: TFile): void {
    const path = normalizeVaultPath(file.path);
    if (this.internalManagedWrites.delete(path)) return;
    // In on-demand (lazyAttachments) mode, local assets/ is a disposable cache.
    // Missing or locally cleared cache files must never be treated as team-wide deletions.
    if (this.settings().lazyAttachments && isAssetPath(path)) return;
    this.forgetPendingPublicMoves(path);
    if (path === MANIFEST_PATH) {
      this.fullAttachmentScanPending = true;
      this.stagePublicEvent(path);
      return;
    }
    this.rememberPendingDeletion(path);
    this.markFileChanged(file);
  }

  /** Serialize immediate public staging with all Git-mutating sync operations. */
  private stagePublicEvent(path: string): void {
    const normalized = normalizeVaultPath(path);
    if (!normalized) return;
    this.localCheckGeneration++;
    const task = this.runExclusive(async () => {
      const vault = this.createVault();
      this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
      const git = this.createRepository(vault);
      if (!(await git.exists())) return false;
      await git.stageManagedEventPath(normalized);
      return git.hasStagedPublicChanges();
    }).then((hasStagedChanges) => {
      this.hasPublicStagedChanges = hasStagedChanges;
      if ((hasStagedChanges || this.pendingFiles.size) && this.state !== "syncing" && this.state !== "conflict" && this.state !== "uninitialized") this.setState("local-changes");
      this.scheduleSync();
    }).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error("Immediate public staging failed", { path: normalized, error: message });
      this.callbacks.onNotice(`无法记录本地公共修改：${message}`);
    });
    this.publicStagePersistence = task.catch(() => undefined);
  }

  private rememberPendingDeletion(path: string): void {
    this.rememberPendingDeletions([path]);
  }

  private rememberPendingDeletions(paths: readonly string[]): void {
    const candidates = paths.map(normalizeVaultPath).filter((path) => path && !isPrivatePath(path));
    if (!candidates.length) return;
    const current = this.settings().pendingDeletionPaths ?? [];
    const next = [...new Set([...current, ...candidates])].sort();
    if (next.length === current.length && next.every((path, index) => path === current[index])) return;
    this.settings().pendingDeletionPaths = next;
    void this.callbacks.onPendingDeletionPaths?.(next);
  }

  private rememberPendingDeletionFolder(path: string): void {
    const folder = normalizeVaultPath(path);
    if (!folder || isPrivatePath(folder)) return;
    const current = this.settings().pendingDeletionFolders ?? [];
    const next = [...new Set([...current, folder])].sort();
    if (next.length === current.length && next.every((candidate, index) => candidate === current[index])) return;
    this.settings().pendingDeletionFolders = next;
    void this.callbacks.onPendingDeletionFolders?.(next);
  }

  private async discardPendingDeletionPaths(paths: readonly string[]): Promise<void> {
    const handled = new Set(paths.map(normalizeVaultPath).filter(Boolean));
    if (!handled.size) return;
    const currentPaths = this.settings().pendingDeletionPaths ?? [];
    const nextPaths = currentPaths.filter((path) => !handled.has(normalizeVaultPath(path)));
    if (nextPaths.length !== currentPaths.length) {
      this.settings().pendingDeletionPaths = nextPaths;
      await this.callbacks.onPendingDeletionPaths?.(nextPaths);
    }
    const currentFolders = this.settings().pendingDeletionFolders ?? [];
    const nextFolders = currentFolders.filter((folder) => nextPaths.some((path) => path === folder || path.startsWith(`${folder}/`)));
    if (nextFolders.length !== currentFolders.length) {
      this.settings().pendingDeletionFolders = nextFolders;
      await this.callbacks.onPendingDeletionFolders?.(nextFolders);
    }
  }

  private isPublicSyncPath(path: string): boolean {
    const normalized = normalizeVaultPath(path);
    return isAssetPath(normalized) || isManagedPath(normalized, this.app.vault.configDir, this.sharedPluginIds);
  }

  private rememberPendingPublicMove(sourcePath: string, targetPath: string): void {
    if (!this.isPublicSyncPath(sourcePath) || !this.isPublicSyncPath(targetPath)) return;
    const next = mergePendingPublicMove(this.settings().pendingPublicMoves ?? [], sourcePath, targetPath);
    this.settings().pendingPublicMoves = next;
    void this.callbacks.onPendingPublicMoves?.(next);
  }

  private forgetPendingPublicMoves(path: string): void {
    const normalized = normalizeVaultPath(path);
    const current = this.settings().pendingPublicMoves ?? [];
    const next = current.filter((move) => move.from !== normalized && move.to !== normalized);
    if (next.length === current.length) return;
    this.settings().pendingPublicMoves = next;
    void this.callbacks.onPendingPublicMoves?.(next);
  }

  markFileRenamed(file: TFile, oldPath: string): void {
    const previous = normalizeVaultPath(oldPath);
    const current = normalizeVaultPath(file.path);
    if (this.internalManagedWrites.has(previous) || this.internalManagedWrites.has(current)) {
      this.internalManagedWrites.delete(previous);
      this.internalManagedWrites.delete(current);
      return;
    }
    const moveRevision = (this.fileMoveRevisions.get(file) ?? 0) + 1;
    this.fileMoveRevisions.set(file, moveRevision);
    if (this.internalDraftNoteMoves.has(previous) || this.internalDraftNoteMoves.has(current)) {
      this.internalDraftNoteMoves.delete(previous);
      this.internalDraftNoteMoves.delete(current);
      return;
    }
    if (this.internalAssetWrites.has(previous) || this.internalAssetWrites.has(current)) {
      this.internalAssetWrites.delete(previous);
      this.internalAssetWrites.delete(current);
      return;
    }
    if (isPrivatePath(previous) && isPrivatePath(current)) {
      if (!shouldTrackPrivateSyncEvent(this.settings())) return;
      this.queuePrivatePaths([this.privateRelativePath(previous), this.privateRelativePath(current)]);
      this.schedulePrivateSync();
      return;
    }
    if (previous === MANIFEST_PATH) {
      this.fullAttachmentScanPending = true;
      this.stagePublicEvent(MANIFEST_PATH);
      return;
    }
    if (shouldPublishPrivateDraftRename(previous, current, file.extension, this.app.vault.configDir, this.sharedPluginIds)) {
      const token = Symbol(current);
      this.pendingDraftPublications.set(token, { file, originalPath: previous });
      this.publicStagePersistence = this.runExclusive(() => this.publishPrivateDraft(file, previous, moveRevision))
        .catch((error) => {
          this.progress = undefined;
          this.lastError = error instanceof Error ? error.message : String(error);
          this.setState("error");
          this.callbacks.onNotice(`私人草稿发布失败：${this.lastError}`);
          this.logger.error("Private draft publication failed", { source: previous, error: this.lastError });
        })
        .finally(() => this.pendingDraftPublications.delete(token));
      return;
    }
    if (file.extension === "md" && !isPrivatePath(previous) && isPrivatePath(current)
      && isManagedPath(previous, this.app.vault.configDir, this.sharedPluginIds)) {
      const token = Symbol(current);
      this.pendingNotePrivatizations.set(token, { file, originalPath: previous });
      this.publicStagePersistence = this.runExclusive(() => this.privatizePublicNote(file, previous, moveRevision))
        .catch((error) => {
          this.progress = undefined;
          this.lastError = error instanceof Error ? error.message : String(error);
          this.setState("error");
          this.callbacks.onNotice(`笔记移入“私人笔记”失败：${this.lastError}`);
          this.logger.error("Public note privatization failed", { source: previous, error: this.lastError });
        })
        .finally(() => this.pendingNotePrivatizations.delete(token));
      return;
    }
    if (isAssetPath(previous)) {
      this.rememberPendingPublicMove(previous, current);
      this.pendingAssets.add(previous);
      if (shouldNormalizeMovedAttachment(previous, current, this.app.vault.configDir)) this.pendingAssets.add(current);
      this.scheduleSync();
      return;
    }
    if (isPrivateAssetPath(previous) && shouldNormalizeMovedAttachment(previous, current, this.app.vault.configDir)) {
      this.pendingAssets.add(current);
      this.scheduleSync();
      return;
    }
    if (file.extension === "md" && this.settings().lazyAttachments
      && previous.split("/").length !== current.split("/").length
      && isManagedPath(previous, this.app.vault.configDir) && isManagedPath(current, this.app.vault.configDir)) {
      const repair = this.runExclusive(() => this.repairPublicMove(file, previous, current, moveRevision));
      this.publicStagePersistence = repair.catch((error: unknown) => {
        this.logger.warn("Unable to repair moved attachment links", { path: current, error });
      });
    }
    if (isManagedPath(previous, this.app.vault.configDir, this.sharedPluginIds) && !isPrivatePath(previous) && previous !== MANIFEST_PATH) {
      this.rememberPendingPublicMove(previous, current);
      if (previous.endsWith(".md")) this.pendingFiles.add(previous);
      this.stagePublicEvent(previous);
    }
    this.markFileChanged(file);
  }

  markFolderRenamed(folder: TFolder, oldPath: string): void {
    const previousRoot = normalizeVaultPath(oldPath);
    const currentRoot = normalizeVaultPath(folder.path);
    const visit = (current: TFolder): void => {
      for (const child of current.children) {
        if (child instanceof TFile) {
          const suffix = normalizeVaultPath(child.path).slice(currentRoot.length).replace(/^\/+/, "");
          this.markFileRenamed(child, suffix ? `${previousRoot}/${suffix}` : previousRoot);
        } else if (child instanceof TFolder) visit(child);
      }
    };
    visit(folder);
  }

  markFolderDeleted(folder: TFolder): void {
    const normalized = normalizeVaultPath(folder.path);
    if (isPrivatePath(normalized)) {
      if (!shouldTrackPrivateSyncEvent(this.settings())) return;
      const relative = this.privateRelativePath(normalized);
      const known = Object.keys(this.settings().privateSyncState.entries)
        .filter((path) => !relative || path === relative || path.startsWith(`${relative}/`));
      this.queuePrivatePaths(known, !known.length);
      this.schedulePrivateSync();
      return;
    }
    if (this.settings().lazyAttachments && (normalized === "assets" || isAssetPath(normalized))) {
      return;
    }
    const descendants: string[] = [];
    const visit = (current: TFolder): void => {
      for (const child of current.children) {
        if (child instanceof TFile) descendants.push(normalizeVaultPath(child.path));
        else if (child instanceof TFolder) visit(child);
      }
    };
    visit(folder);
    const classified = classifyPublicFolderDeletionPaths(descendants, this.app.vault.configDir, this.sharedPluginIds);
    this.rememberPendingDeletionFolder(normalized);
    // An empty folder has no Git entry to stage. Preserve the root as a
    // fallback only for adapter-visible managed/asset folders whose children
    // were unavailable at event time.
    if (!classified.managedPaths.length && !classified.assetPaths.length) {
      if (!this.isPublicSyncPath(normalized)) return;
      this.rememberPendingDeletions([normalized]);
      if (isAssetPath(normalized)) this.pendingAssets.add(normalized);
      else this.stagePublicEvent(normalized);
      this.fullAttachmentScanPending ||= isAssetPath(normalized);
    } else {
      this.rememberPendingDeletions([...classified.managedPaths, ...classified.assetPaths]);
      for (const path of classified.managedPaths) this.stagePublicEvent(path);
      for (const path of classified.assetPaths) this.pendingAssets.add(path);
      this.fullAttachmentScanPending ||= classified.assetPaths.length > 0;
    }
    this.scheduleSync();
  }

  handleEditorPaste(event: ClipboardEvent, editor: Editor, sourceFile: TFile | null): boolean {
    if (!sourceFile) return false;
    const images = Array.from(event.clipboardData?.files ?? []).filter((file) => file.type.toLowerCase().startsWith("image/"));
    if (!images.length) return false;
    void this.insertPastedImages(images, editor, sourceFile);
    return true;
  }

  async prepareLocalVault(): Promise<void> {
    const vault = this.createVault();
    try {
      if (ensureAssetsExcluded(this.app.vault)) this.logger.debug("已将公共和私人附件目录加入 Obsidian 排除文件规则");
    } catch (error) {
      this.logger.warn("无法将 assets 加入 Obsidian 排除文件规则", error);
    }
    this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
    const existing = await vault.stat(PRIVATE_FOLDER);
    if (existing && existing.type !== "folder") throw new Error(`无法创建私人笔记文件夹：${PRIVATE_FOLDER} 已被文件占用`);
    await vault.mkdir(PRIVATE_FOLDER);
    try {
      await ensureAgentsGuide(vault, this.app.vault.configDir);
    } catch (error) {
      this.logger.warn("无法更新本机 AGENTS.md 托管规范区块", error);
    }
    try {
      await ensureGitCliGuardHooks(vault, this.app.vault.configDir, createDesktopHookChmod(this.app));
    } catch (error) {
      this.logger.warn("无法写入外部 Git CLI 保护钩子", error);
    }
  }

  async readTeamAgentsRules(): Promise<{ content: string; exists: boolean }> {
    return readTeamAgentsRules(this.createVault(), this.app.vault.configDir);
  }

  async saveTeamAgentsRules(content: string): Promise<void> {
    const vault = this.createVault();
    const changed = await writeTeamAgentsRules(vault, content, this.app.vault.configDir);
    await ensureAgentsGuide(vault, this.app.vault.configDir);
    await this.refreshState();
    if (changed && this.state !== "uninitialized") this.stagePublicEvent(AGENTS_RULES_PATH);
  }

  async setSharedPluginIds(ids: readonly string[]): Promise<void> {
    const vault = this.createVault();
    await writeSharedPluginIds(vault, this.app.vault.configDir, ids);
    this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
    await this.refreshState();
    // This is Team Core's own write, so it must not depend on a Vault modify
    // event arriving later.  data.json remains outside isManagedPath and is
    // never staged by this path.
    if (this.state !== "uninitialized") this.stagePublicEvent(".gitignore");
  }

  private scheduleSync(): void {
    this.scheduleLocalCheck();
    this.armAutomaticSyncTimer();
  }

  private scheduleLocalCheck(): void {
    const generation = ++this.localCheckGeneration;
    if (this.localCheckTimer !== undefined) window.clearTimeout(this.localCheckTimer);
    this.localCheckTimer = window.setTimeout(() => {
      this.localCheckTimer = undefined;
      void this.recheckLocalChanges(generation);
    }, 800);
  }

  /**
   * The same user-facing quiet window controls both local auto-push and
   * passive remote refresh. Every local activity restarts it; after a run it
   * is armed again, so an idle Vault still periodically fetches teammate work.
   */
  private armAutomaticSyncTimer(): void {
    if (!this.settings().autoSync) return;
    if (this.debounceTimer !== undefined) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = window.setTimeout(() => void this.flushDebounce(), this.settings().autoSyncIdleMs);
  }

  private canReconcileLocalChanges(): boolean {
    return this.activeSyncRunId === undefined && this.state !== "syncing" && this.state !== "conflict" && this.state !== "uninitialized";
  }

  private async recheckLocalChanges(generation: number): Promise<void> {
    const current = () => generation === this.localCheckGeneration && this.canReconcileLocalChanges();
    if (!current()) return;
    try {
      await this.runExclusive(async () => {
        if (current()) await this.inspectLocalChanges();
      });
    } catch (error) {
      this.logger.debug("Unable to recheck pending local changes", { error: String(error) });
    }
  }

  /** Serialize the settings reset after any old private journal writes. */
  async setPrivateSyncEnabled(enabled: boolean): Promise<void> {
    await this.runExclusive(async () => {
      await this.flushPrivateStatePersistence();
      this.localCheckGeneration++;
      this.settings().privateSyncEnabled = enabled;
      this.privatePendingPaths.clear();
      this.privateFullScanPending = enabled;
      this.privateSyncDirty = enabled;
      await this.persistPrivateSyncState({ version: 1, entries: {} });
      this.callbacks.onSnapshot(this.snapshot());
    });
    await this.recheckLocalChanges(this.localCheckGeneration);
  }

  private schedulePrivateSync(): void {
    const settings = this.settings();
    if (!shouldTrackPrivateSyncEvent(settings)) {
      this.privateSyncDirty = false;
      return;
    }
    if (this.canReconcileLocalChanges()) this.setState("local-changes");
    this.scheduleSync();
  }

  private privateRelativePath(path: string): string {
    const normalized = normalizeVaultPath(path);
    return normalized === PRIVATE_FOLDER ? "" : normalized.slice(`${PRIVATE_FOLDER}/`.length);
  }

  /**
   * Record the exact private paths before scheduling. The callback persists the
   * journal immediately; a crash or plugin reload therefore falls back to a
   * bounded per-path reconciliation instead of a full private-tree hash.
   */
  private queuePrivatePaths(paths: readonly string[], requireFullScan = false): void {
    for (const path of paths) {
      const normalized = normalizeVaultPath(path);
      if (normalized) this.privatePendingPaths.add(normalized);
    }
    this.privateFullScanPending ||= requireFullScan;
    this.privateSyncDirty = this.privatePendingPaths.size > 0 || this.privateFullScanPending;
    const current = this.settings().privateSyncState;
    void this.persistPrivateSyncState({
      version: 1,
      entries: current.entries,
      baselineEstablished: current.baselineEstablished,
      pendingPaths: [...this.privatePendingPaths].sort()
    });
  }

  private persistPrivateSyncState(state: PrivateSyncState): Promise<void> {
    this.privateStatePersistence = this.privateStatePersistence
      .catch(() => undefined)
      .then(() => Promise.resolve(this.callbacks.onPrivateSyncState(state)));
    return this.privateStatePersistence;
  }

  /** Wait until no event has appended a newer private-path journal batch. */
  private async flushPrivateStatePersistence(): Promise<void> {
    while (true) {
      const pending = this.privateStatePersistence;
      await pending;
      if (pending === this.privateStatePersistence) return;
    }
  }

  async flushDebounce(): Promise<void> {
    if (this.debounceTimer !== undefined) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = undefined;
    if (!this.settings().autoSync) return;
    try {
      // A public cycle always fetches and merges first. With no local changes
      // it is therefore a cheap remote-refresh pass; with local changes it
      // remains the existing complete bidirectional synchronization.
      await this.runCycle(true);
      if (this.settings().privateSyncEnabled && !this.settings().privateSyncWithTeam) {
        await this.syncPrivateNotes();
      }
    } finally {
      // An edit arriving while the cycle runs already armed a fresher window.
      if (this.debounceTimer === undefined) this.armAutomaticSyncTimer();
    }
  }

  async awaitStaging(): Promise<void> {
    while (true) {
      const staging = this.publicStagePersistence;
      await staging;
      if (staging === this.publicStagePersistence) break;
    }
  }

  async runManual(onConfirmationRequired?: () => void): Promise<void> {
    await this.awaitStaging();
    if (onConfirmationRequired) {
      if (this.state === "conflict") return;
      if (this.running) { onConfirmationRequired(); return; }
      await this.runCycle(true, onConfirmationRequired);
      return;
    }
    this.logger.debug("Manual synchronization requested", {
      state: this.state,
      pendingFiles: this.pendingFiles.size,
      pendingAssets: this.pendingAssets.size,
      privateSyncEnabled: this.settings().privateSyncEnabled,
      privateSyncDirty: this.privateSyncDirty
    });
    if (this.debounceTimer !== undefined && (this.hasPublicStagedChanges || this.pendingFiles.size || this.pendingAssets.size || (this.privateSyncDirty && this.settings().privateSyncWithTeam))) {
      await this.flushDebounce();
      return;
    }
    await this.runCycle(true);
  }

  async syncPrivateNotes(): Promise<void> {
    if (!this.settings().privateSyncEnabled) throw new Error("请先在设置中启用“私人笔记多端同步”");
    await this.runExclusive(async () => {
      this.beginSync("private", "同步私人笔记");
      try {
        await this.executePrivateNotesSync(this.createVault());
        this.lastError = "";
        await this.refreshState();
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
        this.progress = undefined;
        this.setState(this.isOffline(error) ? "offline" : "error");
        this.logger.error("Private note synchronization failed", { error: this.lastError });
        throw error;
      }
    });
  }

  async pullPrivateNotes(overwrite = false): Promise<void> {
    if (!this.settings().privateSyncEnabled) throw new Error("请先在设置中启用“私人笔记多端同步”");
    await this.runExclusive(async () => {
      this.beginSync("private", "从远端导入私人笔记");
      try {
        const vault = this.createVault();
        const result = await this.executePrivateNotesPull(vault, overwrite);
        this.recordPrivatePullResult(result);
        this.lastError = "";
        await this.refreshState();
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
        this.progress = undefined;
        this.setState(this.isOffline(error) ? "offline" : "error");
        this.logger.error("Private note remote pull failed", { error: this.lastError, overwrite });
        throw error;
      }
    });
  }

  async normalizeAllAttachments(): Promise<void> {
    this.fullAttachmentScanPending = true;
    if (this.debounceTimer !== undefined) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = undefined;
    await this.runCycle(true);
    if (this.fullAttachmentScanPending) await this.runCycle(true);
  }

  /**
   * Copies the complete verified public attachment set to the currently
   * selected provider. Provider changes are intentionally explicit: a Git
   * manifest names bytes by hash but cannot move those bytes between stores.
   */
  async migratePublicAttachmentsToConfiguredStore(): Promise<number> {
    return this.runExclusive(async () => {
      const previousState = this.state;
      this.beginSync("single", "迁移公共附件");
      try {
        const vault = this.createVault();
        const store = createAttachmentStore(this.settings(), this.logger);
        if (!store.enabled()) throw new Error("公共附件对象存储配置不完整");
        const manifest = await readManifest(vault);
        const entries = Object.entries(manifest.files).sort(([left], [right]) => left.localeCompare(right));
        this.startProgress("迁移公共附件", Math.max(entries.length, 1));
        for (const [path, entry] of entries) {
          const file = this.app.vault.getAbstractFileByPath(path);
          if (!(file instanceof TFile) || file.stat.size !== entry.size || hashFromAssetPath(path) !== entry.sha256) {
            throw new Error(`无法迁移附件，本地文件缺失或与清单不一致：${path}`);
          }
          const actualHash = await sha256VaultFile(vault, path, file.stat.size);
          if (actualHash !== entry.sha256) throw new Error(`无法迁移附件，本地文件哈希不一致：${path}`);
          if (entry.size > VAULT_TRANSFER_CHUNK_SIZE) {
            await store.ensureUploadedFromChunks(entry.sha256, entry.size, entry.mime, (onChunk) => readVaultInChunks(vault, path, entry.size, onChunk));
          } else {
            const data = await vault.read(path);
            await store.ensureUploaded(entry.sha256, data, entry.mime);
          }
          this.advanceProgress(path);
        }
        if (!entries.length) this.advanceProgress("没有需要迁移的公共附件");
        this.lastError = "";
        this.setState(previousState === "syncing" ? "synced" : previousState);
        return entries.length;
      } catch (error) {
        this.progress = undefined;
        this.lastError = error instanceof Error ? error.message : String(error);
        this.setState(this.isOffline(error) ? "offline" : "error");
        throw error;
      }
    });
  }

  async refreshState(): Promise<void> {
    const vault = this.createVault();
    try {
      this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
      const git = this.createRepository(vault);
      if (!(await git.exists()) || !(await git.remoteUrl())) {
        this.setState("uninitialized");
        return;
      }
      await git.configureWorktreeMode();
      const conflicts = await git.conflictedFiles();
      if (conflicts.length) {
        this.lastError = `待解决的 Git 冲突：${conflicts.join(", ")}`;
        this.setState("conflict");
        return;
      }
      await this.recoverLocalWorktree(git, vault);
      await this.reconcilePendingPublicMoves(git);
      this.pruneRemoteAttachmentIssues(await readManifest(vault));
      if (!this.finishRemoteAttachmentState()) return;
      // Git cannot prove that the separate attachment and private queues are clean.
      const hasGitChanges = await git.hasStagedPublicChanges();
      this.hasPublicStagedChanges = hasGitChanges;
      const hasPrivateLocalChanges = this.privateSyncDirty && this.settings().privateSyncEnabled;
      const pending = this.pendingFiles.size || this.pendingAssets.size || this.fullAttachmentScanPending || hasPrivateLocalChanges;
      const finalState = hasGitChanges || pending ? "local-changes" : "synced";
      this.logger.debug("Authoritative synchronization state evaluated", {
        syncRunId: this.activeSyncRunId,
        gitChanges: hasGitChanges,
        privateChanges: hasPrivateLocalChanges,
        pendingFiles: this.pendingFiles.size,
        pendingAssets: this.pendingAssets.size,
        fullAttachmentScanPending: this.fullAttachmentScanPending,
        recoveryCommitPending: this.recoveryCommitPending,
        privatePendingPaths: this.privatePendingPaths.size,
        privateFullScanPending: this.privateFullScanPending,
        finalState
      });
      this.setState(finalState);
      if (pending) this.scheduleLocalCheck();
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.setState(this.isOffline(error) ? "offline" : "error");
    }
  }

  async getConflictEditorSession(): Promise<ConflictEditorSession> {
    return this.runExclusive(async () => {
      const vault = this.createVault();
      this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
      const git = this.createRepository(vault);
      return git.getConflictEditorSession();
    });
  }

  async resolveConflicts(resolutions: readonly ConflictResolution[]): Promise<SyncSnapshot> {
    await this.runExclusive(async () => {
      const vault = this.createVault();
      const previousSharedPluginIds = [...this.sharedPluginIds];
      this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
      const git = this.createRepository(vault);
      const transaction = this.settings().publicSyncTransaction;
      if (transaction?.phase === "conflict" && transaction.stashOid) {
        const paths = await git.teamCoreStashPaths(transaction.stashOid);
        await this.withInternalManagedWrites(paths, () => git.resolveConflicts(resolutions));
        await this.persistPublicSyncTransaction({ ...transaction, phase: "restored" });
        await git.dropTeamCoreStash(transaction.id, transaction.stashOid);
        await this.persistPublicSyncTransaction(undefined);
      } else {
        await git.resolveConflicts(resolutions);
      }
      this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
      const enabledStateChanged = await this.applySharedPluginState(vault);
      this.recordSharedPluginChange(previousSharedPluginIds, this.sharedPluginIds, enabledStateChanged);
      for (const { path } of resolutions) this.pendingFiles.delete(path);
      this.lastError = "";
      this.progress = undefined;
      this.setState("local-changes");
    });
    await this.runCycle(true);
    return this.snapshot();
  }

  async clearRemoteData(): Promise<RemoteClearResult> {
    if (this.debounceTimer !== undefined) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = undefined;
    while (this.running) await this.running;
    let result: RemoteClearResult | undefined;
    const task = this.executeRemoteClear().then((value) => { result = value; });
    const running = task.finally(() => {
      if (this.running === running) this.running = undefined;
    });
    this.running = running;
    await running;
    return result as RemoteClearResult;
  }

  snapshot(): SyncSnapshot {
    const settings = this.settings();
    const localChangeAreas: Array<"public" | "private"> = [];
    if (this.hasPublicStagedChanges || this.pendingFiles.size || this.pendingAssets.size || this.recoveryCommitPending || this.fullAttachmentScanPending) localChangeAreas.push("public");
    if (this.privateSyncDirty && settings.privateSyncEnabled) localChangeAreas.push("private");
    return { state: this.state, lastError: this.lastError || undefined, lastSyncAt: this.lastSyncAt, currentAuthor: this.currentAuthor, pendingFiles: [...this.pendingFiles].sort(), pendingAssets: [...this.pendingAssets].sort(), localChangeAreas, progress: this.progress ? { ...this.progress } : undefined };
  }

  /** Direct plugin writes can bypass Vault events. Reconcile those folders before reading the index. */
  async getLocalChangeSnapshot(): Promise<LocalChangeSnapshot> {
    await this.awaitStaging();
    await this.reconcileSharedPluginChangesForLocalView();
    return this.runExclusive(() => this.inspectLocalChanges());
  }

  /** Both the view and the quiet-window check use this local-only, serialized read. */
  private async inspectLocalChanges(): Promise<LocalChangeSnapshot> {
    const generation = this.localCheckGeneration;
    await this.flushPrivateStatePersistence();
    const settings = this.settings();
    const baseline = settings.privateSyncState;
    const enabled = settings.privateSyncEnabled;
    const current = () => generation === this.localCheckGeneration && this.canReconcileLocalChanges()
      && enabled === this.settings().privateSyncEnabled && settings === this.settings();
    const vault = this.createVault();
    const repository = this.createRepository(vault, settings);
    const publicChanges = new Map<string, LocalChangeItem>();
    const addPublic = (path: string, status: LocalChangeStatus, attachment = false): void => {
      const normalized = normalizeVaultPath(path);
      if (!normalized) return;
      const existing = publicChanges.get(normalized);
      if (existing && existing.status !== "pending") return;
      publicChanges.set(normalized, {
        path: normalized,
        area: "public",
        category: attachment ? "attachments" : classifyPublicLocalChange(normalized, this.app.vault.configDir),
        status
      });
    };
    const initialized = await repository.exists();
    if (initialized) {
      for (const change of await repository.listPublicStagedChanges()) addPublic(change.path, change.status);
      // An event may have reached the worktree before it reached the index.
      const unstaged = [...this.pendingFiles].filter(path => !publicChanges.has(path));
      if (unstaged.length && await repository.hasManagedPathChanges(unstaged)) {
        for (const path of unstaged) {
          if (unstaged.length === 1 || await repository.hasManagedPathChanges([path])) addPublic(path, "pending");
        }
      }
    } else {
      // Until a repository exists there is no Git fact to show. The captured
      // event queue is the only useful initialization preview.
      for (const path of this.pendingFiles) addPublic(path, "pending");
    }
    const staged = publicChanges.size > 0;
    // Assets are deliberately outside Git. Never discard an upload just because HEAD == index.
    const assets = new Set(this.pendingAssets);
    if (assets.size || this.fullAttachmentScanPending) {
      const manifest = await readManifest(vault);
      if (this.fullAttachmentScanPending) {
        for (const path of Object.keys(manifest.files)) assets.add(path);
        for (const file of this.app.vault.getFiles()) if (isAssetPath(file.path)) assets.add(file.path);
      }
      for (const path of assets) {
        const entry = manifest.files[path];
        const stat = await vault.stat(path);
        if (stat?.type !== "file") {
          if (entry && !settings.lazyAttachments) addPublic(path, "deleted", true);
        } else if (!entry || entry.size !== stat.size || hashFromAssetPath(path) !== entry.sha256
          || await this.hashLocalAttachment(vault, path, stat.size) !== entry.sha256) {
          addPublic(path, entry ? "modified" : "added", true);
        }
      }
    }

    const privateChanges = new Map<string, LocalChangeItem>();
    const remaining: string[] = [];
    if (enabled) {
      const pendingPaths = new Set([
        ...(baseline.pendingPaths ?? []),
        ...this.privatePendingPaths
      ].map(normalizeVaultPath).filter(Boolean));
      // Only an explicit recovery request expands the journal. Stat baseline paths too,
      // so a deleted file cannot disappear from the comparison.
      if (this.privateFullScanPending && baseline.baselineEstablished) {
        for (const path of Object.keys(baseline.entries)) pendingPaths.add(path);
        const visit = async (folder: string): Promise<void> => {
          const listed = await vault.list(folder);
          for (const path of listed.files) pendingPaths.add(this.privateRelativePath(path));
          for (const child of listed.folders) await visit(child);
        };
        if (await vault.exists(PRIVATE_FOLDER)) await visit(PRIVATE_FOLDER);
      }
      for (const relativePath of pendingPaths) {
        const previous = baseline.entries[relativePath];
        const fullPath = `${PRIVATE_FOLDER}/${relativePath}`;
        const stat = await vault.stat(fullPath);
        const existed = previous && !previous.deletedAt && previous.sha256;
        if (stat?.type !== "file" ? !existed : existed && stat.size === previous.size
          && await this.hashLocalAttachment(vault, fullPath, stat.size) === previous.sha256) continue;
        remaining.push(relativePath);
        privateChanges.set(fullPath, {
          path: fullPath,
          area: "private",
          category: classifyPrivateLocalChange(relativePath),
          status: stat?.type !== "file" ? "deleted" : existed ? "modified" : "added"
        });
      }
      if (!baseline.baselineEstablished) {
        privateChanges.set(PRIVATE_FOLDER, {
          path: PRIVATE_FOLDER,
          area: "private",
          category: "other",
          status: "pending"
        });
      }
    }
    const sort = (left: LocalChangeItem, right: LocalChangeItem): number => left.path.localeCompare(right.path);
    const snapshot: LocalChangeSnapshot = {
      publicChanges: [...publicChanges.values()].sort(sort),
      privateChanges: [...privateChanges.values()].sort(sort),
      privateSyncEnabled: enabled
    };
    // A newer edit (even to the same path) owns its journal. Never clear it using
    // stale hashes or replace the state of a transfer, conflict or uninitialized vault.
    if (!current() || baseline !== this.settings().privateSyncState) return snapshot;
    const previous = this.snapshot();
    const restored = [...this.pendingFiles, ...this.pendingAssets].filter(path => !publicChanges.has(path));
    for (const path of restored) {
      this.pendingFiles.delete(path);
      this.pendingAssets.delete(path);
    }
    for (const path of assets) if (publicChanges.has(path)) this.pendingAssets.add(path);
    this.hasPublicStagedChanges = initialized && staged;
    this.fullAttachmentScanPending = false;
    this.recoveryCommitPending = false;
    this.privatePendingPaths = new Set(remaining);
    this.privateFullScanPending = enabled && !baseline.baselineEstablished;
    this.privateSyncDirty = privateChanges.size > 0;
    remaining.sort();
    if (remaining.length !== (baseline.pendingPaths?.length ?? 0) || remaining.some((p, i) => p !== baseline.pendingPaths?.[i])) {
      await this.persistPrivateSyncState({ ...baseline, pendingPaths: remaining });
    }
    if (current()) await this.discardPendingDeletionPaths(restored);
    if (!current()) return snapshot;
    const next = publicChanges.size || privateChanges.size ? "local-changes" : "synced";
    if (next !== this.state) this.setState(next);
    else if (restored.length || previous.localChangeAreas?.join() !== this.snapshot().localChangeAreas?.join()) {
      this.callbacks.onSnapshot(this.snapshot());
    }
    return snapshot;
  }

  private async reconcileSharedPluginChangesForLocalView(): Promise<void> {
    const changed = await this.runExclusive(async () => {
      const vault = this.createVault();
      this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
      const git = this.createRepository(vault);
      if (!(await git.exists())) return false;
      const staged = await git.stageSharedPluginWorktreeChanges();
      return staged.length > 0;
    });
    if (!changed) return;
    this.logger.debug("Local changes view staged direct shared-plugin changes");
    if (this.canReconcileLocalChanges()) this.setState("local-changes");
    // This only schedules the user's already-enabled automatic mode; the view
    // itself never performs a network operation or creates a commit.
    this.scheduleSync();
  }

  /** Revert one row from the local-changes view without creating a Git commit. */
  async discardLocalChange(change: LocalChangeItem): Promise<"restored" | "removed"> {
    if (change.path === PRIVATE_FOLDER) throw new Error("私人笔记尚未建立同步基线，无法按单文件撤销");
    let result: "restored" | "removed";
    if (change.area === "private") {
      result = await this.runExclusive(async () => {
        const settings = this.settings();
        if (!settings.privateSyncEnabled) throw new Error("未启用私人笔记多端同步");
        const relativePath = this.privateRelativePath(change.path);
        const result = await new PrivateNotesSynchronizer(settings, this.logger, undefined, this.privateTransactionPath())
          .restoreBaselinePath(this.createVault(), settings.privateSyncState, relativePath);
        this.privatePendingPaths.delete(relativePath);
        this.privateSyncDirty = this.privatePendingPaths.size > 0 || this.privateFullScanPending;
        await this.persistPrivateSyncState({ ...settings.privateSyncState, pendingPaths: [...this.privatePendingPaths].sort() });
        return result;
      });
    } else {
      result = await this.runExclusive(async () => {
        const vault = this.createVault();
        const git = this.createRepository(vault);
        if (!(await git.exists())) throw new Error("本地 Git 仓库尚未初始化");
        const discarded = await git.discardManagedPathChange(change.path);
        if (!discarded) throw new Error("此类附件变更请通过附件审计或删除确认恢复");
        this.pendingFiles.delete(normalizeVaultPath(change.path));
        this.pendingAssets.delete(normalizeVaultPath(change.path));
        await this.discardPendingDeletionPaths([change.path]);
        this.hasPublicStagedChanges = await git.hasStagedPublicChanges();
        return discarded;
      });
    }
    // The status bar is derived from Git/private baseline, not from the row
    // that was just rendered. Re-evaluate it before the view asks for a new
    // snapshot so both surfaces settle together.
    await this.refreshState();
    return result;
  }

  async runCycle(force: boolean, onConfirmationRequired?: () => void): Promise<void> {
    // A view refresh or local journal check is not itself a synchronization.
    while (this.running && this.activeSyncRunId === undefined) await this.running.catch(() => undefined);
    if (this.running) return this.running;
    if (!force && !this.settings().autoSync) return;
    if (!force && this.debounceTimer !== undefined) return;
    this.running = this.executeCycle(onConfirmationRequired).finally(() => { this.running = undefined; });
    return this.running;
  }

  async initializeEmptyRemote(): Promise<void> {
    return this.runExclusive(() => this.executeInitializeEmptyRemote());
  }

  private async executeInitializeEmptyRemote(): Promise<void> {
    this.beginSync("initialize", "检查远端仓库");
    try {
      const settings = this.settings();
      await assertRemoteAdminPermission(settings, "初始化远端知识库");
      const vault = this.createVault();
      this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
      const git = this.createRepository(vault, settings);
      const remote = await git.remoteInfo();
      if (Object.keys(remote.heads).length > 0) throw new Error("远端仓库已有提交，请使用“从远端知识库导入”或“立即同步”，不能重复初始化");
      this.startProgress("准备本地仓库", 1, "init");
      await git.init();
      this.advanceProgress();
      await git.ensureRemote();
      await git.ensureGitignore();
      await git.ensureAgentsGuide();
      await this.syncSharedPluginStateBeforeCommit(vault);
      await this.prepareAttachments(new Set(), new Set(), true);
      if (!(await vault.exists(MANIFEST_PATH))) await writeManifest(vault, createEmptyManifest());
      this.startProgress("提交知识库", 1, "commit");
      await git.commit("Initialize vault");
      this.advanceProgress();
      this.startProgress("推送到远端", 1, "push");
      await git.push();
      this.advanceProgress();
      if (settings.privateSyncEnabled && settings.privateSyncWithTeam) {
        await this.executePrivateNotesSync(vault);
      }
      if (this.finishRemoteAttachmentState()) this.setState("synced");
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.setState(this.isOffline(error) ? "offline" : "error");
      throw error;
    }
  }

  private async runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    // A queued Vault event waits for an active sync, but must not inherit that
    // sync's error and be reported as an unrelated staging failure.
    while (this.running) await this.running.catch(() => undefined);
    let result!: T;
    const task = operation().then((value) => { result = value; });
    const running = task.finally(() => {
      if (this.running === running) this.running = undefined;
    });
    this.running = running;
    await running;
    return result;
  }

  async inspectConnection(): Promise<ConnectionInfo> {
    const vault = this.createVault();
    this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
    const git = this.createRepository(vault);
    const files = await listRemoteOverwriteFiles(vault, this.app.vault.configDir);
    const info = await git.remoteInfo();
    return {
      localRepository: await git.exists(),
      localHasManagedFiles: files.length > 0 || await vault.exists(".git"),
      localRemoteUrl: await git.remoteUrl(),
      remoteHasCommits: Object.keys(info.heads).length > 0
    };
  }

  async cloneRemote(force = false): Promise<boolean> {
    if (this.debounceTimer !== undefined) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = undefined;
    return this.runExclusive(() => this.executeCloneRemote(force)).finally(() => this.armAutomaticSyncTimer());
  }

  private async executeCloneRemote(force: boolean): Promise<boolean> {
    this.beginSync("import", force ? "等待重新同步" : "等待远端导入");
    try {
      this.pendingFiles.clear();
      this.pendingAssets.clear();
      this.fullAttachmentScanPending = false;
      if (force) await this.clearForRemoteClone();
      const vault = this.createVault();
      const previousSharedPluginIds = [...this.sharedPluginIds];
      this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
      const git = this.createRepository(vault);
      this.startProgress("拉取远端 Git", 1, "clone");
      await git.clone((event) => this.updateProgress("拉取远端 Git", event.loaded, event.total, event.phase));
      this.updateProgress("拉取远端 Git", 1, 1, "Git 工作区已写入");
      this.startProgress("应用远端配置", 2, "config");
      this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
      this.advanceProgress("公共插件白名单");
      const enabledStateChanged = await this.applySharedPluginState(vault);
      this.advanceProgress("公共插件启用状态");
      const sharedPluginChanged = this.sharedPluginIds.length > 0
        || this.recordSharedPluginChange(previousSharedPluginIds, this.sharedPluginIds, enabledStateChanged);
      if (sharedPluginChanged) this.restartRequiredAfterSync = true;
      this.startProgress("检查远端附件", 1, "manifest");
      const remoteManifest = await readManifest(vault);
      this.advanceProgress(MANIFEST_PATH);
      if (!this.settings().lazyAttachments) {
        await this.materializeRemoteAttachments(createEmptyManifest(), remoteManifest, {
          deferRetryableFailures: true
        });
      }
      this.startProgress("整理本地目录", 1, "finalize");
      await pruneEmptyManagedFolders(vault, this.app.vault.configDir);
      this.advanceProgress();
      if (this.settings().privateSyncEnabled && this.settings().privateSyncWithTeam) {
        this.recordPrivatePullResult(await this.executePrivateNotesPull(vault, force));
      }
      this.lastSyncAt = Date.now();
      this.pendingFiles.clear();
      this.pendingAssets.clear();
      if (this.finishRemoteAttachmentState()) this.setState(this.privateSyncDirty ? "local-changes" : "synced");
      if (sharedPluginChanged) this.notifyRestartRequired();
      return sharedPluginChanged;
    } catch (error) {
      this.progress = undefined;
      this.lastError = error instanceof Error ? error.message : String(error);
      this.setState(this.isOffline(error) ? "offline" : "error");
      throw error;
    }
  }

  getVaultBasePath(): string | undefined {
    const adapter = this.app.vault.adapter;
    return adapter instanceof FileSystemAdapter ? adapter.getBasePath() : undefined;
  }

  private async clearForRemoteClone(): Promise<void> {
    const adapter = this.createVault();
    const plan = await planFastRemoteReset(adapter, this.app.vault.configDir);
    const cleanupItems = plan.files.length + plan.directories.length + (plan.hasGitDirectory ? 1 : 0);
    this.startProgress("清理本地知识库", Math.max(cleanupItems, 1), "cleanup");
    for (const path of plan.files) {
      await adapter.remove(path);
      this.advanceProgress(path);
    }
    for (const path of plan.directories) {
      await adapter.rmdir(path, true);
      this.advanceProgress(path);
    }
    if (plan.hasGitDirectory) {
      await adapter.rmdir(".git", true);
      this.advanceProgress(".git");
    } else if (!cleanupItems) {
      this.advanceProgress("无需清理本地文件");
    }
  }

  private async executeRemoteClear(): Promise<RemoteClearResult> {
    this.beginSync("clear", "检查远端清空范围");
    try {
      const vault = this.createVault();
      this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
      const git = this.createRepository(vault);
      const attachmentStore = createAttachmentStore(this.settings(), this.logger);
      if (!attachmentStore.enabled()) throw new Error("公共附件对象存储配置不完整，未执行任何删除");

      await assertRemoteAdminPermission(this.settings(), "清空远端测试数据");

      this.startProgress("检查远端清空范围", 2, "scan");
      const remote = await git.remoteInfo();
      this.advanceProgress("Git main");
      this.advanceProgress(attachmentStore.managedObjectLocation());
      const remoteMainOid = remote.heads[DEFAULT_BRANCH];
      const remoteBranchExists = Boolean(remoteMainOid);

      // Delete Git branch FIRST so server-side pre-receive admin gates abort before any S3 objects are removed.
      if (remoteMainOid) {
        this.startProgress("清空远端 Git", 1, "branch");
        await git.deleteRemoteBranch(remoteMainOid);
        this.advanceProgress(DEFAULT_BRANCH);
      }
      this.startProgress("删除远端附件", 1, "objects");
      const deletedObjects = await attachmentStore.clearManagedObjects((key) => this.advanceProgress(key));

      await writeManifest(vault, createEmptyManifest());
      if (await vault.exists(".git")) {
        this.startProgress("重置本地 Git", 1, "reset");
        await vault.rmdir(".git", true);
        this.advanceProgress(".git");
      }
      this.pendingFiles.clear();
      this.pendingAssets.clear();
      this.fullAttachmentScanPending = false;
      this.lastError = "";
      this.lastSyncAt = undefined;
      this.currentAuthor = undefined;
      this.setState("uninitialized");
      return { deletedS3Objects: deletedObjects, deletedGitBranch: remoteBranchExists };
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.progress = undefined;
      this.setState(this.isOffline(error) ? "offline" : "error");
      this.logger.error("Remote clear failed", { error: this.lastError });
      throw error;
    }
  }

  /** Persisted before each non-idempotent pull-first transaction step. */
  private async persistPublicSyncTransaction(transaction: PublicSyncTransaction | undefined): Promise<void> {
    this.settings().publicSyncTransaction = transaction;
    await this.callbacks.onPublicSyncTransaction?.(transaction);
  }

  private createPublicSyncTransaction(baseOid: string): PublicSyncTransaction {
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    return {
      version: 1,
      id: Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(""),
      baseOid,
      phase: "preparing",
      startedAt: new Date().toISOString()
    };
  }

  /**
   * Vault events are asynchronous even for our own Git tree materialization.
   * Mark only the exact affected public paths so they cannot be re-staged as
   * user edits while the transaction temporarily moves them through HEAD.
   */
  private async withInternalManagedWrites<T>(paths: readonly string[], operation: () => Promise<T>): Promise<T> {
    const marked = [...new Set(paths.map(normalizeVaultPath).filter(Boolean))];
    for (const path of marked) this.internalManagedWrites.add(path);
    try {
      return await operation();
    } finally {
      // Obsidian normally dispatches adapter events before the write promise
      // resolves. Remove any unmatched markers immediately so a subsequent
      // real user edit is never swallowed.
      for (const path of marked) this.internalManagedWrites.delete(path);
    }
  }

  /** Fetch, integrate remote HEAD, then replay the local index by three-way merge. */
  private async pullRemoteBeforeLocalConfirmation(git: GitRepository, vault: BinaryVault, syncRunId: number): Promise<RemoteReconciliationResult> {
    const manifestBeforeRemote = await readManifest(vault);
    this.startProgress("拉取远端更改", 1, "pull");
    await git.fetch();
    this.advanceProgress();
    const assessmentStartedAt = Date.now();
    const assessment = await git.assessPullFirstStash();
    this.logger.debug("Fetched remote change assessment completed", {
      syncRunId,
      durationMs: Date.now() - assessmentStartedAt,
      remoteChanged: assessment.remoteChanged,
      canCheckpointLocalIndex: assessment.canStash,
      ...(assessment.reason ? { reason: assessment.reason } : {})
    });
    if (!assessment.remoteChanged) return { conflicts: [], deferred: false };
    if (!assessment.canStash) {
      if (assessment.reason && assessment.reason !== "没有本地公共修改") {
        this.logger.debug("Pull-first transaction deferred to regular Git flow", { syncRunId, reason: assessment.reason });
      }
      // A clean local index can still merge now; only overlapping local work
      // stays on the established commit-first path below.
      if (!await git.hasStagedPublicChanges()) return this.mergeFetchedRemote(git, vault, manifestBeforeRemote);
      return { conflicts: [], deferred: false };
    }
    const baseOid = await git.headOid();
    if (!baseOid) return { conflicts: [], deferred: false };
    let transaction = this.createPublicSyncTransaction(baseOid);
    await this.persistPublicSyncTransaction(transaction);
    try {
      const localPaths = (await git.listPublicStagedChanges()).map((change) => change.path);
      const stashOid = await this.withInternalManagedWrites(localPaths, () => git.createTeamCoreStash(transaction.id));
      transaction = { ...transaction, phase: "stashed", stashOid };
      await this.persistPublicSyncTransaction(transaction);
      this.hasPublicStagedChanges = false;
      const reconciliation = await this.mergeFetchedRemote(git, vault, manifestBeforeRemote, true);
      if (reconciliation.conflicts.length || reconciliation.deferred) return reconciliation;
      const remoteOid = await git.headOid();
      if (!remoteOid) throw new Error("拉取远端后无法读取本地 HEAD");
      transaction = { ...transaction, phase: "remote-merged", remoteOid };
      await this.persistPublicSyncTransaction(transaction);
      const replay = await git.planTeamCoreStashReplay(transaction.id, stashOid);
      if (replay.conflicts.length) {
        transaction = { ...transaction, phase: "conflict", remoteOid: replay.remoteOid };
        await this.persistPublicSyncTransaction(transaction);
        return { conflicts: replay.conflicts, deferred: false };
      }
      if (!replay.mergedOid) throw new Error("三方恢复没有生成结果快照");
      transaction = { ...transaction, phase: "restoring", remoteOid: replay.remoteOid, mergedOid: replay.mergedOid };
      await this.persistPublicSyncTransaction(transaction);
      await this.withInternalManagedWrites(localPaths, () => git.applyTeamCoreMergedSnapshot(replay.mergedOid as string));
      const sharedPluginIdsBeforeReplay = [...this.sharedPluginIds];
      this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
      const enabledStateChanged = await this.applySharedPluginState(vault);
      this.recordSharedPluginChange(sharedPluginIdsBeforeReplay, this.sharedPluginIds, enabledStateChanged);
      transaction = { ...transaction, phase: "restored" };
      await this.persistPublicSyncTransaction(transaction);
      await git.dropTeamCoreStash(transaction.id, stashOid);
      await this.persistPublicSyncTransaction(undefined);
      this.hasPublicStagedChanges = await git.hasStagedPublicChanges();
      this.logger.debug("Pull-first transaction restored local index", { syncRunId, transactionId: transaction.id, stashOid });
      return { conflicts: [], deferred: false };
    } catch (error) {
      // Do not clear the persisted checkpoint. Startup recovery can still
      // inspect the Team Core-owned stash and restore the original local work.
      this.logger.error("Pull-first transaction interrupted", { syncRunId, transactionId: transaction.id, phase: transaction.phase, error: String(error) });
      throw error;
    }
  }

  /** Resume an interrupted pull-first transaction before normal state detection. */
  async recoverPublicSyncTransaction(): Promise<void> {
    await this.runExclusive(async () => {
      const transaction = this.settings().publicSyncTransaction;
      if (!transaction) return;
      const vault = this.createVault();
      const git = this.createRepository(vault);
      if (!(await git.exists())) {
        this.logger.warn("Pending pull-first transaction retained because the local Git repository is unavailable", { transactionId: transaction.id, phase: transaction.phase });
        return;
      }
      const stashOid = await git.findTeamCoreStash(transaction.id, transaction.stashOid);
      if (!stashOid) {
        if (transaction.phase === "preparing") {
          await this.persistPublicSyncTransaction(undefined);
          return;
        }
        if (transaction.phase === "restored") {
          await this.persistPublicSyncTransaction(undefined);
          return;
        }
        throw new Error("检测到未完成同步事务，但对应的 Team Core 暂存不存在；已停止同步以保护本地修改");
      }
      if (transaction.phase === "conflict") {
        const conflicts = await git.conflictedFiles();
        if (!conflicts.length) throw new Error("同步事务记录为冲突状态，但冲突恢复记录不存在");
        this.logger.warn("Interrupted pull-first transaction is waiting for conflict resolution", { transactionId: transaction.id, files: conflicts });
        return;
      }

      let mergedOid = transaction.mergedOid;
      const currentHead = await git.headOid();
      if (!currentHead) throw new Error("无法读取未完成同步事务的当前 HEAD");
      if (transaction.phase === "preparing" || transaction.phase === "stashed") {
        if (currentHead === transaction.baseOid) {
          // The remote merge never advanced HEAD. Restore the exact checkpoint
          // and let the next normal cycle fetch again.
          const restorePaths = await git.teamCoreStashPaths(stashOid);
          await this.persistPublicSyncTransaction({ ...transaction, stashOid, phase: "restoring" });
          await this.withInternalManagedWrites(restorePaths, () => git.applyTeamCoreStash(transaction.id, stashOid));
          await this.persistPublicSyncTransaction({ ...transaction, stashOid, phase: "restored" });
          await git.dropTeamCoreStash(transaction.id, stashOid);
          await this.persistPublicSyncTransaction(undefined);
          this.hasPublicStagedChanges = await git.hasStagedPublicChanges();
          this.callbacks.onNotice("已恢复上次在拉取前暂存的本地修改；请再次同步以继续拉取远端。");
          return;
        }
        // HEAD advanced before the phase write completed. Re-run the
        // idempotent post-merge materialization and continue the replay.
        await this.reconcileMergedRemote(git, vault, createEmptyManifest());
      }
      if (!mergedOid) {
        const replay = await git.planTeamCoreStashReplay(transaction.id, stashOid);
        if (replay.conflicts.length) {
          await this.persistPublicSyncTransaction({ ...transaction, stashOid, remoteOid: replay.remoteOid, phase: "conflict" });
          this.logger.warn("Recovered pull-first transaction now requires conflict resolution", { transactionId: transaction.id, files: replay.conflicts });
          return;
        }
        if (!replay.mergedOid) throw new Error("恢复同步事务时没有生成三方结果快照");
        mergedOid = replay.mergedOid;
        await this.persistPublicSyncTransaction({ ...transaction, stashOid, remoteOid: replay.remoteOid, mergedOid, phase: "restoring" });
      }
      const restorePaths = await git.teamCoreStashPaths(stashOid);
      await this.withInternalManagedWrites(restorePaths, () => git.applyTeamCoreMergedSnapshot(mergedOid));
      if (!await git.isTeamCoreMergedSnapshotApplied(mergedOid)) {
        throw new Error("未完成同步事务只恢复了部分三方合并结果；已保留快照，拒绝自动重复覆盖");
      }
      const sharedPluginIdsBeforeReplay = [...this.sharedPluginIds];
      this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
      const enabledStateChanged = await this.applySharedPluginState(vault);
      this.recordSharedPluginChange(sharedPluginIdsBeforeReplay, this.sharedPluginIds, enabledStateChanged);
      await this.persistPublicSyncTransaction({ ...transaction, stashOid, mergedOid, phase: "restored" });
      await git.dropTeamCoreStash(transaction.id, stashOid);
      await this.persistPublicSyncTransaction(undefined);
      this.hasPublicStagedChanges = await git.hasStagedPublicChanges();
      this.logger.warn("Recovered interrupted pull-first transaction", { transactionId: transaction.id, phase: transaction.phase });
      this.callbacks.onNotice("已继续完成上次中断的远端合并，并恢复本地待同步修改。");
    });
  }

  private async executeCycle(onConfirmationRequired?: () => void): Promise<void> {
    const syncRunId = ++this.syncRunSequence;
    const previousSyncRunId = this.activeSyncRunId;
    this.activeSyncRunId = syncRunId;
    this.logger.debug("Synchronization cycle started", {
      syncRunId,
      previousSyncRunId,
      state: this.state,
      pendingFiles: this.pendingFiles.size,
      pendingAssets: this.pendingAssets.size,
      privateSyncDirty: this.privateSyncDirty,
      privatePendingPaths: this.privatePendingPaths.size
    });
    this.beginSync("cycle", "检查本地更改");
    // Consume only the captured generation. Events arriving after this point,
    // including another edit to the same path, remain queued for the next run.
    const pendingNotes = takePendingPaths(this.pendingFiles);
    const pendingAssets = takePendingPaths(this.pendingAssets);
    const forceFullAttachmentScan = this.fullAttachmentScanPending;
    if (forceFullAttachmentScan) this.fullAttachmentScanPending = false;
    const recoveryCommitPending = this.recoveryCommitPending;
    this.recoveryCommitPending = false;
    try {
      const settings = this.settings();
      const vault = this.createVault();
      this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
      const git = this.createRepository(vault, settings);
      if (!(await git.exists())) {
        this.logger.debug("Synchronization cycle stopped: Git is uninitialized", { syncRunId });
        this.recoveryCommitPending ||= recoveryCommitPending;
        if (!onConfirmationRequired && settings.privateSyncEnabled && settings.privateSyncWithTeam) {
          await this.executePrivateNotesSync(vault);
        } else this.progress = undefined;
        this.setState("uninitialized");
        return;
      }
      const existingConflicts = await git.conflictedFiles();
      if (existingConflicts.length) {
        this.enterConflict(existingConflicts, false);
        return;
      }
      await git.ensureRemote();
      const gitignoreChanged = await git.ensureGitignore();
      if (gitignoreChanged) await git.stageManagedEventPath(".gitignore");
      await git.ensureAgentsGuide();
      // A shared community plugin can update its own config directly and
      // bypass Obsidian's Vault events. Reconcile only its whitelisted folder
      // at the normal sync boundary; this is intentionally not a vault scan.
      const directSharedPluginChanges = await git.stageSharedPluginWorktreeChanges();
      if (directSharedPluginChanges.length) {
        this.logger.debug("Staged direct shared-plugin configuration changes", {
          syncRunId,
          paths: directSharedPluginChanges
        });
      }
      this.hasPublicStagedChanges = await git.hasStagedPublicChanges();
      this.advanceProgress();
      const earlyRemote = await this.pullRemoteBeforeLocalConfirmation(git, vault, syncRunId);
      if (earlyRemote.conflicts.length) {
        this.enterConflict(earlyRemote.conflicts);
        return;
      }
      // Only derive shared enablement after the fetched team state has been
      // applied locally. Doing this before fetch turns a stale device's local
      // plugin list into a false outgoing team configuration change.
      const sharedPluginStateChanged = await this.syncSharedPluginStateBeforeCommit(vault);
      if (sharedPluginStateChanged) await git.stageManagedEventPath(SHARED_PLUGIN_STATE_PATH);
      await git.ensureAgentsGuide();
      this.hasPublicStagedChanges = await git.hasStagedPublicChanges();
      if (this.pendingDraftPublications.size || this.pendingNotePrivatizations.size) {
        for (const path of pendingNotes) this.pendingFiles.add(path);
        for (const path of pendingAssets) this.pendingAssets.add(path);
        if (forceFullAttachmentScan) this.fullAttachmentScanPending = true;
        this.logger.debug("Synchronization deferred: pending note transition", { syncRunId, pendingDraftPublications: this.pendingDraftPublications.size, pendingNotePrivatizations: this.pendingNotePrivatizations.size });
        this.deferForLocalChanges();
        return;
      }
      const pendingMoves = await this.reconcilePendingPublicMoves(git, syncRunId);
      const movedSourcePaths = new Set(pendingMoves.map((move) => normalizeVaultPath(move.from)));
      const manifestForDeletionCheck = await readManifest(vault);
      const stagedPublicChanges = await git.listPublicStagedChanges();
      const deletedManagedPaths = stagedPublicChanges
        .filter((change) => change.status === "deleted")
        .map((change) => change.path);
      const deletedAssetPaths = this.settings().lazyAttachments
        ? []
        : [...new Set([
          ...(this.settings().pendingDeletionPaths ?? []),
          ...[...pendingAssets].filter((path) => !this.app.vault.getAbstractFileByPath(path))
        ].map(normalizeVaultPath).filter(Boolean))].filter((path) => (
          isAssetPath(path)
          && !this.app.vault.getAbstractFileByPath(path)
          && Boolean(manifestForDeletionCheck.files[path])
        ));
      let deletionCandidates = [...new Set([...deletedManagedPaths, ...deletedAssetPaths])]
        .filter((path) => !movedSourcePaths.has(path))
        .sort();
      const publicConfigurationChanges = stagedPublicChanges
        .filter((change) => isPublicPluginConfigurationPath(change.path, this.app.vault.configDir))
        .filter((change) => change.status !== "deleted" || !movedSourcePaths.has(change.path));
      const configurationDeletionPaths = deletionCandidates
        .filter((path) => isPublicPluginConfigurationPath(path, this.app.vault.configDir));
      const configurationUpdateChanges = publicConfigurationChanges.filter((change) => change.status !== "deleted");
      const recordedDeletionPaths = this.settings().pendingDeletionPaths ?? [];
      const staleDeletionPaths = recordedDeletionPaths.filter((path) => !deletionCandidates.includes(normalizeVaultPath(path)));
      if (staleDeletionPaths.length) {
        await this.discardPendingDeletionPaths(staleDeletionPaths);
        this.logger.debug("Discarded stale public deletion events", {
          syncRunId,
          recorded: recordedDeletionPaths.length,
          actual: deletionCandidates.length
        });
      }
      // Small, ordinary deletions remain low-friction. A move is always shown
      // separately because Git represents it as a delete plus an add.
      const requiresDeletionConfirmation = deletionCandidates.length > 3;
      const requiresConfigurationDeletionConfirmation = configurationDeletionPaths.length > 0;
      if (requiresDeletionConfirmation || requiresConfigurationDeletionConfirmation || pendingMoves.length) {
        const confirmedDeletionPaths = requiresDeletionConfirmation
          ? deletionCandidates
          : configurationDeletionPaths;
        const deletionGroups = groupRemoteDeletionPaths(
          confirmedDeletionPaths,
          this.app.vault.configDir,
          this.settings().pendingDeletionFolders ?? []
        );
        deletionGroups.moves = pendingMoves;
        this.logger.warn("Synchronization requires change confirmation", { syncRunId, ...deletionGroups, deletionCandidateCount: deletionCandidates.length });
        onConfirmationRequired?.();
        const decision = !onConfirmationRequired && this.callbacks.confirmRemoteDeletions
          ? await this.callbacks.confirmRemoteDeletions(deletionGroups)
          : { confirmed: false, restorePaths: [] };
        if (!decision.confirmed) {
          for (const path of pendingNotes) this.pendingFiles.add(path);
          for (const path of pendingAssets) this.pendingAssets.add(path);
          this.cancelPendingSynchronization("remote deletion confirmation was declined");
          return;
        }
        if (decision.restorePaths.length) {
          const restored = await this.restoreDeletedPublicPaths(git, vault, decision.restorePaths);
          const restoredPaths = new Set(restored.restoredPaths);
          for (const path of restoredPaths) {
            pendingNotes.delete(path);
            pendingAssets.delete(path);
          }
          deletionCandidates = deletionCandidates.filter((path) => !restoredPaths.has(path));
          await this.discardPendingDeletionPaths(decision.restorePaths);
          const unavailable = restored.unavailablePaths.length;
          this.callbacks.onNotice(unavailable
            ? `已撤回 ${restored.restoredPaths.length} 项删除；另有 ${unavailable} 项没有可恢复的 Git 版本，请从 Obsidian 回收站恢复。`
            : `已撤回 ${restored.restoredPaths.length} 项删除，其余已确认的更改将继续同步。`);
          this.logger.debug("Selected public deletions restored", {
            syncRunId,
            requested: decision.restorePaths.length,
            restored: restored.restoredPaths,
            unavailable: restored.unavailablePaths
          });
        }
      }
      if (configurationUpdateChanges.length) {
        this.logger.warn("Synchronization requires public plugin configuration confirmation", {
          syncRunId,
          changes: configurationUpdateChanges
        });
        onConfirmationRequired?.();
        const confirmed = !onConfirmationRequired && this.callbacks.confirmPublicConfigurationChanges
          ? await this.callbacks.confirmPublicConfigurationChanges(configurationUpdateChanges)
          : false;
        if (!confirmed) {
          for (const path of pendingNotes) this.pendingFiles.add(path);
          for (const path of pendingAssets) this.pendingAssets.add(path);
          this.cancelPendingSynchronization("public configuration confirmation was declined");
          return;
        }
      }
      const changed = await this.prepareAttachments(pendingNotes, pendingAssets, forceFullAttachmentScan);
      if (changed) await git.stageManagedEventPath(MANIFEST_PATH);
      this.logger.debug("Synchronization inputs prepared", { syncRunId, capturedPendingNotes: pendingNotes.size, capturedPendingAssets: pendingAssets.size, attachmentsChanged: changed, forceFullAttachmentScan, recoveryCommitPending });
      const handledPaths = new Set([...deletionCandidates, ...pendingMoves.map((move) => normalizeVaultPath(move.from))]);
      await this.discardPendingDeletionPaths([...handledPaths]);
      if (pendingMoves.length) {
        this.settings().pendingPublicMoves = [];
        await this.callbacks.onPendingPublicMoves?.([]);
      }
      const stagedForCommit = await git.listPublicStagedChanges();
      if (stagedForCommit.length) {
        const guardViolations = await validatePublicChangesBeforeCommit(
          vault,
          stagedForCommit.filter((item) => item.status !== "deleted").map((item) => item.path),
          this.settings(),
          this.app.vault.configDir
        );
        if (guardViolations.length) {
          throw new Error(formatSyncGuardError(guardViolations));
        }
        this.startProgress("提交本地更改", 1, "commit");
        await git.commitStaged((changes) => `Update vault: ${changes.length} files`);
        this.hasPublicStagedChanges = false;
        this.advanceProgress();
      }
      const manifestBeforeRemote = await readManifest(vault);
      this.startProgress("拉取远端更改", 1, "fetch");
      await git.fetch();
      this.advanceProgress();
      const initialReconciliation = await this.mergeFetchedRemote(git, vault, manifestBeforeRemote);
      if (initialReconciliation.deferred) {
        this.logger.debug("Synchronization deferred: local work appeared before merge", { syncRunId, pendingFiles: this.pendingFiles.size, pendingAssets: this.pendingAssets.size, fullAttachmentScanPending: this.fullAttachmentScanPending, recoveryCommitPending: this.recoveryCommitPending });
        this.deferForLocalChanges();
        return;
      }
      if (initialReconciliation.conflicts.length) {
        this.enterConflict(initialReconciliation.conflicts);
        return;
      }
      const pushResult = await pushWithNonFastForwardRetry(
        async () => {
          this.startProgress("推送到远端", 1, "push");
          await git.push();
          this.advanceProgress();
        },
        async (attempt, maximum) => {
          const manifestBeforeRetry = await readManifest(vault);
          this.startProgress(`远端已更新，重新拉取 ${attempt}/${maximum}`, 1, "fetch");
          await git.fetch();
          this.advanceProgress();
          return this.mergeFetchedRemote(git, vault, manifestBeforeRetry);
        }
      );
      if (pushResult.deferred) {
        this.logger.debug("Synchronization deferred during push reconciliation", { syncRunId });
        this.deferForLocalChanges();
        return;
      }
      if (pushResult.conflicts.length) {
        this.enterConflict(pushResult.conflicts);
        return;
      }
      await this.collectExpiredAttachmentRetention(vault);
      this.startProgress("更新本地同步状态", 1, "finalize");
      const active = this.app.workspace.getActiveFile();
      this.currentAuthor = undefined;
      if (active) {
        try {
          this.currentAuthor = (await git.log(active.path, 1))[0]?.author;
        } catch (error: unknown) {
          this.logger.warn("Could not refresh active note author after sync", { path: active.path, error });
        }
      }
      this.advanceProgress("作者信息");
      if (!onConfirmationRequired && settings.privateSyncEnabled && settings.privateSyncWithTeam) {
        await this.executePrivateNotesSync(vault);
      }
      this.lastSyncAt = Date.now();
      const queuedChanges = this.hasPublicStagedChanges
        || this.pendingFiles.size > 0
        || this.pendingAssets.size > 0
        || this.fullAttachmentScanPending
        || (this.privateSyncDirty && settings.privateSyncEnabled);
      this.logger.debug("Synchronization cycle completed", { syncRunId, queuedChanges, pendingFiles: this.pendingFiles.size, pendingAssets: this.pendingAssets.size, fullAttachmentScanPending: this.fullAttachmentScanPending, privateSyncDirty: this.privateSyncDirty, finalState: queuedChanges ? "local-changes" : "synced" });
      if (this.finishRemoteAttachmentState()) {
        this.setState(queuedChanges ? "local-changes" : "synced");
        if (!queuedChanges) this.notifyRestartRequired();
      }
    } catch (error) {
      for (const path of pendingNotes) this.pendingFiles.add(path);
      for (const path of pendingAssets) this.pendingAssets.add(path);
      if (forceFullAttachmentScan) this.fullAttachmentScanPending = true;
      this.recoveryCommitPending ||= recoveryCommitPending;
      this.progress = undefined;
      this.lastError = error instanceof Error ? error.message : String(error);
      if (this.isOffline(error)) this.setState("offline");
      else {
        this.setState("error");
        this.callbacks.onNotice(`Oldeng Team Core 同步失败：${this.lastError}`);
      }
      this.logger.error("Synchronization failed", { error: this.lastError });
    } finally {
      if (this.activeSyncRunId === syncRunId) this.activeSyncRunId = previousSyncRunId;
      if (this.debounceTimer === undefined) this.armAutomaticSyncTimer();
    }
  }

  private async mergeFetchedRemote(git: GitRepository, vault: BinaryVault, manifestBeforeRemote: AssetManifest, allowStashedLocalSignals = false): Promise<RemoteReconciliationResult> {
    // A note may be edited while fetch is in flight. Defer the merge so the
    // next cycle commits that event-derived edit before checkout can
    // materialize remote data. Full worktree recovery is an explicit startup
    // boundary, not part of every incremental merge.
    if (!allowStashedLocalSignals && (this.hasPublicStagedChanges || this.pendingFiles.size || this.pendingAssets.size || this.fullAttachmentScanPending || this.recoveryCommitPending)) {
      return { conflicts: [], deferred: true };
    }
    this.startProgress("合并远端更改", 1, "merge");
    const previousSharedPluginIds = [...this.sharedPluginIds];
    const changedPathsStartedAt = Date.now();
    const remoteWritePaths = await git.remoteChangedPaths();
    this.logger.debug("Remote changed paths calculated", {
      durationMs: Date.now() - changedPathsStartedAt,
      count: remoteWritePaths.length
    });
    const mergeStartedAt = Date.now();
    const merge = await this.withInternalManagedWrites(remoteWritePaths, () => git.mergeRemote());
    this.logger.debug("Git remote merge completed", {
      durationMs: Date.now() - mergeStartedAt,
      merged: merge.merged,
      conflicts: merge.conflicts.length,
      materializedPathCount: remoteWritePaths.length
    });
    this.advanceProgress();
    if (merge.conflicts.length) return { conflicts: merge.conflicts, deferred: false };
    await this.reconcileMergedRemote(git, vault, manifestBeforeRemote, previousSharedPluginIds);
    return { conflicts: [], deferred: false };
  }

  /** Complete the local side effects of a successful Git remote merge. */
  private async reconcileMergedRemote(git: GitRepository, vault: BinaryVault, manifestBeforeRemote: AssetManifest, previousSharedPluginIds = [...this.sharedPluginIds]): Promise<void> {
    const reconciliationStartedAt = Date.now();
    const sharedPluginStartedAt = Date.now();
    this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
    const enabledStateChanged = await this.applySharedPluginState(vault);
    this.recordSharedPluginChange(previousSharedPluginIds, this.sharedPluginIds, enabledStateChanged);
    const manifestStartedAt = Date.now();
    let manifestAfterRemote = await readManifest(vault);
    // New clients normally write the tombstone in the same deletion commit.
    // This fallback also protects attachments deleted by an older client or by
    // a direct Git change once a current client receives that commit.
    const retainedManifest = this.recordRetiredAttachments(manifestBeforeRemote, manifestAfterRemote, true);
    if (JSON.stringify(retainedManifest) !== JSON.stringify(manifestAfterRemote)) {
      await writeManifest(vault, retainedManifest);
      await git.stageManagedEventPath(MANIFEST_PATH);
      this.hasPublicStagedChanges = true;
      manifestAfterRemote = retainedManifest;
    }
    const attachmentsStartedAt = Date.now();
    if (this.settings().lazyAttachments) {
      const active = this.app.workspace.getActiveFile();
      if (active?.extension === "md") await this.ensureActiveNoteAttachments(active);
    } else {
      await this.materializeRemoteAttachments(manifestBeforeRemote, manifestAfterRemote);
    }
    const pruneStartedAt = Date.now();
    await pruneEmptyManagedFolders(vault, this.app.vault.configDir);
    this.logger.debug("Remote merge reconciliation completed", {
      durationMs: Date.now() - reconciliationStartedAt,
      sharedPluginStateMs: manifestStartedAt - sharedPluginStartedAt,
      manifestAndRetentionMs: attachmentsStartedAt - manifestStartedAt,
      attachmentMaterializationMs: pruneStartedAt - attachmentsStartedAt,
      pruneEmptyFoldersMs: Date.now() - pruneStartedAt,
      remoteManifestFiles: Object.keys(manifestAfterRemote.files).length
    });
  }

  private async executePrivateNotesSync(vault: BinaryVault): Promise<void> {
    const settings = this.settings();
    if (!settings.privateSyncEnabled) return;
    this.startProgress("同步私人笔记", 1, "private");
    await this.flushPrivateStatePersistence();
    const pendingForRun = takePendingPaths(this.privatePendingPaths);
    const fullScanForRun = this.privateFullScanPending;
    this.privateFullScanPending = false;
    const runState = { ...settings.privateSyncState, pendingPaths: [...pendingForRun].sort() };
    let result: PrivateSyncResult;
    try {
      result = await new PrivateNotesSynchronizer(settings, this.logger, undefined, this.privateTransactionPath()).sync(vault, runState, (current, total, path) => {
        this.updateProgress("同步私人笔记", current, total, path);
      }, fullScanForRun);
    } catch (error) {
      for (const path of pendingForRun) this.privatePendingPaths.add(path);
      this.privateFullScanPending ||= fullScanForRun;
      this.privateSyncDirty = this.privatePendingPaths.size > 0 || this.privateFullScanPending;
      await this.persistPrivateSyncState({ ...settings.privateSyncState, pendingPaths: [...this.privatePendingPaths].sort() });
      throw error;
    }
    this.privateSyncDirty = this.privatePendingPaths.size > 0 || this.privateFullScanPending;
    await this.persistPrivateSyncState({ ...result.state, pendingPaths: [...this.privatePendingPaths].sort() });
    this.logger.debug("Private note synchronization completed", {
      uploaded: result.uploaded,
      downloaded: result.downloaded,
      deletedRemote: result.deletedRemote,
      deletedLocal: result.deletedLocal,
      conflictsResolved: result.conflictsResolved
    });
  }

  private async executePrivateNotesPull(vault: BinaryVault, overwriteLocal = false): Promise<PrivateSyncResult> {
    const settings = this.settings();
    if (!settings.privateSyncEnabled) throw new Error("请先在设置中启用“私人笔记多端同步”");
    this.startProgress("从远端导入私人笔记", 1, "private");
    await this.flushPrivateStatePersistence();
    const pendingBeforePull = takePendingPaths(this.privatePendingPaths);
    let result: PrivateSyncResult;
    try {
      result = await new PrivateNotesSynchronizer(settings, this.logger, undefined, this.privateTransactionPath()).pull(
        vault,
        settings.privateSyncState,
        (current, total, path) => this.updateProgress("从远端导入私人笔记", current, total, path),
        overwriteLocal
      );
    } catch (error) {
      for (const path of pendingBeforePull) this.privatePendingPaths.add(path);
      await this.persistPrivateSyncState({ ...settings.privateSyncState, pendingPaths: [...this.privatePendingPaths].sort() });
      throw error;
    }
    this.privateFullScanPending = false;
    // A confirmed destructive reset intentionally drops the event generation
    // it replaced. Safe import retains it, alongside changes that arrived
    // while the import was running.
    if (!overwriteLocal) for (const path of pendingBeforePull) this.privatePendingPaths.add(path);
    for (const path of result.state.pendingPaths ?? []) this.privatePendingPaths.add(path);
    this.privateSyncDirty = this.privatePendingPaths.size > 0;
    await this.persistPrivateSyncState({ ...result.state, pendingPaths: [...this.privatePendingPaths].sort() });
    this.logger.debug("Private note remote pull completed", { downloaded: result.downloaded, deletedLocal: result.deletedLocal, preservedLocal: result.preservedLocal, overwriteLocal });
    return result;
  }

  /** A safe import must keep retained local data visible until the user syncs or resets it. */
  private recordPrivatePullResult(result: PrivateSyncResult): void {
    this.privateSyncDirty = this.privatePendingPaths.size > 0 || result.preservedLocal > 0;
    if (result.preservedLocal) {
      this.callbacks.onNotice(`已保留 ${result.preservedLocal} 个本地私人笔记改动；使用“重置私人笔记并重新同步”才会以远端覆盖本地。`);
    }
  }

  private privateTransactionPath(): string {
    return `${normalizeVaultPath(this.app.vault.configDir)}/plugins/team-core/private-sync-transaction.json`;
  }

  /**
   * Rename events are only scheduling hints. Verify them against the durable
   * Git index before exposing a prompt, including during startup, so a move
   * that was later undone cannot survive in data.json indefinitely.
   */
  private async reconcilePendingPublicMoves(git: GitRepository, syncRunId?: number): Promise<PendingPublicMove[]> {
    const recorded = this.settings().pendingPublicMoves ?? [];
    if (!recorded.length) return [];
    const actual = await git.actualPublicMoves(recorded);
    const unchanged = actual.length === recorded.length
      && actual.every((move, index) => move.from === recorded[index]?.from && move.to === recorded[index]?.to);
    if (unchanged) return actual;
    this.settings().pendingPublicMoves = actual;
    await this.callbacks.onPendingPublicMoves?.(actual);
    this.logger.debug("Discarded stale public move events", {
      syncRunId,
      recorded: recorded.length,
      actual: actual.length
    });
    return actual;
  }

  private async ensureSharedPluginState(vault: BinaryVault): Promise<void> {
    const existing = await readSharedPluginState(vault);
    if (existing !== undefined) return;
    const enabled = (await readCommunityPluginIds(vault, this.app.vault.configDir)).filter((id) => this.sharedPluginIds.includes(id));
    await writeSharedPluginState(vault, enabled);
  }

  private async syncSharedPluginStateBeforeCommit(vault: BinaryVault): Promise<boolean> {
    const enabled = (await readCommunityPluginIds(vault, this.app.vault.configDir)).filter((id) => this.sharedPluginIds.includes(id));
    const before = await vault.read(SHARED_PLUGIN_STATE_PATH).catch(() => undefined);
    await writeSharedPluginState(vault, enabled);
    const after = await vault.read(SHARED_PLUGIN_STATE_PATH).catch(() => undefined);
    if (!before || !after || before.byteLength !== after.byteLength) return before !== after;
    const left = new Uint8Array(before);
    const right = new Uint8Array(after);
    return !left.every((value, index) => value === right[index]);
  }

  private async applySharedPluginState(vault: BinaryVault): Promise<boolean> {
    const state = await readSharedPluginState(vault);
    if (state === undefined) {
      await this.ensureSharedPluginState(vault);
      return false;
    }
    this.internalCommunityPluginWriteDepth += 1;
    try {
      return await applySharedPluginStateToVault(vault, this.app.vault.configDir, this.sharedPluginIds, state);
    } finally {
      this.internalCommunityPluginWriteDepth -= 1;
    }
  }

  private recordSharedPluginChange(before: readonly string[], after: readonly string[], enabledStateChanged = false): boolean {
    const changed = enabledStateChanged || before.length !== after.length || !before.every((id, index) => id === after[index]);
    if (changed) this.restartRequiredAfterSync = true;
    return changed;
  }

  private notifyRestartRequired(): void {
    if (!this.restartRequiredAfterSync) return;
    this.restartRequiredAfterSync = false;
    this.callbacks.onRestartRequired();
  }

  private deferForLocalChanges(): void {
    this.progress = undefined;
    this.lastError = "";
    this.logger.debug("Synchronization deferred; refreshing authoritative state", { syncRunId: this.activeSyncRunId, pendingFiles: this.pendingFiles.size, pendingAssets: this.pendingAssets.size, privateSyncDirty: this.privateSyncDirty });
    // Do not publish the intermediate state before the authoritative Git read.
    // A no-op/deferred cycle must settle directly on "synced"; otherwise the
    // status bar can remain stuck at "待同步" until the next plugin reload.
    void this.refreshState();
  }

  /**
   * A confirmation dialog can be reached after remote attachments were
   * materialized. Cancelling must therefore clear that completed/interrupted
   * progress before returning to the pending-local-change state; otherwise
   * the status bar misleadingly keeps showing the previous download counter.
   */
  private cancelPendingSynchronization(reason: string): void {
    this.progress = undefined;
    this.lastError = "";
    this.logger.debug("Synchronization cancelled by confirmation dialog", {
      syncRunId: this.activeSyncRunId,
      reason,
      pendingFiles: this.pendingFiles.size,
      pendingAssets: this.pendingAssets.size
    });
    this.setState("local-changes");
  }

  /**
   * Establishes a single authoritative recovery boundary after startup or an
   * unexpected dirty-worktree guard. Vault events are fast but ephemeral; Git
   * status is the source of truth when those events may have been missed.
   */
  private async recoverLocalWorktree(git: GitRepository, vault: BinaryVault): Promise<boolean> {
    let recoveredPublicChanges = false;
    if (!this.publicRecoveryCheckComplete) {
      this.publicRecoveryCheckComplete = true;
      const recovery = await git.recoverManagedWorktree();
      if (recovery.hasChanges) {
        await git.stageManagedChanges();
        for (const path of recovery.changedManagedPaths) if (path.endsWith(".md")) this.pendingFiles.add(path);
        this.hasPublicStagedChanges = await git.hasStagedPublicChanges();
      }
      recoveredPublicChanges = recovery.hasChanges;
    }
    this.recoveryCommitPending = false;

    if (!this.recoveryAttachmentCheckComplete) {
      this.recoveryAttachmentCheckComplete = true;
      if (await this.requiresAttachmentReconciliation(vault)) this.fullAttachmentScanPending = true;
    }
    return recoveredPublicChanges || this.fullAttachmentScanPending;
  }

  /**
   * Authoritative recovery validation. It intentionally hashes every public
   * attachment once: a same-sized external overwrite can otherwise retain a
   * valid-looking content-addressed filename and evade event recovery.
   */
  private async requiresAttachmentReconciliation(vault: BinaryVault): Promise<boolean> {
    const manifest = await readManifest(vault);
    const lazy = this.settings().lazyAttachments;
    for (const [path, entry] of Object.entries(manifest.files)) {
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) {
        if (lazy) continue;
        return true;
      }
      if (hashFromAssetPath(path) !== entry.sha256 || file.stat.size !== entry.size) return true;
    }
    for (const file of this.app.vault.getFiles()) {
      const path = normalizeVaultPath(file.path);
      if (!isAssetPath(path)) continue;
      const expectedHash = hashFromAssetPath(path);
      const entry = manifest.files[path];
      if (!expectedHash || !entry || entry.sha256 !== expectedHash || entry.size !== file.stat.size) return true;
      if (await sha256VaultFile(vault, path, file.stat.size) !== entry.sha256) return true;
    }
    return false;
  }

  private enterConflict(conflicts: string[], notify = true): void {
    this.progress = undefined;
    this.lastError = `待解决的 Git 冲突：${conflicts.join(", ")}`;
    if (notify) this.callbacks.onNotice(`检测到 Git 冲突：${conflicts.join(", ")}。已停止推送，请先解决冲突。`);
    this.setState("conflict");
  }

  /** Restore only explicitly selected deleted public paths from the local Git HEAD. */
  private async restoreDeletedPublicPaths(git: GitRepository, vault: BinaryVault, paths: readonly string[]): Promise<{ restoredPaths: string[]; unavailablePaths: string[] }> {
    const requested = [...new Set(paths.map(normalizeVaultPath).filter(Boolean))].sort();
    const assetPaths = requested.filter(isAssetPath);
    const managedPaths = requested.filter((path) => !isAssetPath(path) && path !== MANIFEST_PATH);
    const restored = new Set(await git.restoreManagedPathsFromHead(managedPaths));
    const unavailable = new Set(requested.filter((path) => !isAssetPath(path) && path !== MANIFEST_PATH && !restored.has(path)));

    const shouldRestoreManifest = requested.includes(MANIFEST_PATH);
    if (assetPaths.length || shouldRestoreManifest) {
      const headManifestBytes = await git.readHeadFile(MANIFEST_PATH);
      if (!headManifestBytes) {
        for (const path of assetPaths) unavailable.add(path);
        if (shouldRestoreManifest) unavailable.add(MANIFEST_PATH);
      } else {
        let headManifest: AssetManifest;
        try {
          headManifest = validateManifest(JSON.parse(new TextDecoder().decode(headManifestBytes)));
        } catch (error) {
          throw new Error(`无法恢复删除的附件：Git 历史中的附件清单无效（${error instanceof Error ? error.message : String(error)}）`);
        }
        const currentManifest = await readManifest(vault);
        let nextManifest = shouldRestoreManifest ? headManifest : currentManifest;
        if (shouldRestoreManifest) restored.add(MANIFEST_PATH);
        const materializationBefore: AssetManifest = { version: nextManifest.version, files: { ...nextManifest.files }, retired: { ...nextManifest.retired } };
        for (const path of assetPaths) {
          const entry = headManifest.files[path];
          if (!entry) {
            unavailable.add(path);
            continue;
          }
          nextManifest = updateManifestEntry(nextManifest, path, entry);
          delete materializationBefore.files[path];
          restored.add(path);
        }
        if (JSON.stringify(currentManifest) !== JSON.stringify(nextManifest) || shouldRestoreManifest) {
          await writeManifest(vault, nextManifest);
        }
        if (assetPaths.some((path) => restored.has(path))) await this.materializeRemoteAttachments(materializationBefore, nextManifest);
      }
    }
    return {
      restoredPaths: [...restored].sort(),
      unavailablePaths: [...unavailable].sort()
    };
  }

  private async prepareAttachments(pendingNotes: ReadonlySet<string>, pendingAssets: ReadonlySet<string>, forceFullScan = false): Promise<boolean> {
    const vault = this.createVault();
    const manifest = await readManifest(vault);
    let next = manifest;
    if (!this.settings().lazyAttachments) {
      for (const path of pendingAssets) {
        const normalized = normalizeVaultPath(path);
        if (isAssetPath(normalized) && !(this.app.vault.getAbstractFileByPath(normalized) instanceof TFile) && next.files[normalized]) {
          next = removeManifestEntry(next, normalized);
        }
      }
      if (forceFullScan) {
        for (const path of Object.keys(next.files)) {
          if (!(this.app.vault.getAbstractFileByPath(path) instanceof TFile)) next = removeManifestEntry(next, path);
        }
      }
    }
    const discovered = await this.collectAttachmentCandidates(pendingNotes, pendingAssets, forceFullScan);
    // Full scans are explicit normalization/recovery boundaries. Re-hash all
    // assets there, including valid-looking hash-named files, so a same-sized
    // external overwrite cannot escape content verification.
    const candidates = discovered;
    this.logger.debug("Attachment candidates selected", { count: candidates.size, fullScan: forceFullScan, pendingAssets: pendingAssets.size, pendingNotes: pendingNotes.size });
    if (!candidates.size) {
      const manifestMissing = !(await vault.exists(MANIFEST_PATH));
      next = this.recordRetiredAttachments(manifest, next);
      if (next !== manifest || manifestMissing) await writeManifest(vault, next);
      return next !== manifest || manifestMissing;
    }

    const plans: AttachmentPlan[] = [];
    const knownObjects = new Set(Object.values(next.files).map((entry) => `${entry.sha256}:${entry.size}`));
    this.startProgress(forceFullScan ? "筛选待规范附件" : "检查改动附件", candidates.size, "assets");
    for (const sourcePath of candidates) {
      const file = this.app.vault.getAbstractFileByPath(sourcePath);
      if (!(file instanceof TFile) || (!isAssetPath(file.path) && !pendingAssets.has(normalizeVaultPath(file.path)))) {
        this.advanceProgress(sourcePath);
        continue;
      }
      const normalizedSource = normalizeVaultPath(file.path);
      const current = next.files[normalizedSource];
      const namedHash = hashFromAssetPath(normalizedSource) ?? legacyHashFromAssetPath(normalizedSource);
      const isExplicitlyDirty = pendingAssets.has(normalizedSource);
      const trustedNamedHash = !isExplicitlyDirty
        && namedHash
        && current?.sha256 === namedHash
        && current.size === file.stat.size;
      let hash: string | undefined = trustedNamedHash ? namedHash : undefined;
      let size = current?.size;
      let data: ArrayBuffer | undefined;
      if (!hash || size === undefined) {
        const readStartedAt = Date.now();
        size = file.stat.size;
        this.logger.debug("Attachment hash started", { path: normalizedSource, expectedSize: size, chunked: size > VAULT_TRANSFER_CHUNK_SIZE });
        if (size > VAULT_TRANSFER_CHUNK_SIZE) {
          hash = await sha256VaultFile(vault, normalizedSource, size);
        } else {
          data = await vault.read(normalizedSource);
          hash = await sha256Hex(data);
          size = data.byteLength;
        }
        this.logger.debug("Attachment hash completed", { path: normalizedSource, size, durationMs: Date.now() - readStartedAt, hash });
      }
      const targetPath = assetPathForHash(hash, file.extension);
      const objectId = `${hash}:${size}`;
      const requiresUpload = !knownObjects.has(objectId);
      if (requiresUpload) knownObjects.add(objectId);
      plans.push({ sourcePath: normalizedSource, targetPath, hash, size, mime: mimeFromPath(targetPath), data, requiresUpload });
      this.advanceProgress(normalizedSource);
    }

    const uploads = plans.filter((plan) => plan.requiresUpload);
    if (uploads.length) {
      const attachmentStore = createAttachmentStore(this.settings(), this.logger);
      if (!attachmentStore.enabled()) throw new Error("公共附件对象存储配置不完整");
      this.startProgress("上传新附件", uploads.length, "upload");
      await runWithConcurrency(uploads, ATTACHMENT_UPLOAD_CONCURRENCY, async (plan) => {
        const uploadStartedAt = Date.now();
        this.logger.debug("Attachment upload started", { path: plan.sourcePath, hash: plan.hash, size: plan.size, mime: plan.mime });
        if (plan.size > VAULT_TRANSFER_CHUNK_SIZE) {
          await attachmentStore.ensureUploadedFromChunks(plan.hash, plan.size, plan.mime, (onChunk) => readVaultInChunks(vault, plan.sourcePath, plan.size, onChunk));
        } else {
          const data = plan.data ?? await vault.read(plan.sourcePath);
          if (data.byteLength !== plan.size || await sha256Hex(data) !== plan.hash) {
            this.logger.error("Attachment changed before upload", { path: plan.sourcePath, expectedSize: plan.size, actualSize: data.byteLength, hash: plan.hash });
            throw new Error(`附件在同步时发生变化：${plan.sourcePath}`);
          }
          await attachmentStore.ensureUploaded(plan.hash, data, plan.mime);
        }
        this.logger.debug("Attachment upload completed", { path: plan.sourcePath, hash: plan.hash, size: plan.size, durationMs: Date.now() - uploadStartedAt });
        this.advanceProgress(plan.sourcePath);
      });
    }

    const renames = new Map<string, string>();
    for (const plan of plans) {
      if (plan.sourcePath !== plan.targetPath) {
        const source = this.app.vault.getAbstractFileByPath(plan.sourcePath);
        if (!(source instanceof TFile)) continue;
        const destination = this.app.vault.getAbstractFileByPath(plan.targetPath);
        this.internalAssetWrites.add(plan.sourcePath);
        this.internalAssetWrites.add(plan.targetPath);
        try {
          if (destination instanceof TFile) {
            const destinationHash = await sha256Hex(await vault.read(plan.targetPath));
            if (destinationHash !== plan.hash) throw new Error(`哈希附件路径已被不同内容占用：${plan.targetPath}`);
            await this.app.fileManager.trashFile(source);
          } else if (destination) {
            throw new Error(`哈希附件路径无法使用：${plan.targetPath}`);
          } else {
            // Links are updated in one batched pass below, independent of user preferences.
            await this.app.vault.rename(source, plan.targetPath);
          }
        } finally {
          this.internalAssetWrites.delete(plan.sourcePath);
          this.internalAssetWrites.delete(plan.targetPath);
        }
        renames.set(plan.sourcePath, plan.targetPath);
        next = removeManifestEntry(next, plan.sourcePath);
      }
      const previous = next.files[plan.targetPath];
      if (!previous || previous.sha256 !== plan.hash || previous.size !== plan.size || previous.mime !== plan.mime) {
        next = updateManifestEntry(next, plan.targetPath, this.manifestEntry(plan));
      }
    }
    const linksChanged = await this.rewriteLinksForRenames(renames);
    next = this.recordRetiredAttachments(manifest, next);
    const manifestChanged = JSON.stringify(next) !== JSON.stringify(manifest);
    if (manifestChanged) await writeManifest(vault, next);
    return manifestChanged || linksChanged;
  }

  /** Update shared object tombstones after the last live reference is removed. */
  private recordRetiredAttachments(before: AssetManifest, after: AssetManifest, preserveRemoteRetirements = false): AssetManifest {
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

  private async collectExpiredAttachmentRetention(vault: BinaryVault): Promise<void> {
    const manifest = await readManifest(vault);
    const records = Object.values(manifest.retired);
    if (!records.length) return;
    const referenced = new Set(Object.values(manifest.files).map(assetObjectId));
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const expired = records.filter((entry) => Date.parse(entry.markedAt) <= cutoff && !referenced.has(assetObjectId(entry)));
    if (!expired.length) return;
    const store = createAttachmentStore(this.settings(), this.logger);
    for (const entry of expired) await store.removeObject(entry.sha256);
    const retired = { ...manifest.retired };
    for (const entry of expired) delete retired[assetObjectId(entry)];
    await writeManifest(vault, { version: manifest.version, files: manifest.files, retired });
    const git = this.createRepository(vault);
    await git.stageManagedEventPath(MANIFEST_PATH);
    this.hasPublicStagedChanges = true;
    // Persist the completed collection so every device stops considering this
    // object eligible for another cleanup request.
    this.logger.debug("Expired public attachment retention records collected", { count: expired.length });
  }

  private async collectAttachmentCandidates(pendingNotes: ReadonlySet<string>, pendingAssets: ReadonlySet<string>, fullScan: boolean): Promise<Set<string>> {
    const candidates = new Set([...pendingAssets].map(normalizeVaultPath));
    if (fullScan) {
      for (const file of this.app.vault.getFiles()) if (isAssetPath(file.path)) candidates.add(normalizeVaultPath(file.path));
    }
    const notes = [...pendingNotes]
      .map((path) => this.app.vault.getAbstractFileByPath(path))
      .filter((file): file is TFile => file instanceof TFile && file.extension === "md");
    if (!notes.length) return candidates;
    this.startProgress("检查改动笔记", notes.length, "notes");
    for (const file of notes) {
      const content = await this.app.vault.read(file);
      for (const path of collectMarkdownReferences(content, file.path)) candidates.add(path);
      this.advanceProgress(file.path);
    }
    return candidates;
  }

  async savePastedImages(images: readonly File[], sourceFile: TFile): Promise<string[]> {
    const vault = this.createVault();
    const paths: string[] = [];
    for (const image of images) {
      const data = await image.arrayBuffer();
      const hash = await sha256Hex(data);
      const extension = pastedImageExtension(image.name, image.type);
      const targetPath = pastedImageTargetPath(hash, extension, sourceFile.path);
      const destination = this.app.vault.getAbstractFileByPath(targetPath);
      this.internalAssetWrites.add(targetPath);
      try {
        if (destination instanceof TFile) {
          const destinationHash = await sha256Hex(await vault.read(targetPath));
          if (destinationHash !== hash) throw new Error(`哈希附件路径已被不同内容占用：${targetPath}`);
        } else if (destination) {
          throw new Error(`哈希附件路径无法使用：${targetPath}`);
        } else {
          const parent = targetPath.split("/").slice(0, -1).join("/");
          await vault.mkdir(parent);
          await this.app.vault.createBinary(targetPath, data);
        }
      } finally {
        this.internalAssetWrites.delete(targetPath);
      }
      paths.push(targetPath);
      if (isAssetPath(targetPath)) this.pendingAssets.add(targetPath);
    }
    if (paths.some((p) => p.startsWith("assets/"))) this.scheduleSync();
    return paths;
  }

  private async insertPastedImages(images: readonly File[], editor: Editor, sourceFile: TFile): Promise<void> {
    try {
      const paths = await this.savePastedImages(images, sourceFile);
      editor.replaceSelection(paths.map((p) => `![[${p}]]`).join("\n"));
    } catch (error) {
      this.callbacks.onNotice(`图片整理失败：${error instanceof Error ? error.message : String(error)}`);
      this.logger.warn("Pasted image organization failed", { source: sourceFile.path, error: String(error) });
    }
  }

  private isStableNoteMove(file: TFile, expectedPath: string, revision: number): boolean {
    return this.fileMoveRevisions.get(file) === revision
      && normalizeVaultPath(file.path) === expectedPath
      && this.app.vault.getAbstractFileByPath(expectedPath) === file;
  }

  private assertStableNoteMove(file: TFile, expectedPath: string, revision: number): void {
    if (!this.isStableNoteMove(file, expectedPath, revision)) throw new Error("笔记在附件迁移期间再次移动，旧迁移任务已取消");
  }

  private async publishPrivateDraft(file: TFile, originalPath: string, moveRevision: number): Promise<void> {
    const currentPath = normalizeVaultPath(file.path);
    if (isPrivatePath(currentPath) || file.extension !== "md") return;
    const currentFile = this.app.vault.getAbstractFileByPath(currentPath);
    if (!(currentFile instanceof TFile)) return;

    this.setState("syncing");
    const vault = this.createVault();
    const originalMarkdown = await this.app.vault.read(currentFile);
    const privateNotes = this.app.vault.getMarkdownFiles().filter((note) => isPrivatePath(note.path));
    const pendingNotes = [...this.pendingDraftPublications.values()].filter(({ file: pending }) => pending !== file);
    this.startProgress("发布私人草稿", privateNotes.length + pendingNotes.length + 1);
    const snapshots: MarkdownSnapshot[] = [];
    for (const note of privateNotes) {
      snapshots.push({ path: normalizeVaultPath(note.path), content: await this.app.vault.read(note) });
      this.advanceProgress(note.path);
    }
    for (const pending of pendingNotes) {
      const pendingPath = normalizeVaultPath(pending.file.path);
      const pendingFile = this.app.vault.getAbstractFileByPath(pendingPath);
      if (!(pendingFile instanceof TFile) || pendingFile.extension !== "md") continue;
      snapshots.push({ path: pending.originalPath, content: await this.app.vault.read(pendingFile) });
      this.advanceProgress(pendingPath);
    }

    const createdTargets: string[] = [];
    const removedSources = new Set<string>();
    let plan: PrivateDraftPublicationPlan | undefined;
    let noteUpdated = false;
    try {
      this.assertStableNoteMove(file, currentPath, moveRevision);
      plan = await planPrivateDraftPublication(vault, originalMarkdown, originalPath, currentPath, snapshots);
      this.assertStableNoteMove(file, currentPath, moveRevision);
      const materialized = new Set<string>();
      for (const attachment of plan.attachments) {
        if (!attachment.createTarget || materialized.has(attachment.targetPath)) continue;
        this.assertStableNoteMove(file, currentPath, moveRevision);
        await this.createTransferredAttachment(attachment.targetPath, attachment.data);
        this.assertStableNoteMove(file, currentPath, moveRevision);
        materialized.add(attachment.targetPath);
        createdTargets.push(attachment.targetPath);
      }

      if (plan.markdown !== originalMarkdown) {
        this.assertStableNoteMove(file, currentPath, moveRevision);
        this.internalMarkdownWrites.add(currentPath);
        try {
          const updated = plan.markdown;
          await this.app.vault.process(currentFile, current => {
            this.assertStableNoteMove(file, currentPath, moveRevision);
            if (current !== originalMarkdown) throw new Error("笔记在附件迁移期间被编辑，请重试");
            return updated;
          });
          noteUpdated = true;
        } finally {
          this.internalMarkdownWrites.delete(currentPath);
        }
        this.assertStableNoteMove(file, currentPath, moveRevision);
      }

      for (const attachment of plan.attachments) {
        if (!attachment.removeSource) continue;
        this.assertStableNoteMove(file, currentPath, moveRevision);
        const source = this.app.vault.getAbstractFileByPath(attachment.sourcePath);
        if (!(source instanceof TFile)) continue;
        if (await this.removeTransferredAttachment(source, "Unable to remove published private attachment")) removedSources.add(attachment.sourcePath);
        this.assertStableNoteMove(file, currentPath, moveRevision);
      }

      this.assertStableNoteMove(file, currentPath, moveRevision);
      await this.stageNoteMigration(vault, currentPath, file, currentPath, moveRevision);
      this.advanceProgress(currentPath);
      this.progress = undefined;
      this.lastError = "";
      this.pendingFiles.add(currentPath);
      for (const attachment of plan.attachments) this.pendingAssets.add(attachment.targetPath);
      this.recordPrivateMigration();
      // A local-only vault has no Git index. Still settle the transfer so
      // its mobile progress dialog cannot block the next link confirmation.
      this.setState(this.hasPublicStagedChanges ? "local-changes" : "uninitialized");
      this.scheduleSync();
      if (plan.attachments.length) {
        this.callbacks.onNotice(`私人草稿已发布，并整理 ${plan.attachments.length} 个附件。`);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (plan) {
        for (const attachment of plan.attachments) {
          if (removedSources.has(attachment.sourcePath) && !(await vault.exists(attachment.sourcePath))) {
            await this.restoreTransferredAttachment(attachment.sourcePath, attachment.data).catch(() => undefined);
          }
        }
      }
      const stable = this.isStableNoteMove(file, currentPath, moveRevision);
      if (noteUpdated && stable) {
        this.internalMarkdownWrites.add(currentPath);
        try {
          await this.app.vault.modify(currentFile, originalMarkdown);
        } finally {
          this.internalMarkdownWrites.delete(currentPath);
        }
      }
      for (const targetPath of createdTargets.reverse()) {
        await this.discardTransferredAttachment(targetPath).catch(() => undefined);
      }
      let rolledBack = false;
      if (stable && this.app.vault.getAbstractFileByPath(currentPath) instanceof TFile && !(await vault.exists(originalPath))) {
        this.internalDraftNoteMoves.add(currentPath);
        this.internalDraftNoteMoves.add(normalizeVaultPath(originalPath));
        try {
          await this.app.vault.rename(currentFile, normalizeVaultPath(originalPath));
          rolledBack = true;
        } finally {
          this.internalDraftNoteMoves.delete(currentPath);
          this.internalDraftNoteMoves.delete(normalizeVaultPath(originalPath));
        }
      }
      throw new Error(rolledBack
        ? `${reason}；笔记已移回“私人笔记”`
        : `${reason}；无法自动移回原路径，请检查当前笔记位置`);
    }
  }

  private async privatizePublicNote(file: TFile, originalPath: string, moveRevision: number): Promise<void> {
    const currentPath = normalizeVaultPath(file.path);
    if (!isPrivatePath(currentPath) || file.extension !== "md") return;
    const currentFile = this.app.vault.getAbstractFileByPath(currentPath);
    if (!(currentFile instanceof TFile)) return;

    this.setState("syncing");
    const vault = this.createVault();
    const originalMarkdown = await this.app.vault.read(currentFile);
    const referenceNotes = this.app.vault.getMarkdownFiles().filter((note) => note !== currentFile && !isTrashPath(note.path));
    const pendingNotes = [...this.pendingNotePrivatizations.values()].filter(({ file: pending }) => pending !== file);
    this.startProgress("移入私人笔记", referenceNotes.length + pendingNotes.length + 1);
    const snapshots: MarkdownSnapshot[] = [];
    for (const note of referenceNotes) {
      snapshots.push({ path: normalizeVaultPath(note.path), content: await this.app.vault.read(note) });
      this.advanceProgress(note.path);
    }
    for (const pending of pendingNotes) {
      const pendingPath = normalizeVaultPath(pending.file.path);
      const pendingFile = this.app.vault.getAbstractFileByPath(pendingPath);
      if (!(pendingFile instanceof TFile) || pendingFile.extension !== "md") continue;
      snapshots.push({ path: pending.originalPath, content: await this.app.vault.read(pendingFile) });
      this.advanceProgress(pendingPath);
    }

    const createdTargets: string[] = [];
    const removedSources = new Set<string>();
    let plan: PrivateDraftPublicationPlan | undefined;
    let noteUpdated = false;
    try {
      this.assertStableNoteMove(file, currentPath, moveRevision);
      const manifest = await readManifest(vault);
      const resolveShort = (target: string, path: string) => {
        if (/[\\/]/.test(target)) return undefined;
        const cached = this.app.metadataCache?.getFirstLinkpathDest(target, path)?.path;
        if (cached) return cached;
        const asset = "assets/" + target;
        return hashFromAssetPath(asset) && asset in manifest.files ? asset : undefined;
      };
      const collect = (text: string, path: string) => [...new Set([
        ...collectMarkdownReferences(text, path),
        ...collectManifestAttachmentReferences(text, path, (asset) => asset in manifest.files,
          () => false, (target) => resolveShort(target, path))
      ])];
      const targets = new Set<string>();
      for (const path of new Set([...collect(originalMarkdown, originalPath), ...collect(originalMarkdown, currentPath)])) {
        const entry = manifest.files[path];
        if (!entry) continue;
        const stat = await vault.stat(path);
        if (stat?.type !== "file" || stat.size !== entry.size || await this.hashLocalAttachment(vault, path, stat.size) !== entry.sha256) targets.add(path);
      }
      if (targets.size) {
        await this.materializeRemoteAttachments(createEmptyManifest(), manifest, { targetPaths: targets, verifyLocalBytes: true });
        for (const path of targets) {
          const issue = this.remoteAttachmentIssues.get(path);
          if (issue || (await vault.stat(path))?.type !== "file") throw new Error(`附件未下载完成：${issue ?? path}`);
        }
        this.assertStableNoteMove(file, currentPath, moveRevision);
        if (await this.app.vault.read(currentFile) !== originalMarkdown) throw new Error("笔记在下载附件时被编辑，请重试");
      }
      plan = await planPublicNotePrivatization(vault, originalMarkdown, originalPath, currentPath, snapshots, collect, resolveShort);
      this.assertStableNoteMove(file, currentPath, moveRevision);
      const materialized = new Set<string>();
      for (const attachment of plan.attachments) {
        if (!attachment.createTarget || materialized.has(attachment.targetPath)) continue;
        this.assertStableNoteMove(file, currentPath, moveRevision);
        await this.createTransferredAttachment(attachment.targetPath, attachment.data);
        this.assertStableNoteMove(file, currentPath, moveRevision);
        materialized.add(attachment.targetPath);
        createdTargets.push(attachment.targetPath);
      }

      if (plan.markdown !== originalMarkdown) {
        this.assertStableNoteMove(file, currentPath, moveRevision);
        this.internalMarkdownWrites.add(currentPath);
        try {
          const updated = plan.markdown;
          await this.app.vault.process(currentFile, (current) => {
            this.assertStableNoteMove(file, currentPath, moveRevision);
            if (current !== originalMarkdown) throw new Error("笔记在附件迁移期间被编辑，请重试");
            return updated;
          });
          noteUpdated = true;
        } finally {
          this.internalMarkdownWrites.delete(currentPath);
        }
        this.assertStableNoteMove(file, currentPath, moveRevision);
      }

      for (const attachment of plan.attachments) {
        if (!attachment.removeSource) continue;
        this.assertStableNoteMove(file, currentPath, moveRevision);
        const source = this.app.vault.getAbstractFileByPath(attachment.sourcePath);
        if (!(source instanceof TFile)) continue;
        if (await this.removeTransferredAttachment(source, "Unable to remove privatized public attachment")) removedSources.add(attachment.sourcePath);
        this.assertStableNoteMove(file, currentPath, moveRevision);
      }

      this.assertStableNoteMove(file, currentPath, moveRevision);
      await this.stageNoteMigration(vault, originalPath, file, currentPath, moveRevision);
      this.advanceProgress(currentPath);
      this.progress = undefined;
      this.lastError = "";
      this.pendingFiles.add(normalizeVaultPath(originalPath));
      for (const sourcePath of removedSources) this.pendingAssets.add(sourcePath);
      this.recordPrivateMigration();
      this.setState(this.hasPublicStagedChanges ? "local-changes" : "uninitialized");
      this.scheduleSync();
      if (plan.attachments.length) {
        this.callbacks.onNotice(`笔记已移入“私人笔记”，并整理 ${plan.attachments.length} 个附件。`);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (plan) {
        for (const attachment of plan.attachments) {
          if (removedSources.has(attachment.sourcePath) && !(await vault.exists(attachment.sourcePath))) {
            await this.restoreTransferredAttachment(attachment.sourcePath, attachment.data).catch(() => undefined);
          }
        }
      }
      const stable = this.isStableNoteMove(file, currentPath, moveRevision);
      if (noteUpdated && stable) {
        this.internalMarkdownWrites.add(currentPath);
        try {
          await this.app.vault.modify(currentFile, originalMarkdown);
        } finally {
          this.internalMarkdownWrites.delete(currentPath);
        }
      }
      for (const targetPath of createdTargets.reverse()) {
        await this.discardTransferredAttachment(targetPath).catch(() => undefined);
      }
      let rolledBack = false;
      if (stable && this.app.vault.getAbstractFileByPath(currentPath) instanceof TFile && !(await vault.exists(originalPath))) {
        this.internalDraftNoteMoves.add(currentPath);
        this.internalDraftNoteMoves.add(normalizeVaultPath(originalPath));
        try {
          await this.app.vault.rename(currentFile, normalizeVaultPath(originalPath));
          rolledBack = true;
        } finally {
          this.internalDraftNoteMoves.delete(currentPath);
          this.internalDraftNoteMoves.delete(normalizeVaultPath(originalPath));
        }
      }
      throw new Error(rolledBack
        ? `${reason}；笔记已移回原公共路径`
        : `${reason}；无法自动移回原路径，请检查当前笔记位置`);
    }
  }

  /** Migration writes suppress normal Vault events, so persist the public side explicitly. */
  private async stageNoteMigration(vault: BinaryVault, publicPath: string, file: TFile, currentPath: string, moveRevision: number): Promise<void> {
    const git = this.createRepository(vault);
    if (!(await git.exists())) return;
    this.assertStableNoteMove(file, currentPath, moveRevision);
    await git.stageManagedEventPath(publicPath);
    this.hasPublicStagedChanges = true;
  }

  /** Both public-to-private and private-to-public moves must suppress identical vault events. */
  private async createTransferredAttachment(path: string, data: ArrayBuffer): Promise<void> {
    this.internalAssetWrites.add(path);
    try {
      await this.createVault().mkdir(path.split("/").slice(0, -1).join("/"));
      await this.app.vault.createBinary(path, data);
    } finally {
      this.internalAssetWrites.delete(path);
    }
  }

  /** Restores a failed migration source without queuing a synthetic sync event. */
  private async restoreTransferredAttachment(path: string, data: ArrayBuffer): Promise<void> {
    this.internalAssetWrites.add(path);
    try {
      await this.createVault().mkdir(path.split("/").slice(0, -1).join("/"));
      await this.app.vault.createBinary(path, data);
    } finally {
      this.internalAssetWrites.delete(path);
    }
  }

  /** Removes a failed migration target without queuing a synthetic sync event. */
  private async discardTransferredAttachment(path: string): Promise<void> {
    this.internalAssetWrites.add(path);
    try {
      const target = this.app.vault.getAbstractFileByPath(path);
      if (target instanceof TFile) await this.app.fileManager.trashFile(target);
      else if (await this.createVault().exists(path)) await this.createVault().remove(path);
    } finally {
      this.internalAssetWrites.delete(path);
    }
  }

  private async removeTransferredAttachment(file: TFile, warning: string): Promise<boolean> {
    const path = normalizeVaultPath(file.path);
    this.internalAssetWrites.add(path);
    try {
      await this.app.fileManager.trashFile(file);
      return true;
    } catch (error) {
      this.logger.warn(warning, { path, error: String(error) });
      return false;
    } finally {
      this.internalAssetWrites.delete(path);
    }
  }

  private recordPrivateMigration(): void {
    if (!shouldTrackPrivateSyncEvent(this.settings())) return;
    // Attachment moves may affect several references and can occur before the
    // final Vault events arrive, so recover once rather than guessing paths.
    this.queuePrivatePaths([], true);
    this.schedulePrivateSync();
  }

  private manifestEntry(plan: AttachmentPlan): AssetManifestEntry {
    return {
      sha256: plan.hash,
      size: plan.size,
      mime: plan.mime,
      uploadedAt: new Date().toISOString(),
      uploadedBy: this.settings().gitUsername.trim() || "unknown",
      ...(this.settings().installationId ? { uploadedFrom: this.settings().installationId } : {})
    };
  }

  private async rewriteLinksForRenames(renames: ReadonlyMap<string, string>): Promise<boolean> {
    if (!renames.size) return false;
    const markdownFiles = this.app.vault.getMarkdownFiles();
    this.startProgress("更新附件链接", markdownFiles.length, "links");
    let changed = false;
    for (const file of markdownFiles) {
      const original = await this.app.vault.read(file);
      let updated = original;
      for (const [oldPath, newPath] of renames) updated = rewriteAssetReferences(updated, file.path, oldPath, newPath);
      if (updated !== original) {
        const path = normalizeVaultPath(file.path);
        this.internalMarkdownWrites.add(path);
        try {
          await this.app.vault.modify(file, updated);
        } finally {
          this.internalMarkdownWrites.delete(path);
        }
        changed = true;
      }
      this.advanceProgress(file.path);
    }
    return changed;
  }

  private async repairPublicMove(file: TFile, from: string, to: string, revision: number): Promise<void> {
    if (!this.isStableNoteMove(file, to, revision)) return;
    const vault = this.createVault();
    const manifest = await readManifest(vault);
    const content = await this.app.vault.read(file);
    const targets = collectMarkdownReferences(content, from).filter((path) => path in manifest.files);
    const missing = new Set<string>();
    for (const path of targets) if (!(await vault.exists(path))) missing.add(path);
    if (!missing.size || !this.isStableNoteMove(file, to, revision) || repairMovedAttachmentLinks(content, from, to, missing) === content) return;
    await this.app.vault.process(file, (current) => this.isStableNoteMove(file, to, revision)
      ? repairMovedAttachmentLinks(current, from, to, missing) : current);
  }

  /** Fetch only the requested cover or book; browsing never prefetches ebooks. */
  async ensurePublicAsset(path: string): Promise<void> {
    if (!isAssetPath(path) || normalizeVaultPath(path) !== path) return;
    await this.runExclusive(async () => {
      const vault = this.createVault();
      if (await vault.exists(path)) return;
      const manifest = await readManifest(vault);
      if (!manifest.files[path]) throw new Error(`未找到附件：${path}`);
      try {
        await this.materializeRemoteAttachments(createEmptyManifest(), manifest, { targetPaths: new Set([path]), deferRetryableFailures: true });
        if (!(await vault.exists(path))) throw new Error(this.remoteAttachmentIssues.get(path) ?? `附件不可用：${path}`);
      } finally {
        this.progress = undefined;
        this.callbacks.onSnapshot(this.snapshot());
      }
    });
  }

  async ensureAttachmentsForFile(file: TFile): Promise<void> {
    if (file.extension !== "md") return;
    await this.runExclusive(() => this.ensureActiveNoteAttachments(file)).catch((error: unknown) => {
      this.logger.warn("On-demand attachment download failed", { path: file.path, error: String(error) });
    });
  }

  private async ensureActiveNoteAttachments(file: TFile): Promise<void> {
    const vault = this.createVault();
    const manifest = await readManifest(vault);
    if (!Object.keys(manifest.files).length) return;
    const sourcePath = file.path;
    const content = await this.app.vault.cachedRead(file);
    if (file.path !== sourcePath) return;
    const resolve = (target: string) => this.app.metadataCache?.getFirstLinkpathDest?.(target, sourcePath)?.path;
    const references = (text: string) => collectManifestAttachmentReferences(text, sourcePath, (path) => path in manifest.files,
      (target, path) => !resolve(target) || resolve(target) === path, resolve);
    const deferred = this.settings().lazyAttachments ? metadataOnlyEbook(content, sourcePath, resolve, references) : undefined;
    const needed = new Set<string>();
    for (const path of references(content)) if (path !== deferred && (await vault.stat(path))?.type !== "file") needed.add(path);
    if (!needed.size) return;
    try {
      await this.materializeRemoteAttachments(createEmptyManifest(), manifest, { targetPaths: needed, deferRetryableFailures: true });
    } finally {
      this.progress = undefined;
      this.callbacks.onSnapshot(this.snapshot());
    }
  }

  private hashLocalAttachment(vault: BinaryVault, path: string, size: number): Promise<string> {
    return size > S3_CHUNKED_DOWNLOAD_THRESHOLD ? sha256VaultFile(vault, path, size) : vault.read(path).then(sha256Hex);
  }

  async downloadAllAttachments(): Promise<void> {
    await this.runExclusive(async () => {
      const manifest = await readManifest(this.createVault());
      try {
        await this.materializeRemoteAttachments(createEmptyManifest(), manifest, {
          deferRetryableFailures: true
        });
      } finally {
        this.progress = undefined;
        this.callbacks.onSnapshot(this.snapshot());
      }
    });
  }

  private async materializeRemoteAttachments(before: AssetManifest, after: AssetManifest, options: AttachmentMaterializationOptions = {}): Promise<void> {
    this.pruneRemoteAttachmentIssues(after);
    const targetPaths = options.targetPaths;
    const entries = Object.entries(after.files).filter(([path, entry]) => {
      if (targetPaths && !targetPaths.has(path)) return false;
      const previous = before.files[path];
      const localFileExists = isVaultFile(this.app.vault.getAbstractFileByPath(path));
      return this.remoteAttachmentIssues.has(path) || shouldMaterializeRemoteAttachment(previous, entry, localFileExists);
    });
    if (!entries.length) {
      this.logger.debug("Remote attachment materialization skipped", { candidates: 0 });
      return;
    }
    const vault = this.createVault();
    const attachmentStore = createAttachmentStore(this.settings(), this.logger);
    if (!attachmentStore.enabled()) throw new Error("公共附件对象存储配置不完整");
    const username = this.settings().gitUsername.trim() || "unknown";
    const installationId = this.settings().installationId;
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
    this.logger.debug("Remote attachment materialization planned", {
      candidates: entries.length,
      candidateBytes,
      deferredRetries: options.deferRetryableFailures === true
    });
    this.startProgress("下载远端附件", entries.length, "download");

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
        this.logger.warn("Local attachment differs from same-user manifest entry", { path, hash: entry.sha256 });
        return;
      }
      const verifyDestination = async () => {
        if (!options.verifyLocalBytes) return;
        const current = await vault.stat(path);
        if (current?.type === "folder" || current?.type !== localStat?.type || current?.size !== localStat?.size || current?.mtime !== localStat?.mtime) {
          throw new Error(`附件路径在下载期间发生变化：${path}，请重试。`);
        }
      };
      const downloadStartedAt = Date.now();
      this.logger.debug("Attachment download started", { path, hash: entry.sha256, expectedSize: entry.size });
      if (entry.size > S3_CHUNKED_DOWNLOAD_THRESHOLD) {
        const temporaryPath = `${this.app.vault.configDir}/plugins/team-core/.downloads/${entry.sha256}.part`;
        if (await vault.exists(temporaryPath)) await vault.remove(temporaryPath);
        this.internalAssetWrites.add(path);
        try {
          await attachmentStore.downloadInChunks(entry.sha256, entry.size, (chunk) => vault.append(temporaryPath, chunk));
          this.logger.debug("Attachment Vault write started", { path, size: entry.size });
          // Unlike write(), rename() does not create parents. A cold vault may
          // not have an assets directory yet when its first download is chunked.
          await vault.mkdir(path.slice(0, path.lastIndexOf("/")));
          await verifyDestination();
          if (options.verifyLocalBytes && localStat?.type === "file") {
            // Obsidian's adapter will not rename over an existing file. Keep
            // the old bytes until the verified replacement is in place.
            const backup = `${temporaryPath}.${crypto.randomUUID()}.backup`;
            await vault.rename(path, backup);
            this.internalAssetWrites.add(path);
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
          this.internalAssetWrites.delete(path);
          if (await vault.exists(temporaryPath)) await vault.remove(temporaryPath);
        }
        this.logger.debug("Attachment Vault write completed", { path, size: entry.size, durationMs: Date.now() - downloadStartedAt });
        this.logger.debug("Attachment download completed", { path, hash: entry.sha256, size: entry.size, durationMs: Date.now() - downloadStartedAt });
      } else {
        const data = await attachmentStore.download(entry.sha256);
        if (data.byteLength !== entry.size) throw new Error(`附件大小校验失败：${path}`);
        await verifyDestination();
        this.logger.debug("Attachment Vault write started", { path, size: data.byteLength });
        this.internalAssetWrites.add(path);
        try {
          await vault.write(path, data);
          this.rememberSettledRemoteAttachmentWrite(path, entry);
        } finally {
          this.internalAssetWrites.delete(path);
        }
        this.logger.debug("Attachment Vault write completed", { path, size: data.byteLength, durationMs: Date.now() - downloadStartedAt });
        this.logger.debug("Attachment download completed", { path, hash: entry.sha256, size: data.byteLength, durationMs: Date.now() - downloadStartedAt });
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
          this.advanceProgress(path);
        } catch (error) {
          if (error instanceof S3NotFoundError) {
            this.remoteAttachmentIssues.set(path, `远端附件对象暂不可用：${path}（${entry.sha256}）`);
            this.logger.warn("Remote attachment object is missing", { path, hash: entry.sha256 });
            this.advanceProgress(path);
            return;
          }
          if (!options.deferRetryableFailures || !this.isRetryableAttachmentDownloadError(error)) {
            this.logger.error("Attachment download failed", { path, hash: entry.sha256, error: String(error) });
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
          this.logger.warn("Attachment download deferred", {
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
          this.logger.error("Attachment download retries exhausted", { path, hash: entry.sha256, attempts: retryRound + 1, error: String(error) });
          this.advanceProgress(path);
        }
        break;
      }
      const delayMs = retryDelays[retryRound];
      retryRound += 1;
      this.updateProgress("等待重试远端附件", this.progress?.current ?? 0, entries.length, `${deferred.length} 个附件将在 ${Math.ceil(delayMs / 1000)} 秒后重试`);
      this.logger.debug("Attachment retry round scheduled", { round: retryRound, delayMs, deferred: deferred.length });
      await new Promise<void>((resolve) => window.setTimeout(resolve, delayMs));
      this.updateProgress("下载远端附件", this.progress?.current ?? 0, entries.length, `第 ${retryRound + 1} 轮`);
      pending = deferred.map(({ path, entry }) => [path, entry]);
    }
    this.logger.debug("Remote attachment materialization completed", {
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

  private isRetryableAttachmentDownloadError(error: unknown): boolean {
    if (error instanceof S3HttpError) return [403, 408, 429, 500, 502, 503, 504].includes(error.status);
    if (error instanceof S3NotFoundError) return false;
    return this.isOffline(error);
  }

  /** Git may be up to date while attachment bytes are still temporarily unavailable. */
  private pruneRemoteAttachmentIssues(manifest: AssetManifest): void {
    for (const path of this.remoteAttachmentIssues.keys()) {
      if (!manifest.files[path]) this.remoteAttachmentIssues.delete(path);
    }
  }

  /** Git may be up to date while attachment bytes are still temporarily unavailable. */
  private finishRemoteAttachmentState(): boolean {
    if (!this.remoteAttachmentIssues.size) {
      this.lastError = "";
      return true;
    }
    const [path, message] = [...this.remoteAttachmentIssues.entries()].sort(([left], [right]) => left.localeCompare(right))[0];
    this.lastError = `${message}。将在下次同步重试；请确认上传该附件的设备或对象存储仍可访问。`;
    this.logger.error("Remote attachment materialization incomplete", { path, issues: this.remoteAttachmentIssues.size });
    this.setState("error");
    return false;
  }

  private beginSync(operation: SyncOperation, phase: string): void {
    const settings = this.settings();
    const joint = (operation === "cycle" || operation === "initialize" || operation === "import") && settings.privateSyncEnabled && settings.privateSyncWithTeam;
    this.timeline = new SyncTimeline(operation, joint);
    if (operation === "cycle") this.timeline.enter("scan");
    this.progress = { phase, current: 0, total: 1, overallPercent: 0 };
    this.setState("syncing");
  }

  private setState(state: SyncState): void {
    const previous = this.state;
    if (previous === "syncing" && state !== "syncing") {
      // Cancellation and deferral explicitly discard progress before settling.
      if (this.progress && (state === "synced" || state === "local-changes" || state === "uninitialized")) {
        this.progress = { ...this.progress, overallPercent: 100 };
        this.callbacks.onSnapshot(this.snapshot());
      }
      this.timeline = undefined;
      this.progress = undefined;
    }
    this.state = state;
    this.logger.debug("Synchronization state changed", { syncRunId: this.activeSyncRunId, from: previous, to: state, pendingFiles: this.pendingFiles.size, pendingAssets: this.pendingAssets.size, privateSyncDirty: this.privateSyncDirty, privatePendingPaths: this.privatePendingPaths.size, privateSyncEnabled: this.settings().privateSyncEnabled, progress: this.progress ? { phase: this.progress.phase, current: this.progress.current, total: this.progress.total } : undefined });
    this.callbacks.onSnapshot(this.snapshot());
  }

  private startProgress(phase: string, total: number, step: SyncStep = "single"): void {
    this.logger.debug("Sync phase started", { phase, total });
    this.timeline?.enter(step);
    this.progress = { phase, current: 0, total, overallPercent: this.timeline?.measure(0, total) ?? 0 };
    this.callbacks.onSnapshot(this.snapshot());
  }

  private updateProgress(phase: string, current: number, total: number, item?: string): void {
    const safeTotal = Number.isFinite(total) ? Math.max(total, 1) : 1;
    const count = Number.isFinite(current) ? Math.min(Math.max(current, 0), safeTotal) : 0;
    this.progress = {
      phase,
      current: count,
      overallPercent: this.timeline?.measure(count, safeTotal) ?? Math.floor(100 * count / safeTotal),
      total: safeTotal,
      item
    };
    this.callbacks.onSnapshot(this.snapshot());
  }

  private advanceProgress(item?: string): void {
    if (!this.progress) return;
    this.updateProgress(this.progress.phase, this.progress.current + 1, this.progress.total, item);
    this.logger.debug("Sync progress advanced", { phase: this.progress.phase, current: this.progress.current, total: this.progress.total, item });
  }

  private isOffline(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /network|offline|fetch|timeout|timed out|failed to fetch|socket hang up|net::ERR_|ECONN|ENOTFOUND|ETIMEDOUT|EPIPE|EAI_AGAIN/i.test(message);
  }
}
