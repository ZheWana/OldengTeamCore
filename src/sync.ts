import { FileSystemAdapter, TFile, TFolder, type App, type Editor } from "obsidian";
import { AGENTS_RULES_PATH, MANIFEST_PATH, DEFAULT_BRANCH, PRIVATE_FOLDER } from "./constants";
import { ensureAgentsGuide, readTeamAgentsRules, writeTeamAgentsRules } from "./agents-guide";
import { createDesktopHookChmod, ensureGitCliGuardHooks } from "./git-guard";
import { formatSyncGuardError, validatePublicChangesBeforeCommit } from "./sync-guard";
import { sha256Hex } from "./crypto";
import { importPrivateSettings, privateSettings, samePrivateTarget, updatePrivateSettings, type PrivateSettingsUpdate } from "./config";
import { SyncTimeline, type SyncOperation, type SyncStep } from "./sync-progress";
import { GitRepository, type ConflictEditorSession, type ConflictResolution } from "./git";
import { assertRemoteAdminPermission } from "./inbox-pull";
import { PluginLogger } from "./logger";
import { createEmptyManifest, readManifest, updateManifestEntry, validateManifest, writeManifest } from "./manifest";
import { createAttachmentStore } from "./attachment-store";
import { PrivateNotesSynchronizer, type PrivateSyncResult } from "./private-sync";
import type { AssetManifest, AssetManifestEntry, LocalChangeItem, LocalChangeSnapshot, LocalChangeStatus, Logger, PendingPublicMove, PrivateSyncState, PublicSyncTransaction, SyncProgress, SyncSnapshot, SyncState, TeamCoreSettings } from "./types";
import { collectManifestAttachmentReferences, collectMarkdownReferences, createVaultAdapter, ensureAssetsExcluded, hashFromAssetPath, isAssetPath, isManagedPath, isPrivateAssetPath, isPrivatePath, isTrashPath, legacyHashFromAssetPath, listRemoteOverwriteFiles, normalizeVaultPath, pastedImageExtension, pastedImageTargetPath, planFastRemoteReset, pruneEmptyManagedFolders, readVaultInChunks, repairMovedAttachmentLinks, rewriteAssetReferences, VAULT_TRANSFER_CHUNK_SIZE, type BinaryVault } from "./vault";
import { applySharedPluginState as applySharedPluginStateToVault, isCommunityPluginStatePath, readCommunityPluginIds, readSharedPluginIds, readSharedPluginState, SHARED_PLUGIN_STATE_PATH, writeSharedPluginIds, writeSharedPluginState } from "./shared-plugins";
import { classifyPrivateLocalChange, classifyPublicFolderDeletionPaths, classifyPublicLocalChange, groupRemoteDeletionPaths, isPublicPluginConfigurationPath, mergePendingPublicMove, pushWithNonFastForwardRetry, runWithConcurrency, shouldCommitManagedChanges, shouldMaterializeRemoteAttachment, shouldNormalizeMovedAttachment, shouldProtectMismatchedLocalAttachment, shouldPublishPrivateDraftRename, shouldTrackPrivateSyncEvent, shouldTrackVaultEvent, takePendingPaths, type PublicFolderDeletionPaths, type RemoteDeletionDecision, type RemoteDeletionGroups, type RemoteReconciliationResult } from "./sync-policy";
import { planPrivateDraftPublication, planPublicNotePrivatization, sha256VaultFile, type MarkdownSnapshot, type PrivateDraftAttachmentPlan, type PrivateDraftPublicationPlan } from "./attachment-planner";
import type { SyncCallbacks } from "./sync-callbacks";
import { SyncAttachments, type AttachmentMaterializationOptions } from "./sync-attachments";
import { SyncConflict } from "./sync-conflict";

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
export type { SyncCallbacks };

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
  private beforePrivateFailure?: { state: SyncState; error: string };
  /** Persisted, generation-aware private-note event journal. */
  private privatePendingPaths = new Set<string>();
  /** A recovery/import boundary may deliberately request one complete scan. */
  private privateFullScanPending = false;
  /** Serializes durable private event-journal updates. */
  private privateStatePersistence: Promise<void> = Promise.resolve();
  private internalMarkdownWrites = new Set<string>();
  private internalAssetWrites = new Set<string>();
  /** Exact public paths written by a Team Core Git transaction, not user edits. */
  private internalManagedWrites = new Set<string>();
  private internalDraftNoteMoves = new Set<string>();
  private fileMoveRevisions = new WeakMap<TFile, number>();
  private pendingDraftPublications = new Map<symbol, { file: TFile; originalPath: string }>();
  private pendingNotePrivatizations = new Map<symbol, { file: TFile; originalPath: string; edited: boolean }>();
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
  readonly logger: Logger;

  private readonly attachments = SyncCoordinator.createSyncAttachments(this);

  private static createSyncAttachments(owner: SyncCoordinator): SyncAttachments {
    return new SyncAttachments({
      get logger() { return owner.logger; },
      createVault: () => owner.createVault(),
      get settings() { return owner.settings; },
      get app() { return owner.app; },
      startProgress: (phase, total, step) => owner.startProgress(phase, total, step),
      advanceProgress: (item) => owner.advanceProgress(item),
      get internalAssetWrites() { return owner.internalAssetWrites; },
      rewriteLinksForRenames: (renames) => owner.rewriteLinksForRenames(renames),
      createRepository: (vault, settings, sharedPluginIds) => owner.createRepository(vault, settings, sharedPluginIds),
      get hasPublicStagedChanges() { return owner.hasPublicStagedChanges; },
      set hasPublicStagedChanges(value) { owner.hasPublicStagedChanges = value; },
      runExclusive: (operation) => owner.runExclusive(operation),
      get progress() { return owner.progress; },
      set progress(value) { owner.progress = value; },
      get callbacks() { return owner.callbacks; },
      snapshot: () => owner.snapshot(),
      updateProgress: (phase, current, total, item) => owner.updateProgress(phase, current, total, item),
      isOffline: (error) => owner.isOffline(error),
      get lastError() { return owner.lastError; },
      set lastError(value) { owner.lastError = value; },
      setState: (state) => owner.setState(state)
    });
  }

  private readonly conflict = SyncCoordinator.createSyncConflict(this);

  private static createSyncConflict(owner: SyncCoordinator): SyncConflict {
    return new SyncConflict({
      runExclusive: (operation) => owner.runExclusive(operation),
      createVault: () => owner.createVault(),
      get sharedPluginIds() { return owner.sharedPluginIds; },
      set sharedPluginIds(value) { owner.sharedPluginIds = value; },
      get app() { return owner.app; },
      createRepository: (vault, settings, sharedPluginIds) => owner.createRepository(vault, settings, sharedPluginIds),
      get settings() { return owner.settings; },
      withInternalManagedWrites: (paths, operation) => owner.withInternalManagedWrites(paths, operation),
      persistPublicSyncTransaction: (transaction) => owner.persistPublicSyncTransaction(transaction),
      applySharedPluginState: (vault) => owner.applySharedPluginState(vault),
      recordSharedPluginChange: (before, after, enabledStateChanged) => owner.recordSharedPluginChange(before, after, enabledStateChanged),
      get pendingFiles() { return owner.pendingFiles; },
      get lastError() { return owner.lastError; },
      set lastError(value) { owner.lastError = value; },
      get progress() { return owner.progress; },
      set progress(value) { owner.progress = value; },
      setState: (state) => owner.setState(state),
      runCycle: (force, onConfirmationRequired) => owner.runCycle(force, onConfirmationRequired),
      snapshot: () => owner.snapshot(),
      get logger() { return owner.logger; },
      get hasPublicStagedChanges() { return owner.hasPublicStagedChanges; },
      set hasPublicStagedChanges(value) { owner.hasPublicStagedChanges = value; },
      get callbacks() { return owner.callbacks; },
      reconcileMergedRemote: (git, vault, manifestBeforeRemote, previousSharedPluginIds) => owner.reconcileMergedRemote(git, vault, manifestBeforeRemote, previousSharedPluginIds),
      get pendingAssets() { return owner.pendingAssets; },
      get fullAttachmentScanPending() { return owner.fullAttachmentScanPending; },
      set fullAttachmentScanPending(value) { owner.fullAttachmentScanPending = value; },
      get recoveryCommitPending() { return owner.recoveryCommitPending; },
      set recoveryCommitPending(value) { owner.recoveryCommitPending = value; },
      startProgress: (phase, total, step) => owner.startProgress(phase, total, step),
      advanceProgress: (item) => owner.advanceProgress(item),
      get publicRecoveryCheckComplete() { return owner.publicRecoveryCheckComplete; },
      set publicRecoveryCheckComplete(value) { owner.publicRecoveryCheckComplete = value; },
      get recoveryAttachmentCheckComplete() { return owner.recoveryAttachmentCheckComplete; },
      set recoveryAttachmentCheckComplete(value) { owner.recoveryAttachmentCheckComplete = value; }
    });
  }

  /** Fetch only the requested cover or book; browsing never prefetches ebooks. */
  async ensurePublicAsset(path: string): Promise<void> {
    return this.attachments.ensurePublicAsset(path);
  }

  async ensureAttachmentsForFile(file: TFile): Promise<void> {
    return this.attachments.ensureAttachmentsForFile(file);
  }

  async downloadAllAttachments(): Promise<void> {
    return this.attachments.downloadAllAttachments();
  }

  private rememberSettledRemoteAttachmentWrite(path: string, entry: AssetManifestEntry): void {
    this.attachments.rememberSettledRemoteAttachmentWrite(path, entry);
  }

  private isRetryableAttachmentDownloadError(error: unknown): boolean {
    return this.attachments.isRetryableAttachmentDownloadError(error);
  }

  private requiresAttachmentReconciliation(vault: BinaryVault): Promise<boolean> {
    return this.conflict.requiresAttachmentReconciliation(vault);
  }

  private async materializeRemoteAttachments(before: AssetManifest, after: AssetManifest, options: AttachmentMaterializationOptions = {}): Promise<void> {
    return this.attachments.materializeRemoteAttachments(before, after, options);
  }

  async getConflictEditorSession(): Promise<ConflictEditorSession> {
    return this.conflict.getConflictEditorSession();
  }

  async resolveConflicts(resolutions: readonly ConflictResolution[]): Promise<SyncSnapshot> {
    return this.conflict.resolveConflicts(resolutions);
  }

  /** Resume an interrupted pull-first transaction before normal state detection. */
  async recoverPublicSyncTransaction(): Promise<void> {
    return this.conflict.recoverPublicSyncTransaction();
  }

  constructor(private readonly app: App, private readonly settings: () => TeamCoreSettings, private readonly callbacks: SyncCallbacks, logger?: Logger) {
    this.logger = logger ?? new PluginLogger();
    if (settings().privateSyncEnabled) {
      for (const path of settings().privateSyncState.pendingPaths ?? []) this.privatePendingPaths.add(path);
      this.privateFullScanPending = settings().privateSyncState.baselineEstablished !== true || settings().privateSyncState.fullScanPending === true;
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

  /** A private edit, including an unsaved editor change, revokes rollback to a public path. */
  markPrivateMoveEdited(file: TFile): void {
    if (!this.pendingNotePrivatizations.size || !isPrivatePath(file.path)) return;
    for (const move of this.pendingNotePrivatizations.values()) if (move.file === file) move.edited = true;
  }

  markFileChanged(file: TFile): void {
    const path = normalizeVaultPath(file.path);
    if (this.internalManagedWrites.delete(path)) return;
    if (this.internalAssetWrites.delete(path)) return;
    if (this.attachments.consumeSettledRemoteAttachmentWrite(path, file.stat.size)) return;
    if (isPrivatePath(path)) {
      if (!this.internalMarkdownWrites.has(path)) this.markPrivateMoveEdited(file);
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

  markManagedPathChanged(path: string): void {
    const normalized = normalizeVaultPath(path);
    if (!isManagedPath(normalized, this.app.vault.configDir, this.sharedPluginIds)) return;
    if (normalized.endsWith(".md")) this.pendingFiles.add(normalized);
    this.stagePublicEvent(normalized);
  }

  /** Adapter writes (paste and bridge imports) may not generate a Vault event. */
  markAttachmentImported(path: string): void {
    const normalized = normalizeVaultPath(path);
    if (isAssetPath(normalized)) {
      this.pendingAssets.add(normalized);
      this.scheduleSync();
    } else if (isPrivateAssetPath(normalized) && shouldTrackPrivateSyncEvent(this.settings())) {
      this.queuePrivatePaths([this.privateRelativePath(normalized)]);
      this.schedulePrivateSync();
    }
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
      const move = { file, originalPath: previous, edited: false };
      this.pendingNotePrivatizations.set(token, move);
      this.publicStagePersistence = this.runExclusive(() => this.privatizePublicNote(file, previous, moveRevision, move))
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
    if (shouldTrackPrivateSyncEvent(this.settings()) && (isPrivatePath(previous) || isPrivatePath(current))) {
      this.queuePrivatePaths([this.privateRelativePath(isPrivatePath(previous) ? previous : current)]);
      this.schedulePrivateSync();
    }
    if (previous === MANIFEST_PATH) {
      this.fullAttachmentScanPending = true;
      this.stagePublicEvent(MANIFEST_PATH);
      return;
    }
    if (isAssetPath(previous)) {
      this.rememberPendingPublicMove(previous, current);
      this.pendingAssets.add(previous);
      if (isAssetPath(current) || shouldNormalizeMovedAttachment(previous, current, this.app.vault.configDir)) this.pendingAssets.add(current);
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
    if (!isPrivatePath(current)) this.markFileChanged(file);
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

  setPrivateSyncEnabled(enabled: boolean): Promise<void> {
    return this.configurePrivateSync({ privateSyncEnabled: enabled });
  }

  /** Finish transfers and journal writes against their original target before switching. */
  async configurePrivateSync(update: PrivateSettingsUpdate | string): Promise<void> {
    const changed = await this.runExclusive(async () => {
      await this.flushPrivateStatePersistence();
      const previous = this.settings();
      const next = typeof update === "string" ? importPrivateSettings(update, previous) : updatePrivateSettings(previous, update);
      const resetQueue = next.privateSyncState !== previous.privateSyncState;
      if (resetQueue && !samePrivateTarget(previous, next)
        && await this.createVault().exists(this.privateTransactionPath())) {
        throw new Error("私人笔记有未完成的本地事务，请先使用原配置恢复同步，再切换网盘。");
      }
      const fields = { ...privateSettings(next), privateSyncEnabled: next.privateSyncEnabled };
      // Commit the target first. A failed config write leaves the live target
      // and its journal intact, including events arriving during the write.
      await this.callbacks.onPrivateSettings?.({ ...fields, privateSyncTargetId: next.privateSyncState.targetId });
      Object.assign(this.settings(), fields);
      if (!resetQueue) return false;
      this.localCheckGeneration++;
      this.privatePendingPaths.clear();
      this.privateFullScanPending = this.privateSyncDirty = next.privateSyncEnabled;
      await this.persistPrivateSyncState(next.privateSyncState);
      this.callbacks.onSnapshot(this.snapshot());
      return true;
    });
    if (changed) await this.recheckLocalChanges(this.localCheckGeneration);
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
    // Keep the in-flight generation durable until the transfer commits its new baseline.
    void this.persistPrivateSyncState({
      ...current,
      fullScanPending: this.privateFullScanPending || current.fullScanPending,
      pendingPaths: [...new Set([...(current.pendingPaths ?? []), ...this.privatePendingPaths])].sort()
    }).catch(error => this.logger.error("Private sync journal write failed", { error: String(error) }));
  }

  private persistPrivateSyncState(state: PrivateSyncState): Promise<void> {
    this.settings().privateSyncState = state;
    this.privateStatePersistence = this.privateStatePersistence
      .catch(() => undefined)
      .then(() => Promise.resolve(this.callbacks.onPrivateSyncState(state)));
    return this.privateStatePersistence;
  }

  /** Wait until no event has appended a newer private-path journal batch. */
  private async flushPrivateStatePersistence(): Promise<void> {
    while (true) {
      const pending = this.privateStatePersistence;
      try { await pending; }
      catch {
        if (pending === this.privateStatePersistence) await this.persistPrivateSyncState(this.settings().privateSyncState);
      }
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
      if (this.running) return;
      const together = this.settings().privateSyncWithTeam;
      await this.runCycle(true, undefined, together);
      if (this.settings().autoSync && this.settings().privateSyncEnabled && !together) {
        // runPrivateOperation has already recorded the failure and preserved
        // the queued changes. Do not reject an unattended timer callback.
        await this.syncPrivateNotes().catch(() => undefined);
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
    if (this.debounceTimer !== undefined) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = undefined;
    await this.runCycle(true, undefined, true);
  }

  syncPrivateNotes(): Promise<void> {
    return this.runPrivateOperation("同步私人笔记", vault => this.executePrivateNotesSync(vault));
  }

  pullPrivateNotes(overwrite = false): Promise<void> {
    return this.runPrivateOperation("从远端导入私人笔记", async vault => {
      this.recordPrivatePullResult(await this.executePrivateNotesPull(vault, overwrite));
    });
  }

  // A private operation must not run Git recovery, stage public edits or resolve a team conflict.
  private runPrivateOperation<T>(phase: string, operation: (vault: BinaryVault) => Promise<T>): Promise<T> {
    return this.runExclusive(async () => {
      if (!this.settings().privateSyncEnabled) throw new Error("请先在设置中启用“私人笔记多端同步”");
      const { state: previous, error: previousError } = this.beforePrivateFailure ?? { state: this.state, error: this.lastError };
      this.beginSync("private", phase);
      try {
        const result = await operation(this.createVault());
        const preserve = previous === "conflict" || previous === "uninitialized" || previous === "offline" || previous === "error";
        this.lastError = preserve ? previousError : "";
        this.setState(preserve ? previous : this.snapshot().localChangeAreas?.length ? "local-changes" : "synced");
        return result;
      } catch (error) {
        this.progress = undefined;
        const preserve = previous === "conflict" || previous === "offline" || previous === "error";
        this.lastError = preserve ? previousError : error instanceof Error ? error.message : String(error);
        this.setState(preserve ? previous : this.isOffline(error) ? "offline" : "error");
        this.beforePrivateFailure = { state: previous, error: previousError };
        this.logger.error("Private note operation failed", { phase, error: String(error) });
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
      await this.conflict.recoverLocalWorktree(git, vault);
      await this.reconcilePendingPublicMoves(git);
      this.attachments.pruneRemoteAttachmentIssues(await readManifest(vault));
      if (!this.attachments.finishRemoteAttachmentState()) return;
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
          if (entry && !settings.lazyAttachments && (this.pendingAssets.has(path) || settings.pendingDeletionPaths?.includes(path))) addPublic(path, "deleted", true);
        } else if (!entry || entry.size !== stat.size || hashFromAssetPath(path) !== entry.sha256
          || await this.attachments.hashLocalAttachment(vault, path, stat.size) !== entry.sha256) {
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
          && await this.attachments.hashLocalAttachment(vault, fullPath, stat.size) === previous.sha256) continue;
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
    if (enabled && (baseline.fullScanPending !== undefined && baseline.fullScanPending !== this.privateFullScanPending
      || remaining.length !== (baseline.pendingPaths?.length ?? 0) || remaining.some((p, i) => p !== baseline.pendingPaths?.[i]))) {
      await this.persistPrivateSyncState({ ...baseline, fullScanPending: this.privateFullScanPending, pendingPaths: remaining });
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
    if ((change.area === "private") !== isPrivatePath(change.path)) throw new Error("撤销路径与同步区域不符");
    if (change.path === PRIVATE_FOLDER) throw new Error("私人笔记尚未建立同步基线，无法按单文件撤销");
    let result: "restored" | "removed";
    if (change.area === "private") {
      return this.runPrivateOperation("撤销私人笔记更改", async vault => {
        await this.flushPrivateStatePersistence();
        const settings = this.settings();
        const relativePath = this.privateRelativePath(change.path);
        const baselineBeforeUndo = settings.privateSyncState;
        const result = await new PrivateNotesSynchronizer(settings, this.logger, undefined, this.privateTransactionPath())
          .restoreBaselinePath(vault, settings.privateSyncState, relativePath);
        // A later edit can arrive while the restore is being applied.
        if (settings.privateSyncState === baselineBeforeUndo) this.privatePendingPaths.delete(relativePath);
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

  async runCycle(force: boolean, onConfirmationRequired?: () => void, dailySync = false): Promise<void> {
    // A view refresh or local journal check is not itself a synchronization.
    while (this.running && this.activeSyncRunId === undefined) await this.running.catch(() => undefined);
    if (this.running) return this.running;
    if (!force && !this.settings().autoSync) return;
    if (!force && this.debounceTimer !== undefined) return;
    const together = dailySync && !onConfirmationRequired && this.settings().privateSyncEnabled && this.settings().privateSyncWithTeam;
    this.running = this.executeCycle(together, onConfirmationRequired).finally(() => { this.running = undefined; });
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
      await this.attachments.prepareAttachments(new Set(), new Set(), true);
      if (!(await vault.exists(MANIFEST_PATH))) await writeManifest(vault, createEmptyManifest());
      this.startProgress("提交知识库", 1, "commit");
      await git.commit("Initialize vault");
      this.advanceProgress();
      this.startProgress("推送到远端", 1, "push");
      await git.push();
      this.advanceProgress();
      if (this.attachments.finishRemoteAttachmentState()) this.setState(this.privateSyncDirty ? "local-changes" : "synced");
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
      const vault = this.createVault();
      if (!force && await vault.exists(".git")) throw new Error("本机已有 Git 仓库，请先备份并使用“重置本地并重新同步”");
      if (!force && (await listRemoteOverwriteFiles(vault, this.app.vault.configDir)).length) {
        throw new Error("本机已有公共文件，请先备份并使用“重置本地并重新同步”");
      }
      if (force) {
        await this.clearForRemoteClone();
        await this.retirePublicRepositoryState();
      }
      const previousSharedPluginIds = [...this.sharedPluginIds];
      this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
      const git = this.createRepository(vault);
      this.startProgress("拉取远端 Git", 1, "clone");
      await git.clone((event) => this.updateProgress("拉取远端 Git", event.loaded, event.total, event.phase));
      if (!force) await this.retirePublicRepositoryState();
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
      this.lastSyncAt = Date.now();
      if (this.attachments.finishRemoteAttachmentState()) this.setState(this.snapshot().localChangeAreas?.length ? "local-changes" : "synced");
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

  /** Old deletion intents and stash IDs must never apply to a replacement checkout. */
  private async retirePublicRepositoryState(): Promise<void> {
    this.pendingFiles.clear();
    this.pendingAssets.clear();
    this.fullAttachmentScanPending = false;
    this.hasPublicStagedChanges = this.recoveryCommitPending = false;
    this.publicRecoveryCheckComplete = this.recoveryAttachmentCheckComplete = false;
    this.attachments.remoteAttachmentIssues.clear();
    const settings = this.settings();
    const { pendingDeletionPaths, pendingDeletionFolders, pendingPublicMoves, publicSyncTransaction } = settings;
    settings.pendingDeletionPaths = [];
    settings.pendingDeletionFolders = [];
    settings.pendingPublicMoves = [];
    settings.publicSyncTransaction = undefined;
    await Promise.all([
      pendingDeletionPaths?.length && this.callbacks.onPendingDeletionPaths?.([]),
      pendingDeletionFolders?.length && this.callbacks.onPendingDeletionFolders?.([]),
      pendingPublicMoves?.length && this.callbacks.onPendingPublicMoves?.([]),
      publicSyncTransaction && this.callbacks.onPublicSyncTransaction?.(undefined)
    ]);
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
      const settings = { ...this.settings() };
      const git = this.createRepository(vault, settings);
      const attachmentStore = createAttachmentStore(settings, this.logger);
      if (!attachmentStore.enabled()) throw new Error("公共附件对象存储配置不完整，未执行任何删除");

      await assertRemoteAdminPermission(settings, "清空远端测试数据");

      this.startProgress("检查远端清空范围", 2, "scan");
      const remote = await git.remoteInfo();
      this.advanceProgress("Git main");
      const objects = await attachmentStore.listManagedObjects();
      this.advanceProgress(attachmentStore.managedObjectLocation());
      const remoteMainOid = remote.heads[DEFAULT_BRANCH];
      const remoteBranchExists = Boolean(remoteMainOid);

      // Delete Git branch FIRST so server-side pre-receive admin gates abort before any S3 objects are removed.
      if (remoteMainOid) {
        this.startProgress("清空远端 Git", 1, "branch");
        await git.deleteRemoteBranch(remoteMainOid);
        this.advanceProgress(DEFAULT_BRANCH);
      }
      this.startProgress("删除远端附件", Math.max(1, objects.length), "objects");
      await attachmentStore.deleteManagedObjects(objects, key => this.advanceProgress(key));

      await writeManifest(vault, createEmptyManifest());
      if (await vault.exists(".git")) {
        this.startProgress("重置本地 Git", 1, "reset");
        await vault.rmdir(".git", true);
        this.advanceProgress(".git");
      }
      await this.retirePublicRepositoryState();
      this.lastError = "";
      this.lastSyncAt = undefined;
      this.currentAuthor = undefined;
      this.setState("uninitialized");
      return { deletedS3Objects: objects.length, deletedGitBranch: remoteBranchExists };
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
      if (!await git.hasStagedPublicChanges()) return this.conflict.mergeFetchedRemote(git, vault, manifestBeforeRemote);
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
      const reconciliation = await this.conflict.mergeFetchedRemote(git, vault, manifestBeforeRemote, true);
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

  private async executeCycle(together: boolean, onConfirmationRequired?: () => void): Promise<void> {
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
    this.beginSync("cycle", "检查本地更改", together);
    // Consume only the captured generation. Events arriving after this point,
    // including another edit to the same path, remain queued for the next run.
    const pendingNotes = takePendingPaths(this.pendingFiles);
    const pendingAssets = takePendingPaths(this.pendingAssets);
    const forceFullAttachmentScan = this.fullAttachmentScanPending;
    if (forceFullAttachmentScan) this.fullAttachmentScanPending = false;
    const recoveryCommitPending = this.recoveryCommitPending;
    this.recoveryCommitPending = false;
    let prepared = false;
    try {
      const settings = this.settings();
      const vault = this.createVault();
      this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
      const git = this.createRepository(vault, settings);
      if (!(await git.exists())) {
        this.logger.debug("Synchronization cycle stopped: Git is uninitialized", { syncRunId });
        if (together && this.settings().privateSyncWithTeam) {
          await this.executePrivateNotesSync(vault);
        } else this.progress = undefined;
        this.setState("uninitialized");
        return;
      }
      const existingConflicts = await git.conflictedFiles();
      if (existingConflicts.length) {
        this.conflict.enterConflict(existingConflicts, false);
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
        this.conflict.enterConflict(earlyRemote.conflicts);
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
        await this.deferForLocalChanges();
        return;
      }
      const pendingMoves = await this.reconcilePendingPublicMoves(git, syncRunId);
      const reviewedMoves = this.settings().pendingPublicMoves;
      const movedSourcePaths = new Set(pendingMoves.map((move) => normalizeVaultPath(move.from)));
      const manifestForDeletionCheck = await readManifest(vault);
      const stagedPublicChanges = await git.listPublicStagedChanges();
      const deletedManagedPaths = stagedPublicChanges
        .filter((change) => change.status === "deleted")
        .map((change) => change.path);
      const deletedAssetPaths: string[] = [];
      if (!settings.lazyAttachments) {
        const candidates = new Set([...(settings.pendingDeletionPaths ?? []), ...pendingAssets].map(normalizeVaultPath));
        for (const path of candidates) {
          if (isAssetPath(path) && manifestForDeletionCheck.files[path] && !await vault.exists(path)) deletedAssetPaths.push(path);
        }
      }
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
      const handledPaths = new Set([...deletionCandidates, ...movedSourcePaths]);
      const approvedRemovals = deletedAssetPaths.filter(path => handledPaths.has(path));
      const changed = await this.attachments.prepareAttachments(pendingNotes, pendingAssets, forceFullAttachmentScan, approvedRemovals);
      if (changed) await git.stageManagedEventPath(MANIFEST_PATH);
      prepared = true;
      this.logger.debug("Synchronization inputs prepared", { syncRunId, capturedPendingNotes: pendingNotes.size, capturedPendingAssets: pendingAssets.size, attachmentsChanged: changed, forceFullAttachmentScan, recoveryCommitPending });
      await this.discardPendingDeletionPaths([...handledPaths]);
      if (pendingMoves.length && this.settings().pendingPublicMoves === reviewedMoves) {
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
      const initialReconciliation = await this.conflict.mergeFetchedRemote(git, vault, manifestBeforeRemote);
      if (initialReconciliation.deferred) {
        this.logger.debug("Synchronization deferred: local work appeared before merge", { syncRunId, pendingFiles: this.pendingFiles.size, pendingAssets: this.pendingAssets.size, fullAttachmentScanPending: this.fullAttachmentScanPending, recoveryCommitPending: this.recoveryCommitPending });
        await this.deferForLocalChanges();
        return;
      }
      if (initialReconciliation.conflicts.length) {
        this.conflict.enterConflict(initialReconciliation.conflicts);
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
          return this.conflict.mergeFetchedRemote(git, vault, manifestBeforeRetry);
        }
      );
      if (pushResult.deferred) {
        this.logger.debug("Synchronization deferred during push reconciliation", { syncRunId });
        await this.deferForLocalChanges();
        return;
      }
      if (pushResult.conflicts.length) {
        this.conflict.enterConflict(pushResult.conflicts);
        return;
      }
      await this.attachments.collectExpiredAttachmentRetention(vault);
      this.startProgress("更新本地同步状态", 1, "finalize");
      const active = this.app.workspace.getActiveFile();
      this.currentAuthor = undefined;
      if (active && !isPrivatePath(active.path)) {
        try {
          this.currentAuthor = (await git.log(active.path, 1))[0]?.author;
        } catch (error: unknown) {
          this.logger.warn("Could not refresh active note author after sync", { path: active.path, error });
        }
      }
      this.advanceProgress("作者信息");
      if (together && this.settings().privateSyncWithTeam) {
        await this.executePrivateNotesSync(vault);
      }
      this.lastSyncAt = Date.now();
      const queuedChanges = this.hasPublicStagedChanges
        || this.pendingFiles.size > 0
        || this.pendingAssets.size > 0
        || this.fullAttachmentScanPending
        || (this.privateSyncDirty && settings.privateSyncEnabled);
      this.logger.debug("Synchronization cycle completed", { syncRunId, queuedChanges, pendingFiles: this.pendingFiles.size, pendingAssets: this.pendingAssets.size, fullAttachmentScanPending: this.fullAttachmentScanPending, privateSyncDirty: this.privateSyncDirty, finalState: queuedChanges ? "local-changes" : "synced" });
      if (this.attachments.finishRemoteAttachmentState()) {
        this.setState(queuedChanges ? "local-changes" : "synced");
        if (!queuedChanges) this.notifyRestartRequired();
      }
    } catch (error) {
      this.progress = undefined;
      this.lastError = error instanceof Error ? error.message : String(error);
      if (this.isOffline(error)) this.setState("offline");
      else {
        this.setState("error");
        this.callbacks.onNotice(`Oldeng Team Core 同步失败：${this.lastError}`);
      }
      this.logger.error("Synchronization failed", { error: this.lastError });
    } finally {
      if (!prepared) {
        for (const path of pendingNotes) this.pendingFiles.add(path);
        for (const path of pendingAssets) this.pendingAssets.add(path);
        this.fullAttachmentScanPending ||= forceFullAttachmentScan;
        this.recoveryCommitPending ||= recoveryCommitPending;
      }
      if (this.activeSyncRunId === syncRunId) this.activeSyncRunId = previousSyncRunId;
      if (this.debounceTimer === undefined) this.armAutomaticSyncTimer();
    }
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
    const retainedManifest = this.attachments.recordRetiredAttachments(manifestBeforeRemote, manifestAfterRemote, true);
    if (JSON.stringify(retainedManifest) !== JSON.stringify(manifestAfterRemote)) {
      await writeManifest(vault, retainedManifest);
      await git.stageManagedEventPath(MANIFEST_PATH);
      this.hasPublicStagedChanges = true;
      manifestAfterRemote = retainedManifest;
    }
    const attachmentsStartedAt = Date.now();
    if (this.settings().lazyAttachments) {
      const active = this.app.workspace.getActiveFile();
      if (active?.extension === "md" && !isPrivatePath(active.path)) await this.attachments.ensureActiveNoteAttachments(active);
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
      result = await new PrivateNotesSynchronizer(settings, this.logger, undefined, this.privateTransactionPath(), this.callbacks.reading).sync(vault, runState, (current, total, path) => {
        this.updateProgress("同步私人笔记", current, total, path);
      }, fullScanForRun);
    } catch (error) {
      for (const path of pendingForRun) this.privatePendingPaths.add(path);
      this.privateFullScanPending ||= fullScanForRun;
      this.privateSyncDirty = this.privatePendingPaths.size > 0 || this.privateFullScanPending;
      await this.persistPrivateSyncState({ ...runState, fullScanPending: this.privateFullScanPending, pendingPaths: [...this.privatePendingPaths].sort() });
      throw error;
    }
    this.privateSyncDirty = this.privatePendingPaths.size > 0 || this.privateFullScanPending;
    await this.persistPrivateSyncState({ ...result.state, fullScanPending: this.privateFullScanPending, pendingPaths: [...this.privatePendingPaths].sort() });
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
    const fullScanBeforePull = this.privateFullScanPending;
    this.privateFullScanPending = false;
    let result: PrivateSyncResult;
    try {
      result = await new PrivateNotesSynchronizer(settings, this.logger, undefined, this.privateTransactionPath(), this.callbacks.reading).pull(
        vault,
        settings.privateSyncState,
        (current, total, path) => this.updateProgress("从远端导入私人笔记", current, total, path),
        overwriteLocal
      );
    } catch (error) {
      for (const path of pendingBeforePull) this.privatePendingPaths.add(path);
      this.privateFullScanPending ||= fullScanBeforePull;
      this.privateSyncDirty = this.privateFullScanPending || this.privatePendingPaths.size > 0;
      await this.persistPrivateSyncState({ ...settings.privateSyncState, fullScanPending: this.privateFullScanPending, pendingPaths: [...this.privatePendingPaths].sort() });
      throw error;
    }
    // Pull scanned the complete tree. Only preserved edits and newer events remain.
    for (const path of result.state.pendingPaths ?? []) this.privatePendingPaths.add(path);
    this.privateSyncDirty = this.privateFullScanPending || this.privatePendingPaths.size > 0;
    await this.persistPrivateSyncState({ ...result.state, fullScanPending: this.privateFullScanPending, pendingPaths: [...this.privatePendingPaths].sort() });
    this.logger.debug("Private note remote pull completed", { downloaded: result.downloaded, deletedLocal: result.deletedLocal, preservedLocal: result.preservedLocal, overwriteLocal });
    return result;
  }

  /** A safe import must keep retained local data visible until the user syncs or resets it. */
  private recordPrivatePullResult(result: PrivateSyncResult): void {
    if (result.preservedLocal) {
      this.callbacks.onNotice(`已保留 ${result.preservedLocal} 个本地私人笔记改动。本次导入未向个人网盘推送这些改动。`);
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
    if (this.settings().pendingPublicMoves !== recorded) return [];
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

  private async deferForLocalChanges(): Promise<void> {
    this.progress = undefined;
    this.lastError = "";
    this.logger.debug("Synchronization deferred; refreshing authoritative state", { syncRunId: this.activeSyncRunId, pendingFiles: this.pendingFiles.size, pendingAssets: this.pendingAssets.size, privateSyncDirty: this.privateSyncDirty });
    // Do not publish the intermediate state before the authoritative Git read.
    // A no-op/deferred cycle must settle directly on "synced"; otherwise the
    // status bar can remain stuck at "待同步" until the next plugin reload.
    await this.refreshState();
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
      this.markAttachmentImported(targetPath);
    }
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
        if (await this.removeTransferredAttachment(source, attachment, "Unable to remove published private attachment")) removedSources.add(attachment.sourcePath);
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
      if (plan) await this.restoreMigrationSources(vault, plan, removedSources);
      if (!this.isStableNoteMove(file, currentPath, moveRevision)) throw new Error(`${reason}；笔记位置已变化，请检查当前笔记位置`);
      if (noteUpdated && plan) await this.undoMigrationLinks(currentFile, currentPath, moveRevision, plan.markdown, originalMarkdown);
      for (const targetPath of createdTargets.reverse()) {
        await this.discardTransferredAttachment(targetPath).catch(() => undefined);
      }
      let rolledBack = false;
      if (!(await vault.exists(originalPath)) && this.isStableNoteMove(file, currentPath, moveRevision)) {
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

  private async privatizePublicNote(file: TFile, originalPath: string, moveRevision: number, move: { edited: boolean }): Promise<void> {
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
        if (stat?.type !== "file" || stat.size !== entry.size || await this.attachments.hashLocalAttachment(vault, path, stat.size) !== entry.sha256) targets.add(path);
      }
      if (targets.size) {
        await this.materializeRemoteAttachments(createEmptyManifest(), manifest, { targetPaths: targets, verifyLocalBytes: true });
        for (const path of targets) {
          const issue = this.attachments.remoteAttachmentIssues.get(path);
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
        if (await this.removeTransferredAttachment(source, attachment, "Unable to remove privatized public attachment")) removedSources.add(attachment.sourcePath);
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
      if (plan) await this.restoreMigrationSources(vault, plan, removedSources);
      const stable = this.isStableNoteMove(file, currentPath, moveRevision);
      if (!stable) throw new Error(`${reason}；笔记位置已变化，请检查当前笔记位置`);
      if (move.edited || await this.app.vault.read(currentFile) !== (noteUpdated ? plan?.markdown : originalMarkdown)) {
        throw new Error(`${reason}；已保留私人区中的编辑，未移回公共区`);
      }
      if (noteUpdated && plan) await this.undoMigrationLinks(currentFile, currentPath, moveRevision, plan.markdown, originalMarkdown);
      for (const targetPath of createdTargets.reverse()) {
        await this.discardTransferredAttachment(targetPath).catch(() => undefined);
      }
      let rolledBack = false;
      if (!(await vault.exists(originalPath)) && await this.app.vault.read(currentFile) === originalMarkdown
        && !move.edited && this.isStableNoteMove(file, currentPath, moveRevision)) {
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

  private async undoMigrationLinks(file: TFile, path: string, revision: number, expected: string, original: string): Promise<void> {
    this.internalMarkdownWrites.add(path);
    try {
      await this.app.vault.process(file, current => {
        this.assertStableNoteMove(file, path, revision);
        if (current !== expected) throw new Error("笔记在附件迁移期间被编辑，已保留新内容，请检查附件链接");
        return original;
      });
    } finally {
      this.internalMarkdownWrites.delete(path);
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

  /** Do not discard the destination when restoring the original bytes failed. */
  private async restoreMigrationSources(vault: BinaryVault, plan: PrivateDraftPublicationPlan, removed: ReadonlySet<string>): Promise<void> {
    for (const { sourcePath, data } of plan.attachments) {
      if (!removed.has(sourcePath)) continue;
      if (!await vault.exists(sourcePath)) await this.createTransferredAttachment(sourcePath, data);
      if (await sha256VaultFile(vault, sourcePath, data.byteLength) !== await sha256Hex(data)) {
        throw new Error(`原附件路径已被其他内容占用，已保留迁移副本：${sourcePath}`);
      }
    }
  }

  /** Removes a failed migration target without queuing a synthetic sync event. */
  private async discardTransferredAttachment(path: string): Promise<void> {
    const vault = this.createVault();
    const stat = await vault.stat(path);
    const hash = hashFromAssetPath(path) ?? legacyHashFromAssetPath(path);
    if (!hash || stat?.type !== "file" || await sha256VaultFile(vault, path, stat.size) !== hash) return;
    this.internalAssetWrites.add(path);
    try {
      const target = this.app.vault.getAbstractFileByPath(path);
      if (target instanceof TFile) await this.app.fileManager.trashFile(target);
      else if (!target && (await vault.stat(path))?.type === "file") await vault.remove(path);
    } finally {
      this.internalAssetWrites.delete(path);
    }
  }

  private async removeTransferredAttachment(file: TFile, attachment: PrivateDraftAttachmentPlan, warning: string): Promise<boolean> {
    const { sourcePath: path, targetPath, data } = attachment;
    const vault = this.createVault();
    const hash = await sha256Hex(data);
    if (await sha256VaultFile(vault, targetPath, data.byteLength) !== hash || await sha256VaultFile(vault, path, data.byteLength) !== hash
      || file.path !== path || this.app.vault.getAbstractFileByPath(path) !== file) throw new Error(`附件在迁移期间已变化：${path}`);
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

  private async rewriteLinksForRenames(renames: ReadonlyMap<string, string>): Promise<boolean> {
    if (!renames.size) return false;
    const git = this.createRepository();
    const markdownFiles = this.app.vault.getMarkdownFiles().filter(file => isManagedPath(file.path, this.app.vault.configDir, this.sharedPluginIds));
    this.startProgress("更新附件链接", markdownFiles.length, "links");
    let changed = false;
    for (const file of markdownFiles) {
      const source = file.path;
      if (!isManagedPath(source, this.app.vault.configDir, this.sharedPluginIds)) continue;
      const original = await this.app.vault.read(file);
      if (file.path !== source) continue;
      let updated = original;
      for (const [oldPath, newPath] of renames) updated = rewriteAssetReferences(updated, file.path, oldPath, newPath);
      if (updated !== original) {
        const path = normalizeVaultPath(file.path);
        this.internalMarkdownWrites.add(path);
        try {
          await this.app.vault.process(file, current => {
            if (file.path !== source || current !== original) throw new Error(`笔记在更新附件链接时已变化：${source}`);
            return updated;
          });
          // The internal write suppresses the ordinary Vault staging event.
          if (file.path === source) await git.stageManagedEventPath(source);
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

  private beginSync(operation: SyncOperation, phase: string, joint = false): void {
    this.timeline = new SyncTimeline(operation, joint);
    if (operation === "cycle") this.timeline.enter("scan");
    this.progress = { phase, current: 0, total: 1, overallPercent: 0 };
    this.setState("syncing");
  }

  private setState(state: SyncState): void {
    this.beforePrivateFailure = undefined;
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
