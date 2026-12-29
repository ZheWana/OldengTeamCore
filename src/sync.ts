import { FileSystemAdapter, TFile, TFolder, type App, type Editor } from "obsidian";
import { currentAuthorName, isAuthorableFilePath, newNoteText, withDocumentAuthors } from "./file-authors";
import { AGENTS_RULES_PATH, MANIFEST_PATH, DEFAULT_BRANCH, PRIVATE_FOLDER } from "./constants";
import { ensureAgentsGuide, readTeamAgentsRules, writeTeamAgentsRules } from "./agents-guide";
import { createDesktopHookChmod, ensureGitCliGuardHooks } from "./git-guard";
import { sha256Hex } from "./crypto";
import { assertPrivateRootCanBeCreated, importPrivateSettings, privateSettings, samePrivateTarget, updatePrivateSettings, type PrivateSettingsUpdate } from "./config";
import { SyncTimeline, type SyncOperation, type SyncStep } from "./sync-progress";
import { GitRepository, type ConflictEditorSession, type ConflictResolution, type PublicWorktreeChange } from "./git";
import { assertRemoteAdminPermission } from "./inbox-pull";
import { PluginLogger } from "./logger";
import { createEmptyManifest, parseAssetManifest, readManifest, updateManifestEntry, writeManifest } from "./manifest";
import { createAttachmentStore } from "./attachment-store";
import { downloadRoot, matchesFile, publicationHolds, publishNew, recoverInstalls } from "./attachment-install";
import { AttachmentCache } from "./attachment-cache";
import { publicStoreId } from "./attachment-transfers";
import type { DownloadProgress } from "./attachment-transfer-machine";
import { privateFileStat, PrivateNotesSynchronizer, type PrivateSyncResult } from "./private-sync";
import { hasPersonalReading, ledgerName, readingDocument, rewriteEbookBinding } from "./reading-markdown";
import { parseBookCard } from "./book-index";
import type { AssetManifest, AssetManifestEntry, LocalChangeItem, LocalChangeSnapshot, LocalChangeStatus, Logger, PendingPublicMove, PrivateSyncState, PublicSyncTransaction, SyncProgress, SyncSnapshot, SyncState, TeamCoreSettings } from "./types";
import { collectManifestAttachmentReferences, collectMarkdownReferences, createVaultAdapter, ensureAssetsExcluded, hashFromAssetPath, isAssetPath, isManagedPath, isPrivateAssetPath, isPrivatePath, isTrashPath, legacyHashFromAssetPath, listRemoteOverwriteFiles, normalizeVaultPath, pastedImageExtension, pastedImageTargetPath, planFastRemoteReset, pruneEmptyManagedFolders, repairMovedAttachmentLinks, rewriteAssetReferences, sha256VaultFile, type BinaryVault } from "./vault";
import { applySharedPluginState as applySharedPluginStateToVault, isCommunityPluginStatePath, isPotentialPluginPath, readCommunityPluginIds, readSharedPluginIds, readSharedPluginState, SHARED_PLUGIN_STATE_PATH, writeSharedPluginIds, writeSharedPluginState } from "./shared-plugins";
import { classifyPrivateLocalChange, classifyPublicFolderDeletionPaths, classifyPublicLocalChange, groupRemoteDeletionPaths, isPublicPluginConfigurationPath, mergePendingPublicMove, pushWithNonFastForwardRetry, runWithConcurrency, shouldCommitManagedChanges, shouldMaterializeRemoteAttachment, shouldNormalizeMovedAttachment, shouldProtectMismatchedLocalAttachment, shouldPublishPrivateDraftRename, shouldTrackPrivateSyncEvent, shouldTrackVaultEvent, takePendingPaths, type PublicFolderDeletionPaths, type RemoteDeletionDecision, type RemoteDeletionGroups, type RemoteReconciliationResult } from "./sync-policy";
import { planPrivateDraftPublication, planPublicNotePrivatization, type MarkdownSnapshot, type PrivateDraftAttachmentPlan, type PrivateDraftPublicationPlan } from "./attachment-planner";
import type { SyncCallbacks } from "./sync-callbacks";
import { SyncAttachments, type AttachmentMaterializationOptions } from "./sync-attachments";
import { SyncConflict } from "./sync-conflict";
import { INVALID_CHECKPOINT, SyncMachine, SyncQueue, type CycleCommand, type PrivateCommand, type SyncCommand, type SyncOutcome } from "./sync-machine";
import { VersionGateError } from "./version-policy";
import { readSharedPluginDocument, writeSharedPluginManifestV2, serializeSharedPluginDocument, parseSharedPluginDocument } from "./shared-plugins";
import { uniqueAssetRenames } from "./manifest";
import { createEmptySharedPluginManifestV2, createSharedPluginObjectStore, publishPluginToManifestV2, syncSharedPluginsV2FromRemote, type SharedPluginManifestV2 } from "./shared-plugins-v2";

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

function syncTiming(logger: Logger, operation: string) {
  const start = performance.now();
  let last = start;
  const stagesMs: Record<string, number> = {};
  return {
    mark: (stage: string) => {
      const now = performance.now();
      stagesMs[stage] = Math.round(now - last);
      last = now;
    },
    finish() {
      logger.debug("Synchronization timings", { operation, totalMs: Math.round(performance.now() - start), stagesMs });
    }
  };
}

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
  private readonly machine = new SyncMachine();
  private readonly queue = new SyncQueue();
  /** Freeze network endpoints for the entire run, even while a settings form is being edited. */
  private publicTarget?: TeamCoreSettings;
  private stopped = false;
  private get state(): SyncState { return this.snapshot().state; }
  private pendingFiles = new Set<string>();
  private pendingAssets = new Set<string>();
  /** Cached result of the durable HEAD ↔ index public-change journal. */
  private hasPublicStagedChanges = false;
  private unpublishedCommits = false;
  /** Last event write for callers that need a stable local view. */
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
  /** Exact public paths written by a Team Core Git transaction, not user edits. */
  private internalManagedWrites = new Set<string>();
  private internalDraftNoteMoves = new Set<string>();
  private readonly materializedNotes = new Set<string>();
  private readonly publicationRequests = new WeakMap<TFile, {target:string; authors:string[]; done?:Promise<void>}>();
  private fileMoveRevisions = new WeakMap<TFile, number>();
  private pendingDraftPublications = new Map<symbol, { file: TFile; originalPath: string }>();
  private pendingNotePrivatizations = new Map<symbol, { file: TFile; originalPath: string; edited: boolean }>();
  private internalCommunityPluginWriteDepth = 0;
  /** One recurring quiet-window timer for public and private automatic sync. */
  private debounceTimer: number | undefined;
  private lastSyncAt: number | undefined;
  private publicHead?: string;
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
  private readonly failedStaging = new Set<string>();
  private sharedPluginPollTimer: number | undefined;
  private sharedPluginFingerprint: string | undefined;
  private sharedPluginPollCount = 0;
  private manualRequests = 0;
  /** Invalidates outstanding asynchronous poll passes after restart/unload. */
  private sharedPluginPollGeneration = 0;
  private get activeSyncRunId(): number | undefined { return this.machine.run?.id; }
  readonly logger: Logger;

  private readonly attachments = SyncCoordinator.createSyncAttachments(this);
  readonly attachmentCache = new AttachmentCache({
    settings: () => this.settings(), vault: () => this.createVault(), logger: () => this.logger,
    root: () => downloadRoot(this.app.vault.configDir),
    transfers: this.attachments.transfers, writing: this.internalAssetWrites,
    exclusive: operation => this.runExclusive(() => { this.assertPublicReady(); return operation(); }),
    repository: () => this.createRepository(), ensure: path => this.ensurePublicAsset(path),
    busy: path => this.stopped || this.pendingAssets.has(path) || !!this.settings().pendingDeletionPaths?.includes(path)
      || this.pendingDraftPublications.size > 0 || this.pendingNotePrivatizations.size > 0
      || this.isAttachmentOpen(path)
  });

  private isAttachmentOpen(path: string): boolean {
    let open = false;
    this.app.workspace.iterateAllLeaves(leaf => {
      const state = leaf.getViewState().state;
      if (state?.file === path || state?.path === path || ("file" in leaf.view && (leaf.view.file as TFile | null)?.path === path)) {
        open = true;
        return true;
      }
      return false;
    });
    return open;
  }

  attachmentStatus() { return this.attachments.status(); }
  repairAttachment(path: string): Promise<void> { return this.attachments.repair(path); }
  controlDownloads(action: "pause" | "resume" | "cancel"): void { this.attachments.control(action); }

  private static createSyncAttachments(owner: SyncCoordinator): SyncAttachments {
    return new SyncAttachments({
      get logger() { return owner.logger; },
      createVault: () => owner.createVault(),
      settings: () => owner.publicTarget ?? owner.settings(),
      currentSettings: () => owner.settings(),
      pending: path => owner.pendingAssets.has(path) || !!owner.settings().pendingDeletionPaths?.includes(path),
      get app() { return owner.app; },
      startProgress: (phase, total, step) => owner.startProgress(phase, total, step),
      advanceProgress: (item) => owner.advanceProgress(item),
      get internalAssetWrites() { return owner.internalAssetWrites; },
      materialized: path => owner.attachmentCache.materialized(path),
      rewriteLinksForRenames: (renames) => owner.rewriteLinksForRenames(renames),
      createRepository: (vault, settings, sharedPluginIds) => owner.createRepository(vault, settings, sharedPluginIds),
      get hasPublicStagedChanges() { return owner.hasPublicStagedChanges; },
      set hasPublicStagedChanges(value) { owner.hasPublicStagedChanges = value; },
      runExclusive: (operation) => {
        const target = { ...owner.settings() };
        return owner.runExclusive(async () => {
          owner.assertPublicReady();
          owner.assertPublicTarget(target);
          owner.publicTarget = target;
          try { return await operation(); }
          finally { owner.publicTarget = undefined; }
        });
      },
      get progress() { return owner.progress; },
      endPreview: () => { if (!owner.machine.run) { owner.progress = undefined; owner.emitSnapshot(); } },
      updateProgress: (phase, current, total, item) => owner.updateProgress(phase, current, total, item),
      isOffline: (error) => owner.isOffline(error)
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
      createPublicSyncTransaction: baseOid => owner.createPublicSyncTransaction(baseOid),
      applySharedPluginState: (vault) => owner.applySharedPluginState(vault),
      recordSharedPluginChange: (before, after, enabledStateChanged) => owner.recordSharedPluginChange(before, after, enabledStateChanged),
      get pendingFiles() { return owner.pendingFiles; },
      get logger() { return owner.logger; },
      get hasPublicStagedChanges() { return owner.hasPublicStagedChanges; },
      set hasPublicStagedChanges(value) { owner.hasPublicStagedChanges = value; },
      get callbacks() { return owner.callbacks; },
      reconcileMergedRemote: (git, vault, manifestBeforeRemote, previousSharedPluginIds) => owner.reconcileMergedRemote(git, vault, manifestBeforeRemote, previousSharedPluginIds),
      get pendingAssets() { return owner.pendingAssets; },
      get fullAttachmentScanPending() { return owner.fullAttachmentScanPending; },
      set fullAttachmentScanPending(value) { owner.fullAttachmentScanPending = value; },
      get recoveryCommitPending() { return owner.failedStaging.size > 0; },
      startProgress: (phase, total, step) => owner.startProgress(phase, total, step),
      advanceProgress: (item) => owner.advanceProgress(item),
      get publicRecoveryCheckComplete() { return owner.publicRecoveryCheckComplete; },
      set publicRecoveryCheckComplete(value) { owner.publicRecoveryCheckComplete = value; },
      get recoveryAttachmentCheckComplete() { return owner.recoveryAttachmentCheckComplete; },
      set recoveryAttachmentCheckComplete(value) { owner.recoveryAttachmentCheckComplete = value; }
    });
  }

  /** Fetch only the requested cover or book; browsing never prefetches ebooks. */
  async ensurePublicAsset(path: string, signal?: AbortSignal, cover = false, onProgress?: DownloadProgress): Promise<void> {
    return this.attachments.ensurePublicAsset(path, signal, cover, onProgress);
  }

  async ensureAttachmentsForFile(file: TFile): Promise<void> {
    return this.attachments.ensureAttachmentsForFile(file);
  }

  async downloadAllAttachments(): Promise<void> {
    return this.attachments.downloadAll();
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
    const target = { ...this.settings() };
    return this.runExclusive(async () => {
      await this.runCommand("resolve", async () => {
        this.assertPublicTarget(target);
        const replay = this.settings().publicSyncTransaction?.phase === "conflict";
        await this.conflict.resolveConflicts(resolutions);
        if (!replay) this.unpublishedCommits = true;
      });
      await this.executeCycle("public-sync", undefined, target);
      return this.snapshot();
    });
  }

  /** Resume an interrupted pull-first transaction before normal state detection. */
  async recoverPublicSyncTransaction(): Promise<void> {
    return this.runExclusive(() => this.recoverCheckpoint());
  }

  private async recoverCheckpoint(reconcile = false): Promise<void> {
    if (!this.hasPublicCheckpoint()) return;
    await this.runCommand("recover", async (_id, settle) => {
      await this.conflict.recoverPublicSyncTransaction();
      const remaining = this.settings().publicSyncTransaction;
      if (remaining?.phase === "conflict") return settle({ state: "conflict", message: "待解决的 Git 冲突" });
      if (remaining) throw new Error("公共仓库不可用，已保留未完成同步事务");
      this.publicRecoveryCheckComplete = false;
      if (reconcile) {
        const vault = this.createVault();
        const git = this.createRepository(vault);
        await this.conflict.recoverLocalWorktree(git, vault);
        this.unpublishedCommits = await git.hasUnpublishedCommits();
      }
    });
  }

  constructor(private readonly app: App, private readonly settings: () => TeamCoreSettings, private readonly callbacks: SyncCallbacks, logger?: Logger) {
    this.logger = logger ?? new PluginLogger();
    if (callbacks.reading?.markdown) callbacks.reading.markdown.journal=async items=>{
      if (settings().privateSyncState.unavailable) throw new Error("私人同步记录不可用，已保留旧阅读记录");
      const state=settings().privateSyncState;
      const retirements=new Map(state.readingRetirements?.map(item=>[item.path,item]));
      const paths=items.map(item=>this.privateRelativePath(item.path));
      items.forEach((item,i)=>retirements.set(paths[i],{...item,path:paths[i]}));
      const migrating:PrivateSyncState={...state,readingMigrationPending:true,readingRetirements:[...retirements.values()]};
      if (!settings().privateSyncEnabled) {
        if (state.baselineEstablished) await this.persistPrivateSyncState({...migrating,fullScanPending:true});
        return;
      }
      settings().privateSyncState=migrating;
      this.queuePrivatePaths([ledgerName,...paths]);
      await this.flushPrivateStatePersistence();
    };
    if (settings().privateSyncEnabled) {
      for (const path of settings().privateSyncState.pendingPaths ?? []) this.privatePendingPaths.add(path);
      this.privateFullScanPending = settings().privateSyncState.baselineEstablished !== true || settings().privateSyncState.fullScanPending === true;
      this.privateSyncDirty = this.privatePendingPaths.size > 0 || this.privateFullScanPending;
    }
  }

  private createVault(): BinaryVault {
    const vault = createVaultAdapter(this.app.vault.adapter);
    // Obsidian may deliver adapter events after the transaction has settled.
    // Keep provenance until the matching create/delete, not a timer.
    const mark = (path:string) => {
      if (path.endsWith('.md') && isAuthorableFilePath(path)) this.materializedNotes.add(normalizeVaultPath(path));
    };
    return {...vault,
      write: (path, bytes) => { mark(path); return vault.write(path, bytes); },
      rename: (from, to) => { mark(to); return vault.rename(from, to); }
    };
  }

  private createRepository(vault: BinaryVault = this.createVault(), settings: TeamCoreSettings = this.settings(), sharedPluginIds: readonly string[] = this.sharedPluginIds): GitRepository {
    return new GitRepository(vault, settings, this.logger, this.app.vault.configDir, sharedPluginIds);
  }

  start(): void {
    this.stopped = false;
    this.attachments.refreshTarget();
    // Persisting event journals calls start() too. Keep the local check alive
    // across settings saves, including saves made by the check itself.
    this.clearSyncTimers();
    const settings = this.settings();
    const pollGeneration = ++this.sharedPluginPollGeneration;
    void this.pollSharedPluginChanges(true, pollGeneration);
    this.sharedPluginPollTimer = window.setInterval(() => void this.pollSharedPluginChanges(false, pollGeneration), SHARED_PLUGIN_POLL_INTERVAL_MS);
    if (settings.autoSync) this.armAutomaticSyncTimer();
  }

  stop(): void {
    this.stopped = true;
    this.attachments.control("cancel");
    this.attachments.transfers.reset();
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
  private async pollSharedPluginChanges(forceContentCheck: boolean, generation: number): Promise<void> {
    // A manual cycle stages these folders itself. Yield even when this poll
    // got its FIFO slot first. An unset fingerprint forces the next tick to
    // check content if the manual request exits before it reaches staging.
    const shouldYield = () => generation !== this.sharedPluginPollGeneration || this.manualRequests > 0;
    if (shouldYield()) return;
    try {
      const outcome = await this.runExclusive(async () => {
        if (shouldYield() || this.hasPublicCheckpoint()) return undefined;
        const vault = this.createVault();
        this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
        if (!this.sharedPluginIds.length || shouldYield() || !await this.legacyPublisher()) return undefined;
        const git = this.createRepository(vault);
        if (!(await git.exists())) return { detected: false, hasChanges: false };

        // Ordinary ticks read only path, size and mtime under explicitly
        // shared plugin folders.  A bounded full content check covers
        // adapters with coarse timestamps or same-size rewrites.
        if (shouldYield()) return undefined;
        const fingerprint = await git.sharedPluginWorktreeFingerprint();
        if (shouldYield()) return undefined;
        this.sharedPluginPollCount += 1;
        const contentCheckRequired = forceContentCheck
          || this.sharedPluginFingerprint === undefined
          || this.sharedPluginPollCount % SHARED_PLUGIN_FORCE_CONTENT_CHECK_EVERY === 0;
        if (!contentCheckRequired && fingerprint === this.sharedPluginFingerprint) {
          return { detected: false, hasChanges: this.hasPublicStagedChanges };
        }

        if (shouldYield()) return undefined;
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
      if (outcome.hasChanges && this.canReconcileLocalChanges()) this.emitSnapshot();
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

  markFileCreated(file:TFile, readingWrite = false): void {
    const path = normalizeVaultPath(file.path);
    const internal = this.materializedNotes.delete(path);
    if (!internal && isAuthorableFilePath(path) && !this.machine.run && !this.stopped && !this.hasPublicCheckpoint()
        && !this.internalManagedWrites.has(path) && !this.internalMarkdownWrites.has(path)) {
      const author = currentAuthorName(this.settings());
      if (author) void this.runExclusive(async () => {
        const current = () => !this.stopped && !this.hasPublicCheckpoint() && !this.materializedNotes.has(path)
          && file.path === path && this.app.vault.getAbstractFileByPath(path) === file && currentAuthorName(this.settings()) === author;
        if (!current()) return;
        const vault = this.createVault();
        const git = this.createRepository(vault);
        if (await git.exists() && !await git.isNewWorktreeNote(path)) return;
        const before = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await vault.read(path));
        const after = newNoteText(path,before,author);
        if (before === after || !current()) return;
        await this.app.vault.process(file, text => {
          if (!current() || (text !== before && text !== before.replace(/^\uFEFF/,''))) throw new Error('笔记已变化，已保留原文');
          return after;
        });
      }).catch((error: unknown) => this.logger.warn("未自动填写新笔记作者", { path, error }));
    }
    this.markFileChanged(file,readingWrite);
  }

  markFileChanged(file: TFile, readingWrite = false): void {
    const path = normalizeVaultPath(file.path);
    if (this.internalManagedWrites.delete(path)) return;
    if (this.internalAssetWrites.delete(path)) return;
    this.attachments.transfers.changed(path);
    if (this.attachments.consumeSettledRemoteAttachmentWrite(path, file.stat.size)) {
      void this.attachments.checkDelayedWrite(path, file.stat.size).then(matches => {
        if (!matches && !this.stopped) { this.pendingAssets.add(path); this.scheduleSync(); }
      });
      return;
    }
    if (isPrivatePath(path)) {
      if (!this.internalMarkdownWrites.has(path)) this.markPrivateMoveEdited(file);
      if (!shouldTrackPrivateSyncEvent(this.settings())) return;
      const relative = this.privateRelativePath(path);
      if (readingWrite) {
        // A page turn belongs to the next normal sync. Invalidate a running
        // inspection but don't re-arm auto-sync or rewrite a queued journal.
        this.localCheckGeneration++;
        if (!this.privatePendingPaths.has(relative)) this.queuePrivatePaths([relative]);
        return;
      }
      this.queuePrivatePaths([relative]);
      this.schedulePrivateSync();
      return;
    }
    if (isCommunityPluginStatePath(path, this.app.vault.configDir)) {
      if (this.internalCommunityPluginWriteDepth > 0 || !this.sharedPluginIds.length) return;
      this.stagePublicEvent(SHARED_PLUGIN_STATE_PATH);
      return;
    }
    // Attachments are managed through S3 rather than Git, but their Vault
    // events still need to enter the attachment preparation queue.
    if (!shouldTrackVaultEvent(path, this.app.vault.configDir, this.sharedPluginIds)) return;
    if (isAssetPath(path)) {
      this.pendingAssets.add(path);
      if (this.attachmentCache.isEvicted(path)) void this.runExclusive(async () => {
        if (await this.createVault().exists(path)) await this.attachmentCache.materialized(path);
      }).catch(() => this.logger.warn("Could not clear local cache marker"));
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
    this.materializedNotes.delete(path);
    this.attachments.transfers.changed(path);
    if (this.internalManagedWrites.delete(path)) return;
    // In on-demand (lazyAttachments) mode, local assets/ is a disposable cache.
    // Missing or locally cleared cache files must never be treated as team-wide deletions.
    if (isAssetPath(path) && (this.settings().lazyAttachments || this.attachmentCache.isEvicted(path))) return;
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
      if (this.hasPublicCheckpoint()) {
        this.publicRecoveryCheckComplete = false;
        this.pendingFiles.add(normalized);
        return false;
      }
      try {
        const vault = this.createVault();
        this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
        const git = this.createRepository(vault);
        if (!(await git.exists())) return false;
        await git.stageManagedEventPath(normalized);
        this.hasPublicStagedChanges = await git.hasStagedPublicChanges();
        this.failedStaging.delete(normalized);
      } catch (error) {
        // Record the failure inside the queue, before an already queued sync
        // can conclude that a clean index means this edit was published.
        this.failedStaging.add(normalized);
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error("Immediate public staging failed", { path: normalized, error: message });
        this.callbacks.onNotice(`无法记录本地公共修改：${message}`);
      }
      if (this.canReconcileLocalChanges()) this.emitSnapshot();
      return true;
    }).then(() => this.scheduleSync());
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

  async publishFromBridge(file:TFile, target:string, authors:string[]):Promise<void> {
    this.assertPublicReady();
    if (this.publicTarget || this.publicationRequests.has(file)) throw new Error('正在同步或发布，请稍后重试');
    const request:{target:string;authors:string[];done?:Promise<void>} = {target,authors};
    this.publicationRequests.set(file,request);
    try {
      await this.app.fileManager.renameFile(file,target);
      if (!request.done) throw new Error('未收到草稿发布事件，请检查笔记位置');
      await request.done;
      if (file.path !== target) throw new Error('草稿位置已变化，请核对发布结果');
    } finally { this.publicationRequests.delete(file); }
  }

  markFileRenamed(file: TFile, oldPath: string): void {
    const previous = normalizeVaultPath(oldPath);
    const current = normalizeVaultPath(file.path);
    this.materializedNotes.delete(previous);
    const internalDestination = this.materializedNotes.delete(current);
    if (this.internalManagedWrites.has(previous) || this.internalManagedWrites.has(current)) {
      this.internalManagedWrites.delete(previous);
      this.internalManagedWrites.delete(current);
      return;
    }
    if (this.internalDraftNoteMoves.has(previous) || this.internalDraftNoteMoves.has(current)) {
      this.internalDraftNoteMoves.delete(previous);
      this.internalDraftNoteMoves.delete(current);
      return;
    }
    const moveRevision = (this.fileMoveRevisions.get(file) ?? 0) + 1;
    this.fileMoveRevisions.set(file, moveRevision);
    if (this.internalAssetWrites.has(previous) || this.internalAssetWrites.has(current)) {
      this.internalAssetWrites.delete(previous);
      this.internalAssetWrites.delete(current);
      return;
    }
    this.attachments.transfers.changed(previous);
    this.attachments.transfers.changed(current);
    if (/\.(epub|pdf)$/i.test(previous) && /\.(epub|pdf)$/i.test(current)) {
      void this.callbacks.reading?.recordEbookRenames(new Map([[previous,current]])).catch(error => this.logger.warn("未能保存阅读记录改名映射", error));
    }
    if (isPrivatePath(previous) && isPrivatePath(current)) {
      if (!shouldTrackPrivateSyncEvent(this.settings())) return;
      this.queuePrivatePaths([this.privateRelativePath(previous), this.privateRelativePath(current)]);
      this.schedulePrivateSync();
      return;
    }
    if (shouldPublishPrivateDraftRename(previous, current, file.extension, this.app.vault.configDir, this.sharedPluginIds)) {
      const request = this.publicationRequests.get(file);
      const author = this.machine.run || this.stopped || this.hasPublicCheckpoint() || internalDestination ? "" : currentAuthorName(this.settings());
      const explicit = request?.target === current ? request.authors : undefined;
      const token = Symbol(current);
      this.pendingDraftPublications.set(token, { file, originalPath: previous });
      const publication = this.runExclusive(() => this.runCommand("publish-note", () => this.publishPrivateDraft(file, previous, moveRevision, author, explicit)));
      if (request?.target === current) request.done = publication;
      this.publicStagePersistence = publication
        .catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          this.callbacks.onNotice(`私人草稿发布失败：${message}`);
          this.logger.error("Private draft publication failed", { source: previous, error: message });
        })
        .finally(() => this.pendingDraftPublications.delete(token));
      return;
    }
    if (file.extension === "md" && !isPrivatePath(previous) && isPrivatePath(current)
      && isManagedPath(previous, this.app.vault.configDir, this.sharedPluginIds)) {
      const token = Symbol(current);
      const move = { file, originalPath: previous, edited: false };
      this.pendingNotePrivatizations.set(token, move);
      this.publicStagePersistence = this.runExclusive(() => this.runCommand("privatize-note", () => this.privatizePublicNote(file, previous, moveRevision, move)))
        .catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          this.callbacks.onNotice(`笔记移入“私人笔记”失败：${message}`);
          this.logger.error("Public note privatization failed", { source: previous, error: message });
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
    return this.runExclusive(async () => {
      const timing = syncTiming(this.logger, "prepareVault");
      try { await this.prepareVault(timing.mark); }
      finally { timing.finish(); }
    });
  }

  private async prepareVault(mark: (stage: string) => void): Promise<void> {
    const vault = this.createVault();
    await recoverInstalls(vault, downloadRoot(this.app.vault.configDir), await sha256Hex(publicStoreId(this.settings())),
      (path, error) => this.logger.warn("附件恢复未完成，已保留恢复记录和备份", { path, error: String(error) }));
    mark("recoverInstalls");
    await this.attachmentCache.restoreMarkers();
    mark("restoreMarkers");
    try {
      if (ensureAssetsExcluded(this.app.vault)) this.logger.debug("已将公共和私人附件目录加入 Obsidian 排除文件规则");
    } catch (error) {
      this.logger.warn("无法将 assets 加入 Obsidian 排除文件规则", error);
    }
    this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
    mark("configuration");
    // Recreating a lost root before a full comparison would look like an
    // intentional deletion of every previously synchronized private file.
    try {
      const existing = await vault.stat(PRIVATE_FOLDER);
      if (existing && existing.type !== "folder") throw new Error(`${PRIVATE_FOLDER} 已被文件占用`);
      if (!existing) {
        assertPrivateRootCanBeCreated(this.settings().privateSyncState);
        await vault.mkdir(PRIVATE_FOLDER);
      }
    } catch (error) {
      this.callbacks.onNotice(`私人笔记目录不可用：${this.failure(error).message}`);
    }
    mark("privateRoot");
    const records=this.callbacks.reading?.markdown;
    if (records) {
      if (await vault.exists(this.privateTransactionPath())) await records.refresh();
      else {
        await records.migrateAll().catch(error=>this.callbacks.onNotice(`阅读记录迁移未完成：${this.failure(error).message}`));
        // Retiring a source emits another Vault event after the migration
        // checkpoint. Don't hand off a half-replaced baseline to a quick reload.
        await this.flushPrivateStatePersistence();
      }
    }
    mark("readingRecords");
    if (this.hasPublicCheckpoint()) return;
    try {
      await ensureAgentsGuide(vault, this.app.vault.configDir);
    } catch (error) {
      this.logger.warn("无法更新本机 AGENTS.md 托管规范区块", error);
    }
    mark("agentsGuide");
    try {
      await ensureGitCliGuardHooks(vault, this.app.vault.configDir, createDesktopHookChmod(this.app));
    } catch (error) {
      this.logger.warn("无法写入外部 Git CLI 保护钩子", error);
    }
    mark("gitHooks");
  }

  async readTeamAgentsRules(): Promise<{ content: string; exists: boolean }> {
    return readTeamAgentsRules(this.createVault(), this.app.vault.configDir);
  }

  async saveTeamAgentsRules(content: string): Promise<void> {
    await this.runExclusive(async () => {
      this.assertPublicReady();
      const vault = this.createVault();
      const changed = await writeTeamAgentsRules(vault, content, this.app.vault.configDir);
      await ensureAgentsGuide(vault, this.app.vault.configDir);
      await this.inspectPublicState();
      if (changed && this.machine.canInspect) this.stagePublicEvent(AGENTS_RULES_PATH);
    });
  }

  async setSharedPluginIds(ids: readonly string[]): Promise<void> {
    await this.runExclusive(async () => {
      this.assertPublicReady();
      const vault = this.createVault();
      if ((await readSharedPluginDocument(vault))?.version === 2) throw new Error("请通过公共插件管理发布快照");
      await writeSharedPluginIds(vault, this.app.vault.configDir, ids);
      this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
      await this.inspectPublicState();
      // This is Team Core's own write; don't depend on a later Vault modify event.
      if (this.machine.canInspect) this.stagePublicEvent(".gitignore");
    });
  }

  migrateNoteAuthors(service: import("./file-authors").FileAuthorService) {
    return this.runExclusive(async () => {
      this.assertPublicReady();
      const git = this.createRepository();
      const base = await git.headOid();
      if (!base || await git.hasUncommittedChanges() || await git.hasUnpublishedCommits() || (await git.assessPullFirstStash()).remoteChanged) {
        throw new Error("请先同步公共笔记，确保没有未提交或未发布的改动，再迁移作者");
      }
      service.invalidate();
      const verified = new Map<string,string | undefined>();
      const result = await service.migrateDocuments(this.app.vault.getMarkdownFiles().map(file => file.path), (path,text) => verified.set(path,text));
      if (await git.commitAuthorMigration(base,verified)) this.unpublishedCommits = true;
      return result;
    });
  }

  async canPublishSharedPlugins(): Promise<boolean> {
    try { await assertRemoteAdminPermission(this.settings(), "发布公共插件", undefined, true); return true; }
    catch { return false; }
  }

  private legacyRole?: { url: string; user: string; until: number; allowed: boolean };
  private async legacyPublisher(refresh = false): Promise<boolean> {
    const {gitUrl:url,gitUsername:user} = this.settings();
    const cached = this.legacyRole;
    if (!refresh && cached?.url === url && cached.user === user && cached.until > Date.now()) return cached.allowed;
    const allowed = await this.canPublishSharedPlugins();
    this.legacyRole = {url,user,allowed,until:Date.now()+60_000};
    return allowed;
  }

  private editPluginCatalog(action: "migrate" | "publish" | "remove", id?: string, options?: { enabled: boolean; forceConfigOverride: boolean }) {
    return this.runExclusive(async () => {
      this.assertPublicReady();
      const settings = { ...this.settings() }, vault = this.createVault(), dir = this.app.vault.configDir;
      await assertRemoteAdminPermission(settings, "管理公共插件", undefined, true);
      const original = await readSharedPluginDocument(vault);
      const legacy = await readSharedPluginIds(vault, dir);
      if (action !== "migrate" && legacy.length) throw new Error("请先迁移现有公共插件");
      const enabled = original?.version === 1 ? original.enabled : await readCommunityPluginIds(vault, dir);
      let manifest = original?.version === 2 ? original : createEmptySharedPluginManifestV2();
      const published = action === "migrate" ? legacy : action === "publish" && id ? [id] : [];
      if (action === "remove") {
        if (!id || !manifest.plugins[id]) throw new Error("未找到已发布的插件");
        manifest = { ...manifest, plugins: { ...manifest.plugins } };
        delete manifest.plugins[id];
      } else {
        const store = createSharedPluginObjectStore(settings, this.logger);
        if (!published.length) throw new Error("没有可发布的公共插件");
        for (const plugin of published) manifest = await publishPluginToManifestV2(vault, dir, manifest, plugin, store, {
          enabled: options?.enabled ?? enabled.includes(plugin), forceConfigOverride: options?.forceConfigOverride ?? false,
          updatedBy: settings.gitUsername
        });
      }
      if (settings.gitUrl !== this.settings().gitUrl || settings.gitUsername !== this.settings().gitUsername ||
        JSON.stringify(original) !== JSON.stringify(await readSharedPluginDocument(vault)) ||
        JSON.stringify(legacy) !== JSON.stringify(await readSharedPluginIds(vault, dir))) throw new Error("发布期间团队配置已变更，请重试");
      const git = this.createRepository(vault, settings, []);
      await writeSharedPluginManifestV2(vault, manifest);
      this.sharedPluginIds = [];
      await writeSharedPluginIds(vault, dir, []);
      if (await git.exists()) {
        await git.untrackLegacySharedPlugins();
        await git.stageManagedEventPath(".gitignore");
        await git.stageManagedEventPath(SHARED_PLUGIN_STATE_PATH);
      }
      this.markManagedPathChanged(SHARED_PLUGIN_STATE_PATH);
      this.markManagedPathChanged(".gitignore");
      if (published.length) {
        const applied = {...this.callbacks.getSharedPluginsApplied?.()};
        for (const plugin of published) {
          const {bundleSha256,configRevision} = manifest.plugins[plugin];
          applied[plugin] = {bundleSha256,configRevision};
        }
        await this.callbacks.onSharedPluginsApplied?.(applied);
      }
      return { migrated: legacy };
    });
  }

  migrateSharedPluginsToV2() { return this.editPluginCatalog("migrate"); }
  publishSharedPluginV2(id: string, options: { enabled: boolean; forceConfigOverride: boolean }) { return this.editPluginCatalog("publish", id, options); }
  removeSharedPluginV2(id: string) { return this.editPluginCatalog("remove", id); }

  syncSharedPluginsV2Now(forcePluginId?: string) {
    return this.runExclusive(async () => {
      this.assertPublicReady();
      const vault = this.createVault(), doc = await readSharedPluginDocument(vault);
      if (doc?.version !== 2 || (forcePluginId && !doc.plugins[forcePluginId])) throw new Error("未找到已发布的公共插件");
      const result = await this.pullPluginCatalog(vault, doc, forcePluginId);
      if (result.changed) this.callbacks.onRestartRequired();
      return result;
    });
  }

  private async pullPluginCatalog(vault: BinaryVault, doc: SharedPluginManifestV2, forcePluginId?: string) {
    const remote = await this.createRepository(vault).publishedCatalog();
    if (!remote || serializeSharedPluginDocument(parseSharedPluginDocument(remote)) !== serializeSharedPluginDocument(doc)) throw new Error("请先同步已发布的公共插件清单");
    const applied = this.callbacks.getSharedPluginsApplied?.() ?? {};
    this.internalCommunityPluginWriteDepth++;
    try {
      const result = await syncSharedPluginsV2FromRemote(vault, this.app.vault.configDir, doc,
        createSharedPluginObjectStore(this.settings(), this.logger), applied, { forcePluginId,
          checkpoint: async snapshot => { await this.callbacks.onSharedPluginsApplied?.(snapshot); }
        });
      if (JSON.stringify(this.callbacks.getSharedPluginsApplied?.()) !== JSON.stringify(result.nextApplied)) await this.callbacks.onSharedPluginsApplied?.(result.nextApplied);
      return result;
    } finally { this.internalCommunityPluginWriteDepth--; }
  }

  private scheduleSync(): void {
    this.scheduleLocalCheck();
    this.armAutomaticSyncTimer();
  }

  private scheduleLocalCheck(): void {
    if (this.stopped) return;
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
    if (this.stopped || !this.settings().autoSync) return;
    if (this.debounceTimer !== undefined) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = window.setTimeout(() => void this.flushDebounce(), this.settings().autoSyncIdleMs);
  }

  private canReconcileLocalChanges(): boolean {
    return this.machine.canInspect && !this.hasPublicCheckpoint();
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
      this.machine.resetPrivateIssue();
      this.localCheckGeneration++;
      this.privatePendingPaths.clear();
      this.privateFullScanPending = this.privateSyncDirty = next.privateSyncEnabled;
      await this.persistPrivateSyncState(next.privateSyncState);
      this.emitSnapshot();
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
    if (this.canReconcileLocalChanges()) this.emitSnapshot();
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
    if (this.stopped || !this.settings().autoSync) return;
    try {
      // Let a busy queue finish; the finally block arms the next quiet window.
      if (this.queue.busy) return;
      const together = this.settings().privateSyncWithTeam;
      await this.scheduleCycle("automatic");
      if (!this.stopped && this.settings().autoSync && this.settings().privateSyncEnabled && !together && !this.settings().privateSyncWithTeam) {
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

  /** An explicit two-area bridge request owns a single queue slot. Recheck
   * permissions after the public phase before accessing any private data. */
  async runBridgeSync(target: "public" | "private" | "both"): Promise<SyncSnapshot | "confirmation_required"> {
    if (this.queue.busy) return "confirmation_required";
    const settings = { ...this.settings() };
    const authorize = () => {
      const current = this.settings();
      if (!current.aiBridgeAllowWrite || (target !== "public" && (!current.aiBridgeAllowPrivateNotes || !current.privateSyncEnabled))) {
        throw new Error("AI 同步授权已变化，请检查设置");
      }
    };
    authorize();
    if (target === "private") {
      return this.runPrivateOperation("private-sync", "同步私人笔记", (vault, id) => {
        authorize();
        return this.executePrivateNotesSync(vault, id);
      }, settings).then(() => this.snapshot());
    }
    return this.runExclusive(async () => {
      authorize();
      let required = false;
      const outcome = await this.executeCycle(target === "both" ? "joint-sync" : "public-sync", () => { required = true; }, settings, authorize);
      return required || outcome === "deferred" ? "confirmation_required" : this.snapshot();
    });
  }

  async runManual(): Promise<void> {
    // Staging already owns earlier FIFO slots. Waiting here would let a later
    // reset overtake this request, or block MCP behind an open confirmation.
    this.logger.debug("Manual synchronization requested", {
      state: this.state,
      pendingFiles: this.pendingFiles.size,
      pendingAssets: this.pendingAssets.size,
      privateSyncEnabled: this.settings().privateSyncEnabled,
      privateSyncDirty: this.privateSyncDirty
    });
    if (this.debounceTimer !== undefined) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = undefined;
    this.manualRequests++;
    try { await this.scheduleCycle("manual"); }
    finally { this.manualRequests--; }
  }

  syncPrivateNotes(): Promise<void> {
    return this.runPrivateOperation("private-sync", "同步私人笔记", (vault, id) => this.executePrivateNotesSync(vault, id));
  }

  pullPrivateNotes(): Promise<void> { return this.importPrivateNotes("private-import"); }

  resetPrivateNotes(target = { ...this.settings() }): Promise<void> { return this.importPrivateNotes("private-reset", target); }

  private importPrivateNotes(command: "private-import" | "private-reset", target?: TeamCoreSettings): Promise<void> {
    return this.runPrivateOperation(command, "从远端导入私人笔记", async (vault, id) => {
      this.recordPrivatePullResult(await this.executePrivateNotesPull(vault, id));
    }, target);
  }

  // A private operation must not run Git recovery, stage public edits or resolve a team conflict.
  private runPrivateOperation<T>(command: PrivateCommand, phase: string, operation: (vault: BinaryVault, id: number) => Promise<T>, target = { ...this.settings() }): Promise<T> {
    return this.runExclusive(async () => {
      if (!this.settings().privateSyncEnabled) throw new Error("请先在设置中启用“私人笔记多端同步”");
      if (!samePrivateTarget(target, this.settings()) || target.privateSyncState.targetId !== this.settings().privateSyncState.targetId) {
        throw new Error("私人存储位置已变化，请重新发起操作");
      }
      return this.runCommand(command, id => {
        this.beginSync("private", phase);
        return operation(this.createVault(), id);
      });
    });
  }

  async normalizeAllAttachments(): Promise<void> {
    if (this.debounceTimer !== undefined) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = undefined;
    await this.scheduleCycle("normalize");
  }

  /**
   * Copies the complete verified public attachment set to the currently
   * selected provider. Provider changes are intentionally explicit: a Git
   * manifest names bytes by hash but cannot move those bytes between stores.
   */
  async migratePublicAttachmentsToConfiguredStore(): Promise<number> {
    const target = { ...this.settings() };
    const epoch = this.attachments.transfers.refresh();
    return this.runExclusive(() => this.runCommand("migrate-attachments", async () => {
      this.assertPublicTarget(target);
      this.beginSync("single", "迁移公共附件");
      const vault = this.createVault();
      const store = createAttachmentStore(target, this.logger);
      if (!store.enabled()) throw new Error("公共附件对象存储配置不完整");
      const manifest = await readManifest(vault);
      const entries = Object.entries(manifest.files).sort(([left], [right]) => left.localeCompare(right));
      this.startProgress("迁移公共附件", Math.max(entries.length, 1));
      const hashes=new Map<string,string[]>();
      for (const [path, entry] of entries) {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (!(file instanceof TFile) || file.stat.size !== entry.size || hashFromAssetPath(path) !== entry.sha256) {
          throw new Error(`无法迁移附件，本地文件缺失或与清单不一致：${path}`);
        }
        const chunks:string[]=[];
        if (await this.attachments.publicHash(vault,path,entry.size,chunks) !== entry.sha256) {
          throw new Error(`无法迁移附件，本地文件哈希不一致：${path}`);
        }
        if (chunks.length) hashes.set(path,chunks);
      }
      for (const [path, entry] of entries) {
        await this.attachments.uploadSource(vault, store, { ...entry, sourcePath: path,chunkHashes:hashes.get(path) }, epoch, target);
        this.advanceProgress(path);
      }
      if (!entries.length) this.advanceProgress("没有需要迁移的公共附件");
      return entries.length;
    }));
  }

  async refreshState(): Promise<void> {
    return this.runExclusive(() => this.inspectPublicState());
  }

  private async inspectPublicState(): Promise<void> {
    const timing = syncTiming(this.logger, "inspectPublicState");
    const vault = this.createVault();
    try {
      if (this.settings().publicSyncTransaction?.phase === "conflict") {
        this.machine.inspect({ state: "conflict", message: "待解决的 Git 冲突" });
        return;
      }
      this.assertPublicReady();
      this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
      const git = this.createRepository(vault);
      const initialized = await git.exists() && !!(await git.remoteUrl());
      timing.mark("repository");
      if (!initialized) {
        this.machine.inspect("uninitialized");
        return;
      }
      await git.configureWorktreeMode();
      timing.mark("worktreeMode");
      const conflicts = await git.conflictedFiles();
      timing.mark("conflicts");
      if (conflicts.length) {
        this.machine.inspect({ state: "conflict", message: `待解决的 Git 冲突：${conflicts.join(", ")}` });
        return;
      }
      await this.conflict.recoverLocalWorktree(git, vault, timing.mark);
      this.publicHead = await git.headOid();
      this.unpublishedCommits = await git.hasUnpublishedCommits();
      timing.mark("history");
      await this.reconcilePendingPublicMoves(git);
      timing.mark("pendingMoves");
      this.attachments.pruneRemoteAttachmentIssues(await readManifest(vault));
      timing.mark("manifest");
      const issue = this.attachments.remoteAttachmentError();
      if (issue) return this.machine.inspect({ state: "error", message: issue });
      // Git cannot prove that the separate attachment and private queues are clean.
      const hasGitChanges = await git.hasStagedPublicChanges();
      timing.mark("stagedCheck");
      this.hasPublicStagedChanges = hasGitChanges;
      const hasPrivateLocalChanges = this.privateSyncDirty && this.settings().privateSyncEnabled;
      const pending = this.pendingFiles.size || this.pendingAssets.size || this.fullAttachmentScanPending || hasPrivateLocalChanges;
      this.machine.inspect("ready");
      this.logger.debug("Authoritative synchronization state evaluated", {
        syncRunId: this.activeSyncRunId,
        gitChanges: hasGitChanges,
        privateChanges: hasPrivateLocalChanges,
        pendingFiles: this.pendingFiles.size,
        pendingAssets: this.pendingAssets.size,
        fullAttachmentScanPending: this.fullAttachmentScanPending,
        failedStaging: this.failedStaging.size,
        privatePendingPaths: this.privatePendingPaths.size,
        privateFullScanPending: this.privateFullScanPending,
        unpublishedCommits: this.unpublishedCommits,
        finalState: this.state
      });
      if (pending) this.scheduleLocalCheck();
    } catch (error) {
      this.machine.inspect(this.failure(error));
    } finally {
      timing.finish();
      this.emitSnapshot();
    }
  }

  async clearRemoteData(target = { ...this.settings() }): Promise<RemoteClearResult> {
    if (this.debounceTimer !== undefined) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = undefined;
    return this.runExclusive(() => this.runCommand("public-clear", async (id, settle) => {
      this.assertPublicTarget(target);
      this.attachments.transfers.reset();
      const result = await this.executeRemoteClear(id, { ...this.settings() });
      settle("uninitialized");
      return result;
    })).finally(() => this.armAutomaticSyncTimer());
  }

  snapshot(): SyncSnapshot {
    const settings = this.settings();
    const localChangeAreas: Array<"public" | "private"> = [];
    if (this.unpublishedCommits || this.hasPublicStagedChanges || this.pendingFiles.size || this.pendingAssets.size || this.failedStaging.size || this.fullAttachmentScanPending) localChangeAreas.push("public");
    if (this.privateSyncDirty && settings.privateSyncEnabled) localChangeAreas.push("private");
    return { ...this.machine.status(localChangeAreas, settings.privateSyncEnabled), publicHead: this.publicHead, lastSyncAt: this.lastSyncAt, currentAuthor: this.currentAuthor, pendingFiles: [...this.pendingFiles].sort(), pendingAssets: [...this.pendingAssets].sort(), localChangeAreas, progress: this.progress ? { ...this.progress } : undefined };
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
      for (const change of await repository.listPublicStagedChanges(!this.hasPublicCheckpoint())) addPublic(change.path, change.status);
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
    for (const path of this.failedStaging) if (!publicChanges.has(path)) addPublic(path, "pending");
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
        const stat = await privateFileStat(vault, fullPath);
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
    if (restored.length || previous.localChangeAreas?.join() !== this.snapshot().localChangeAreas?.join()) this.emitSnapshot();
    return snapshot;
  }

  private async reconcileSharedPluginChangesForLocalView(): Promise<void> {
    const changed = await this.runExclusive(async () => {
      if (this.hasPublicCheckpoint()) return false;
      const vault = this.createVault();
      this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
      if (!this.sharedPluginIds.length || !this.legacyRole?.allowed || this.legacyRole.url !== this.settings().gitUrl || this.legacyRole.user !== this.settings().gitUsername) return false;
      const git = this.createRepository(vault);
      if (!(await git.exists())) return false;
      const staged = await git.stageSharedPluginWorktreeChanges();
      return staged.length > 0;
    });
    if (!changed) return;
    this.logger.debug("Local changes view staged direct shared-plugin changes");
    if (this.canReconcileLocalChanges()) this.emitSnapshot();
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
      return this.runPrivateOperation("private-undo", "撤销私人笔记更改", async (vault, id) => {
        this.machine.require(id, "private-undo");
        await this.flushPrivateStatePersistence();
        const settings = this.settings();
        const relativePath = this.privateRelativePath(change.path);
        const baselineBeforeUndo = settings.privateSyncState;
        const result = await this.privateSynchronizer(settings, new Set(this.privatePendingPaths))
          .restoreBaselinePath(vault, settings.privateSyncState, relativePath);
        // A later edit can arrive while the restore is being applied.
        if (settings.privateSyncState === baselineBeforeUndo) this.privatePendingPaths.delete(relativePath);
        this.privateSyncDirty = this.privatePendingPaths.size > 0 || this.privateFullScanPending;
        await this.persistPrivateSyncState({ ...settings.privateSyncState, pendingPaths: [...this.privatePendingPaths].sort() });
        return result;
      });
    } else {
      result = await this.runExclusive(() => this.runCommand("public-undo", async () => {
        this.assertPublicReady();
        const vault = this.createVault();
        const git = this.createRepository(vault);
        if (!(await git.exists())) throw new Error("本地 Git 仓库尚未初始化");
        const discarded = await git.discardManagedPathChange(change.path);
        if (!discarded) throw new Error("此类附件变更请通过附件审计或删除确认恢复");
        this.pendingFiles.delete(normalizeVaultPath(change.path));
        this.failedStaging.delete(normalizeVaultPath(change.path));
        this.pendingAssets.delete(normalizeVaultPath(change.path));
        await this.discardPendingDeletionPaths([change.path]);
        this.hasPublicStagedChanges = await git.hasStagedPublicChanges();
        return discarded;
      }));
    }
    // The status bar is derived from Git/private baseline, not from the row
    // that was just rendered. Re-evaluate it before the view asks for a new
    // snapshot so both surfaces settle together.
    await this.refreshState();
    return result;
  }

  syncPublicNotes(target = { ...this.settings() }): Promise<void> { return this.scheduleCycle("public", target); }

  private scheduleCycle(trigger: "automatic" | "manual" | "public" | "normalize", target = { ...this.settings() }): Promise<void> {
    return this.runExclusive(async () => {
      const settings = this.settings();
      if (trigger === "automatic" && (this.stopped || !settings.autoSync || this.debounceTimer !== undefined)) return;
      const joint = (trigger === "manual" || trigger === "automatic") && target.privateSyncEnabled && target.privateSyncWithTeam
        && settings.privateSyncEnabled && settings.privateSyncWithTeam && samePrivateTarget(target, settings)
        && target.privateSyncState.targetId === settings.privateSyncState.targetId;
      await this.executeCycle(trigger === "normalize" ? "normalize-attachments" : joint ? "joint-sync" : "public-sync", undefined, target);
    });
  }

  async initializeEmptyRemote(target = { ...this.settings() }): Promise<void> {
    return this.runExclusive(() => this.runCommand("public-init", async () => {
      this.assertPublicTarget(target);
      await this.executeInitializeEmptyRemote({ ...this.settings() });
      const issue = this.attachments.remoteAttachmentError();
      if (issue) throw new Error(issue);
    }));
  }

  /** Check the whole outgoing batch before even an unrelated attachment PUT.
   * The commit guard independently checks the final immutable blobs. */
  private async checkReadingBoundary(vault:BinaryVault,changes:readonly PublicWorktreeChange[]):Promise<void> {
    const decoder=new TextDecoder();
    for (const {path,status} of changes) {
      if (status!=="deleted" && hasPersonalReading(decoder.decode(await vault.read(path)))) {
        throw new Error(`公共笔记包含个人阅读记录：${path}`);
      }
    }
  }

  private async executeInitializeEmptyRemote(settings: TeamCoreSettings): Promise<void> {
    this.beginSync("initialize", "检查远端仓库");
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
    await git.guardOutgoingReading(undefined);
    await this.checkReadingBoundary(vault,await git.listPublicWorktreeChanges());
    await this.attachments.prepareAttachments(new Set(), new Set(), true);
    if (!(await vault.exists(MANIFEST_PATH))) await writeManifest(vault, createEmptyManifest());
    this.startProgress("提交知识库", 1, "commit");
    await git.stageManagedChanges();
    if (await git.commitStaged("Initialize vault")) this.unpublishedCommits = true;
    this.advanceProgress();
    this.startProgress("推送到远端", 1, "push");
    this.assertPublicTarget(settings);
    await git.push(null);
    this.unpublishedCommits = false;
    this.publicHead = await git.headOid();
    this.advanceProgress();
  }

  private runExclusive<T>(operation: () => Promise<T>): Promise<T> { return this.queue.enqueue(operation); }

  async inspectConnection(): Promise<ConnectionInfo> {
    return this.runExclusive(() => this.readConnection());
  }

  private async readConnection(): Promise<ConnectionInfo> {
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

  cloneRemote(target = { ...this.settings() }): Promise<boolean> { return this.importPublicNotes("public-import", target); }

  resetPublicNotes(target = { ...this.settings() }): Promise<boolean> { return this.importPublicNotes("public-reset", target); }

  private importPublicNotes(command: "public-import" | "public-reset", target = { ...this.settings() }): Promise<boolean> {
    if (this.debounceTimer !== undefined) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = undefined;
    return this.runExclusive(() => this.runCommand(command, async id => {
      this.assertPublicTarget(target);
      this.attachments.transfers.reset();
      const changed = await this.executeCloneRemote(id, { ...this.settings() });
      const issue = this.attachments.remoteAttachmentError();
      if (issue) throw new Error(issue);
      return changed;
    })).finally(() => this.armAutomaticSyncTimer());
  }

  private assertPublicTarget(target: TeamCoreSettings): void {
    if (publicStoreId(target) !== publicStoreId(this.settings())) {
      throw new Error("公共存储位置已变化，请重新发起操作");
    }
  }

  private async executeCloneRemote(id: number, target: TeamCoreSettings): Promise<boolean> {
    const force = this.machine.require(id, "public-reset", "public-import").command === "public-reset";
    this.beginSync("import", force ? "等待重新同步" : "等待远端导入");
    const vault = this.createVault();
    if (!force && await vault.exists(".git")) throw new Error("本机已有 Git 仓库，请先备份并使用“重置本地并重新同步”");
    if (!force && (await listRemoteOverwriteFiles(vault, this.app.vault.configDir)).length) {
      throw new Error("本机已有公共文件，请先备份并使用“重置本地并重新同步”");
    }
    if (force) {
      this.startProgress("检查远端知识库", 1, "clone");
      const remote = await this.createRepository(vault, target).remoteInfo();
      if (!remote.heads[DEFAULT_BRANCH]) throw new Error("远端知识库缺少默认分支，已保留本地文件");
      await this.clearForRemoteClone(id, target);
      await this.retirePublicRepositoryState();
    }
    const previousSharedPluginIds = [...this.sharedPluginIds];
    this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
    const git = this.createRepository(vault, target);
    this.startProgress("拉取远端 Git", 1, "clone");
    await git.clone((event) => {
      if (this.activeSyncRunId === id) this.updateProgress("拉取远端 Git", event.loaded, event.total, event.phase);
    });
    if (!force) await this.retirePublicRepositoryState();
    this.updateProgress("拉取远端 Git", 1, 1, "Git 工作区已写入");
    this.startProgress("应用远端配置", 2, "config");
    this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
    this.advanceProgress("公共插件白名单");
    const enabledStateChanged = await this.applySharedPluginState(vault, true);
    this.advanceProgress("公共插件启用状态");
    const sharedPluginChanged = this.sharedPluginIds.length > 0
      || this.recordSharedPluginChange(previousSharedPluginIds, this.sharedPluginIds, enabledStateChanged);
    if (sharedPluginChanged) this.restartRequiredAfterSync = true;
    this.startProgress("检查远端附件", 1, "manifest");
    const remoteManifest = await readManifest(vault);
    this.advanceProgress(MANIFEST_PATH);
    this.assertPublicTarget(target);
    if (!target.lazyAttachments) {
      await this.materializeRemoteAttachments(createEmptyManifest(), remoteManifest, { deferRetryableFailures: true });
    }
    this.startProgress("整理本地目录", 1, "finalize");
    await pruneEmptyManagedFolders(vault, this.app.vault.configDir);
    this.advanceProgress();
    this.publicHead = await git.headOid();
    this.lastSyncAt = Date.now();
    if (sharedPluginChanged) this.notifyRestartRequired();
    return sharedPluginChanged;
  }

  getVaultBasePath(): string | undefined {
    const adapter = this.app.vault.adapter;
    return adapter instanceof FileSystemAdapter ? adapter.getBasePath() : undefined;
  }

  /** Old deletion intents and stash IDs must never apply to a replacement checkout. */
  private async retirePublicRepositoryState(): Promise<void> {
    this.publicHead = undefined;
    this.pendingFiles.clear();
    this.pendingAssets.clear();
    this.fullAttachmentScanPending = false;
    this.failedStaging.clear();
    this.hasPublicStagedChanges = false;
    this.unpublishedCommits = false;
    this.publicRecoveryCheckComplete = this.recoveryAttachmentCheckComplete = false;
    this.attachments.remoteAttachmentIssues.clear();
    const settings = this.settings();
    const { pendingDeletionPaths, pendingDeletionFolders, pendingPublicMoves, publicSyncTransaction } = settings;
    settings.pendingDeletionPaths = [];
    settings.pendingDeletionFolders = [];
    settings.pendingPublicMoves = [];
    const writes = await Promise.allSettled([
      pendingDeletionPaths?.length && this.callbacks.onPendingDeletionPaths?.([]),
      pendingDeletionFolders?.length && this.callbacks.onPendingDeletionFolders?.([]),
      pendingPublicMoves?.length && this.callbacks.onPendingPublicMoves?.([]),
      (publicSyncTransaction || settings.publicSyncTransactionInvalid) && this.persistPublicSyncTransaction(undefined)
    ]);
    for (const write of writes) if (write.status === "rejected") throw write.reason;
  }

  private async clearForRemoteClone(id: number, target: TeamCoreSettings): Promise<void> {
    this.machine.require(id, "public-reset");
    const adapter = this.createVault();
    const plan = await planFastRemoteReset(adapter, this.app.vault.configDir);
    this.assertPublicTarget(target);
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

  private async executeRemoteClear(id: number, settings: TeamCoreSettings): Promise<RemoteClearResult> {
    this.machine.require(id, "public-clear");
    this.beginSync("clear", "检查远端清空范围");
    const vault = this.createVault();
    this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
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
    this.assertPublicTarget(settings);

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
    this.lastSyncAt = undefined;
    this.currentAuthor = undefined;
    return { deletedS3Objects: objects.length, deletedGitBranch: remoteBranchExists };
  }

  /** Persisted before each non-idempotent pull-first transaction step. */
  private async persistPublicSyncTransaction(transaction: PublicSyncTransaction | undefined): Promise<void> {
    await this.callbacks.onPublicSyncTransaction?.(transaction);
    this.settings().publicSyncTransaction = transaction;
    delete this.settings().publicSyncTransactionInvalid;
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

  /** Integrate the fetched HEAD, then replay the local index by three-way merge. */
  private async pullRemoteBeforeLocalConfirmation(git: GitRepository, vault: BinaryVault, syncRunId: number): Promise<RemoteReconciliationResult> {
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
    const manifestBeforeRemote = await readManifest(vault);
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
      await this.withInternalManagedWrites(localPaths, () => git.applyTeamCoreMergedSnapshot(replay.mergedOid as string, replay.remoteOid, stashOid));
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

  private async executeCycle(command: CycleCommand, onConfirmationRequired?: () => void, target = { ...this.settings() }, authorizeBridge?: () => void): Promise<SyncOutcome> {
    try {
      const transaction = this.settings().publicSyncTransaction;
      if (transaction && transaction.phase !== "conflict") {
        await this.recoverCheckpoint(true);
      }
      return await this.runCommand(command, async (id, settle) => {
        this.assertPublicTarget(target);
        this.beginSync("cycle", "检查本地更改", command === "joint-sync");
        const checkpoint = this.settings().publicSyncTransaction;
        if (checkpoint?.phase === "conflict") {
          const conflicts = await this.createRepository().verifyReplayConflict(checkpoint);
          const outcome = this.conflictOutcome(conflicts, false);
          settle(outcome);
          return outcome;
        }
        if (command === "normalize-attachments") this.fullAttachmentScanPending = true;
        const result = await this.runPublicCycle(id, onConfirmationRequired);
        if (command === "joint-sync" && (result === "success" || result === "uninitialized")) {
          this.machine.enterPrivate(id, result);
          authorizeBridge?.();
          const current = this.settings();
          if ((!authorizeBridge && !current.privateSyncWithTeam) || !samePrivateTarget(target, current)
            || target.privateSyncState.targetId !== current.privateSyncState.targetId) throw new Error("私人同步授权已变化");
          await this.executePrivateNotesSync(this.createVault(), id);
          return "success" as const;
        }
        settle(result);
        return result;
      });
    } catch (error) {
      if (error instanceof VersionGateError) {
        this.callbacks.onVersionUpgradeRequired?.(error.policy, error.message);
      } else if (!this.isOffline(error)) {
        this.callbacks.onNotice(`Oldeng Team Core 同步失败：${this.failure(error).message}`);
      }
      return this.failure(error);
    } finally {
      if (this.debounceTimer === undefined) this.armAutomaticSyncTimer();
    }
  }

  private async runPublicCycle(syncRunId: number, onConfirmationRequired?: () => void): Promise<SyncOutcome> {
    this.machine.require(syncRunId, "public-sync", "joint-sync", "normalize-attachments");
    this.logger.debug("Synchronization cycle started", {
      syncRunId,
      state: this.state,
      pendingFiles: this.pendingFiles.size,
      pendingAssets: this.pendingAssets.size,
      privateSyncDirty: this.privateSyncDirty,
      privatePendingPaths: this.privatePendingPaths.size
    });
    // Consume only the captured generation. Events arriving after this point,
    // including another edit to the same path, remain queued for the next run.
    const pendingNotes = takePendingPaths(this.pendingFiles);
    const pendingAssets = takePendingPaths(this.pendingAssets);
    const forceFullAttachmentScan = this.fullAttachmentScanPending;
    if (forceFullAttachmentScan) this.fullAttachmentScanPending = false;
    let prepared = false;
    try {
      const settings = { ...this.settings() };
      const vault = this.createVault();
      this.sharedPluginIds = await readSharedPluginIds(vault, this.app.vault.configDir);
      const git = this.createRepository(vault, settings);
      if (!(await git.exists())) {
        this.logger.debug("Synchronization cycle stopped: Git is uninitialized", { syncRunId });
        return "uninitialized";
      }
      const existingConflicts = await git.conflictedFiles();
      if (existingConflicts.length) {
        return this.conflictOutcome(existingConflicts, false);
      }
      await git.ensureRemote();
      for (const path of this.failedStaging) {
        await git.stageManagedEventPath(path);
        this.failedStaging.delete(path);
      }
      const gitignoreChanged = await git.ensureGitignore();
      if (gitignoreChanged) await git.stageManagedEventPath(".gitignore");
      await git.ensureAgentsGuide();
      // A shared community plugin can update its own config directly and
      // bypass Obsidian's Vault events. Reconcile only its whitelisted folder
      // at the normal sync boundary; this is intentionally not a vault scan.
      const legacyPublisher = this.sharedPluginIds.length > 0 && await this.legacyPublisher(true);
      const directSharedPluginChanges = legacyPublisher ? await git.stageSharedPluginWorktreeChanges() : [];
      if (directSharedPluginChanges.length) {
        this.logger.debug("Staged direct shared-plugin configuration changes", {
          syncRunId,
          paths: directSharedPluginChanges
        });
      }
      this.hasPublicStagedChanges = (await git.listPublicStagedChanges(true)).length > 0;
      this.advanceProgress();
      this.machine.advance(syncRunId, "pulling");
      this.startProgress("拉取远端更改", 1, "pull");
      let fetchedHead = await git.refreshRemote();
      if (await git.preparePluginTransition(fetchedHead)) this.hasPublicStagedChanges = await git.hasStagedPublicChanges();
      this.advanceProgress();
      const earlyRemote = await this.pullRemoteBeforeLocalConfirmation(git, vault, syncRunId);
      if (earlyRemote.conflicts.length) {
        return this.conflictOutcome(earlyRemote.conflicts);
      }
      if (earlyRemote.deferred) return "deferred";
      this.machine.advance(syncRunId, "reviewing");
      // Only derive shared enablement after the fetched team state has been
      // applied locally. Doing this before fetch turns a stale device's local
      // plugin list into a false outgoing team configuration change.
      const sharedPluginStateChanged = legacyPublisher && await this.syncSharedPluginStateBeforeCommit(vault);
      if (sharedPluginStateChanged) await git.stageManagedEventPath(SHARED_PLUGIN_STATE_PATH);
      await git.ensureAgentsGuide();
      if (this.pendingDraftPublications.size || this.pendingNotePrivatizations.size) {
        this.logger.debug("Synchronization deferred: pending note transition", { syncRunId, pendingDraftPublications: this.pendingDraftPublications.size, pendingNotePrivatizations: this.pendingNotePrivatizations.size });
        return "deferred";
      }
      const pendingMoves = await this.reconcilePendingPublicMoves(git, syncRunId);
      const reviewedMoves = this.settings().pendingPublicMoves;
      const movedSourcePaths = new Set(pendingMoves.map((move) => normalizeVaultPath(move.from)));
      const stagedPublicChanges = await git.listPublicStagedChanges(true);
      if (!legacyPublisher && stagedPublicChanges.some(change => change.path === SHARED_PLUGIN_STATE_PATH || isPotentialPluginPath(change.path, this.app.vault.configDir))) {
        await assertRemoteAdminPermission(settings, "发布公共插件", undefined, true);
      }
      this.hasPublicStagedChanges = stagedPublicChanges.length > 0;
      const deletedManagedPaths = stagedPublicChanges
        .filter((change) => change.status === "deleted")
        .map((change) => change.path);
      const deletedAssetPaths: string[] = [];
      if (!settings.lazyAttachments) {
        const manifestForDeletionCheck = await readManifest(vault);
        const candidates = new Set([...(settings.pendingDeletionPaths ?? []), ...pendingAssets].map(normalizeVaultPath));
        for (const path of candidates) {
          if (isAssetPath(path) && !this.attachmentCache.isEvicted(path) && manifestForDeletionCheck.files[path] && !await vault.exists(path)) deletedAssetPaths.push(path);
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
        this.machine.advance(syncRunId, "confirming");
        this.emitSnapshot();
        onConfirmationRequired?.();
        const decision = !onConfirmationRequired && this.callbacks.confirmRemoteDeletions
          ? await this.callbacks.confirmRemoteDeletions(deletionGroups)
          : { confirmed: false, restorePaths: [] };
        if (!decision.confirmed) return "cancelled";
        this.machine.advance(syncRunId, "reviewing");
        if (decision.restorePaths.length) {
          if (decision.restorePaths.some(path => !confirmedDeletionPaths.includes(path))) throw new Error("待恢复路径超出本次删除确认范围");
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
        this.machine.advance(syncRunId, "confirming");
        this.emitSnapshot();
        onConfirmationRequired?.();
        const confirmed = !onConfirmationRequired && this.callbacks.confirmPublicConfigurationChanges
          ? await this.callbacks.confirmPublicConfigurationChanges(configurationUpdateChanges)
          : false;
        if (!confirmed) return "cancelled";
        this.machine.advance(syncRunId, "reviewing");
      }
      this.assertPublicTarget(settings);
      this.machine.advance(syncRunId, "applying");
      const handledPaths = new Set([...deletionCandidates, ...movedSourcePaths]);
      const approvedRemovals = deletedAssetPaths.filter(path => handledPaths.has(path));
      if (pendingAssets.size || forceFullAttachmentScan || pendingNotes.size) {
        await git.guardOutgoingReading(fetchedHead);
        await this.checkReadingBoundary(vault,stagedPublicChanges);
      }
      const changed = await this.attachments.prepareAttachments(pendingNotes, pendingAssets, forceFullAttachmentScan, approvedRemovals);
      if (changed) await git.stageManagedEventPath(MANIFEST_PATH);
      prepared = true;
      this.logger.debug("Synchronization inputs prepared", { syncRunId, capturedPendingNotes: pendingNotes.size, capturedPendingAssets: pendingAssets.size, attachmentsChanged: changed, forceFullAttachmentScan });
      await this.discardPendingDeletionPaths([...handledPaths]);
      if (pendingMoves.length && this.settings().pendingPublicMoves === reviewedMoves) {
        this.settings().pendingPublicMoves = [];
        await this.callbacks.onPendingPublicMoves?.([]);
      }
      const stagedForCommit = await git.listPublicStagedChanges();
      const base = await git.headOid();
      const integrated = !!fetchedHead && base === fetchedHead;
      if (stagedForCommit.length) {
        this.startProgress("提交本地更改", 1, "commit");
        if (await git.commitStaged((changes) => `Update vault: ${changes.length} files`)) this.unpublishedCommits = true;
        this.hasPublicStagedChanges = false;
        this.advanceProgress();
      }
      this.machine.advance(syncRunId, "publishing");
      if (this.hasPublicStagedChanges || this.pendingFiles.size || this.pendingAssets.size || this.fullAttachmentScanPending || this.failedStaging.size) return "deferred";
      // The early fetch is the observation point. If it is already our base,
      // pushing a new commit is conditional on the server still accepting a
      // fast-forward. A race takes the same fetch/merge/retry path as before.
      if (!integrated) {
        const initial = await this.conflict.mergeFetchedRemote(git, vault, await readManifest(vault));
        if (initial.deferred) return "deferred";
        if (initial.conflicts.length) return this.conflictOutcome(initial.conflicts);
      } else if (!earlyRemote.reconciled) {
        // No remote worktree changes. Retry missing attachments, but don't
        // walk every folder or apply the plugin list on an idle cycle.
        const manifest = await readManifest(vault);
        await this.reconcileAttachments(manifest, manifest);
      }
      const published = !!fetchedHead && await git.headOid() === fetchedHead;
      this.unpublishedCommits = !published;
      const pushResult = !published && await pushWithNonFastForwardRetry(
        async () => {
          this.startProgress("推送到远端", 1, "push");
          this.assertPublicTarget(settings);
          await git.push(fetchedHead ?? null);
          this.unpublishedCommits = false;
          this.advanceProgress();
        },
        async (attempt, maximum) => {
          const manifestBeforeRetry = await readManifest(vault);
          this.startProgress(`远端已更新，重新拉取 ${attempt}/${maximum}`, 1, "fetch");
          fetchedHead = await git.fetch();
          this.advanceProgress();
          return this.conflict.mergeFetchedRemote(git, vault, manifestBeforeRetry);
        }
      );
      if (pushResult && pushResult.deferred) {
        this.logger.debug("Synchronization deferred during push reconciliation", { syncRunId });
        return "deferred";
      }
      if (pushResult && pushResult.conflicts.length) {
        return this.conflictOutcome(pushResult.conflicts);
      }
      this.machine.advance(syncRunId, "finalizing");
      this.assertPublicTarget(settings);
      const catalog = await readSharedPluginDocument(vault);
      if (catalog?.version === 2 && (await this.pullPluginCatalog(vault, catalog)).changed) this.restartRequiredAfterSync = true;
      await this.attachments.collectExpiredAttachmentRetention(vault, async () => {
        const head = await git.headOid();
        return !!head && (await git.remoteInfo()).heads[DEFAULT_BRANCH] === head && !this.hasPublicStagedChanges;
      });
      this.startProgress("更新本地同步状态", 1, "finalize");
      this.publicHead = await git.headOid();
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
      const attachmentError = this.attachments.remoteAttachmentError();
      if (attachmentError) return { state: "error", message: attachmentError };
      this.lastSyncAt = Date.now();
      if (!this.snapshot().localChangeAreas?.includes("public")) this.notifyRestartRequired();
      return "success";
    } finally {
      if (!prepared) {
        for (const path of pendingNotes) this.pendingFiles.add(path);
        for (const path of pendingAssets) this.pendingAssets.add(path);
        this.fullAttachmentScanPending ||= forceFullAttachmentScan;
      }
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
    await this.reconcileAttachments(manifestBeforeRemote, manifestAfterRemote);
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

  private async reconcileAttachments(before: AssetManifest, after: AssetManifest): Promise<void> {
    if (before !== after && this.callbacks.reading) await this.callbacks.reading.recordEbookRenames(uniqueAssetRenames(before,after));
    if (!this.settings().lazyAttachments) return this.materializeRemoteAttachments(before, after, { deferRetryableFailures: true });
    this.attachments.pruneRemoteAttachmentIssues(after);
    const active = this.app.workspace.getActiveFile();
    if (active?.extension === "md" && !isPrivatePath(active.path)) void this.attachments.ensureAttachmentsForFile(active);
  }

  private privateSynchronizer(settings: TeamCoreSettings, pending: Set<string>): PrivateNotesSynchronizer {
    return new PrivateNotesSynchronizer(settings, this.logger, undefined, this.privateTransactionPath(), this.callbacks.reading,
      async (entries, binding) => {
        // Only retire events captured before the run. A fresh edit to the same
        // path may already have been queued while the batch was applying.
        for (const path of Object.keys(entries)) pending.delete(path);
        const state = settings.privateSyncState;
        await this.persistPrivateSyncState({ ...state, ...binding, entries: { ...state.entries, ...entries },
          pendingPaths: [...new Set([...pending, ...this.privatePendingPaths])].sort() });
      },
      (folder, count) => this.callbacks.onNotice(`重置前已备份 ${count} 个未同步文件：${folder}`));
  }

  private async executePrivateNotesSync(vault: BinaryVault, id: number): Promise<void> {
    const run = this.machine.require(id, "private-sync", "joint-sync");
    if (run.phase !== "private") throw new Error("尚未进入私人同步阶段");
    const settings = this.settings();
    if (!settings.privateSyncEnabled) throw new Error("私人同步授权已变化");
    this.startProgress("同步私人笔记", 1, "private");
    await this.callbacks.reading?.markdown?.reconcileRenames();
    await this.callbacks.reading?.markdown?.settled();
    await this.flushPrivateStatePersistence();
    const pendingForRun = takePendingPaths(this.privatePendingPaths);
    const fullScanForRun = this.privateFullScanPending;
    this.privateFullScanPending = false;
    const runState = { ...settings.privateSyncState, pendingPaths: [...pendingForRun].sort() };
    let result: PrivateSyncResult;
    try {
      result = await this.privateSynchronizer(settings, pendingForRun).sync(vault, runState, (current, total, path) => {
        if (this.activeSyncRunId === id) this.updateProgress("同步私人笔记", current, total, path);
      }, fullScanForRun);
    } catch (error) {
      for (const path of pendingForRun) this.privatePendingPaths.add(path);
      this.privateFullScanPending ||= fullScanForRun;
      this.privateSyncDirty = this.privatePendingPaths.size > 0 || this.privateFullScanPending;
      await this.persistPrivateSyncState({ ...settings.privateSyncState, fullScanPending: this.privateFullScanPending, pendingPaths: [...this.privatePendingPaths].sort() });
      throw error;
    }
    const unresolved = result.state.pendingPaths ?? [];
    const retirements=settings.privateSyncState.readingRetirements?.filter(({path})=>this.privatePendingPaths.has(path) || unresolved.includes(path));
    if (retirements?.length) result.state.readingRetirements=retirements;
    if (settings.privateSyncState.readingMigrationPending && (this.privatePendingPaths.has(ledgerName) || unresolved.includes(ledgerName))) result.state.readingMigrationPending=true;
    for (const path of unresolved) this.privatePendingPaths.add(path);
    this.privateSyncDirty = this.privatePendingPaths.size > 0 || this.privateFullScanPending;
    await this.persistPrivateSyncState({ ...result.state, fullScanPending: this.privateFullScanPending, pendingPaths: [...this.privatePendingPaths].sort() });
    if (pendingForRun.has(ledgerName) || result.downloaded || result.deletedLocal) await this.callbacks.reading?.markdown?.refresh();
    if (unresolved.length) this.callbacks.onNotice(`已保留 ${unresolved.length} 篇私人笔记的两端版本，请核对：${unresolved.slice(0,3).join("、")}`);
    this.logger.debug("Private note synchronization completed", {
      uploaded: result.uploaded,
      downloaded: result.downloaded,
      deletedRemote: result.deletedRemote,
      deletedLocal: result.deletedLocal,
      conflictsResolved: result.conflictsResolved
    });
  }

  private async executePrivateNotesPull(vault: BinaryVault, id: number): Promise<PrivateSyncResult> {
    const overwriteLocal = this.machine.require(id, "private-import", "private-reset").command === "private-reset";
    const settings = this.settings();
    if (!settings.privateSyncEnabled) throw new Error("请先在设置中启用“私人笔记多端同步”");
    this.startProgress("从远端导入私人笔记", 1, "private");
    await this.callbacks.reading?.markdown?.settled();
    await this.flushPrivateStatePersistence();
    const pendingBeforePull = takePendingPaths(this.privatePendingPaths);
    const fullScanBeforePull = this.privateFullScanPending;
    this.privateFullScanPending = false;
    let result: PrivateSyncResult;
    try {
      result = await this.privateSynchronizer(settings, pendingBeforePull).pull(
        vault,
        settings.privateSyncState,
        (current, total, path) => {
          if (this.activeSyncRunId === id) this.updateProgress("从远端导入私人笔记", current, total, path);
        },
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
    if (!overwriteLocal && settings.privateSyncState.readingRetirements) result.state.readingRetirements=settings.privateSyncState.readingRetirements;
    if (!overwriteLocal && settings.privateSyncState.readingMigrationPending) result.state.readingMigrationPending=true;
    for (const path of result.state.pendingPaths ?? []) this.privatePendingPaths.add(path);
    this.privateSyncDirty = this.privateFullScanPending || this.privatePendingPaths.size > 0;
    await this.persistPrivateSyncState({ ...result.state, fullScanPending: this.privateFullScanPending, pendingPaths: [...this.privatePendingPaths].sort() });
    await this.callbacks.reading?.markdown?.refresh();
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
    if ((await readSharedPluginDocument(vault))?.version === 2) return false;
    const enabled = (await readCommunityPluginIds(vault, this.app.vault.configDir)).filter((id) => this.sharedPluginIds.includes(id));
    const before = await vault.read(SHARED_PLUGIN_STATE_PATH).catch(() => undefined);
    await writeSharedPluginState(vault, enabled);
    const after = await vault.read(SHARED_PLUGIN_STATE_PATH).catch(() => undefined);
    if (!before || !after || before.byteLength !== after.byteLength) return before !== after;
    const left = new Uint8Array(before);
    const right = new Uint8Array(after);
    return !left.every((value, index) => value === right[index]);
  }

  private async applySharedPluginState(vault: BinaryVault, published = false): Promise<boolean> {
    const doc = await readSharedPluginDocument(vault);
    if (doc?.version === 2) return published && (await this.pullPluginCatalog(vault, doc)).changed;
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

  private hasPublicCheckpoint(): boolean {
    const settings = this.settings();
    return !!settings.publicSyncTransaction || !!settings.publicSyncTransactionInvalid;
  }

  private assertPublicReady(): void {
    if (this.stopped) throw new Error("同步服务已停止");
    if (this.settings().publicSyncTransactionInvalid) throw new Error(INVALID_CHECKPOINT);
    const transaction = this.settings().publicSyncTransaction;
    if (transaction) throw new Error(`存在未完成的公共同步事务（${transaction.phase}），请先恢复事务或解决冲突。`);
  }

  private conflictOutcome(conflicts: string[], notify = true): SyncOutcome {
    if (notify) this.callbacks.onNotice(`检测到 Git 冲突：${conflicts.join(", ")}。已停止推送，请先解决冲突。`);
    return { state: "conflict", message: `待解决的 Git 冲突：${conflicts.join(", ")}` };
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
          headManifest = parseAssetManifest(headManifestBytes);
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

  private async publishPrivateDraft(file: TFile, originalPath: string, moveRevision: number, author:string, explicit?:string[]): Promise<void> {
    const currentPath = normalizeVaultPath(file.path);
    if (isPrivatePath(currentPath) || file.extension !== "md") return;
    const currentFile = this.app.vault.getAbstractFileByPath(currentPath);
    if (!(currentFile instanceof TFile)) return;

    this.emitSnapshot();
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
    let staged = false;
    try {
      this.assertStableNoteMove(file, currentPath, moveRevision);
      plan = await planPrivateDraftPublication(vault, originalMarkdown, originalPath, currentPath, snapshots);
      if (hasPersonalReading(plan.markdown)) {
        const store = this.callbacks.reading?.markdown;
        if (!store) throw new Error("无法安全保留私人阅读记录，已停止发布");
        plan.markdown = await store.publish(currentPath,plan.markdown,originalPath);
      }
      if (isAuthorableFilePath(currentPath)) {
        plan.markdown = explicit?.length ? withDocumentAuthors(plan.markdown,explicit) : newNoteText(currentPath,plan.markdown,author);
      }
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
        await this.writeMigrationLinks(currentFile,currentPath,moveRevision,originalMarkdown,plan.markdown);
        noteUpdated = true;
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
      staged = true;
      await this.moveReadingLink(originalPath,currentPath,originalMarkdown,plan.markdown,vault);
      this.advanceProgress(currentPath);
      this.progress = undefined;
      this.pendingFiles.add(currentPath);
      for (const attachment of plan.attachments) this.pendingAssets.add(attachment.targetPath);
      this.recordPrivateMigration();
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
          if (staged) await this.stageNoteMigration(vault,currentPath,file,originalPath,moveRevision);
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

    this.emitSnapshot();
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
    let staged = false;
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
      // Resolve before removing the original asset: the metadata cache can
      // stop resolving a short name as soon as that attachment is moved.
      const originalBook=parseBookCard(originalPath,readingDocument(originalMarkdown)?.fm,resolveShort)?.ebook;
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
        await this.writeMigrationLinks(currentFile,currentPath,moveRevision,originalMarkdown,plan.markdown,move);
        noteUpdated = true;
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
      staged = true;
      await this.moveReadingLink(originalPath,currentPath,originalMarkdown,plan.markdown,vault,originalBook);
      this.advanceProgress(currentPath);
      this.progress = undefined;
      this.pendingFiles.add(normalizeVaultPath(originalPath));
      for (const sourcePath of removedSources) this.pendingAssets.add(sourcePath);
      this.recordPrivateMigration();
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
          if (staged) await this.stageNoteMigration(vault,originalPath,file,originalPath,moveRevision);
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

  private async writeMigrationLinks(file:TFile,path:string,revision:number,before:string,after:string,move?:{edited:boolean}):Promise<void> {
    this.assertStableNoteMove(file,path,revision);
    const {vault}=this.app;
    this.internalMarkdownWrites.add(path);
    try {
      await vault.process(file,current=>{
        this.assertStableNoteMove(file,path,revision);
        if (current!==before) throw new Error("笔记在附件迁移期间被编辑，请重试");
        return after;
      });
      const observed=await vault.read(file);
      if (observed===after) return;
      // A concurrent edit and a damaged write are indistinguishable. Keep
      // both versions off the public tree and only undo the exact bytes read.
      const copy=`${vault.configDir}/plugins/team-core/move-${await sha256Hex(JSON.stringify([path,before,observed]))}.json`;
      const text=JSON.stringify({path,before,observed});
      await vault.adapter.write(copy,text);
      if (await vault.adapter.read(copy)!==text) throw new Error(`迁移恢复副本校验失败：${copy}`);
      if (!move?.edited && observed!==before) await this.undoMigrationLinks(file,path,revision,observed,before);
      throw new Error(`迁移回读不一致，请核对本机副本：${copy}`);
    } finally { this.internalMarkdownWrites.delete(path); }
  }

  private async undoMigrationLinks(file: TFile, path: string, revision: number, expected: string, original: string): Promise<void> {
    this.internalMarkdownWrites.add(path);
    try {
      await this.app.vault.process(file, current => {
        this.assertStableNoteMove(file, path, revision);
        if (current !== expected) throw new Error("笔记在附件迁移期间被编辑，已保留新内容，请检查附件链接");
        return original;
      });
      if (await this.app.vault.read(file)!==original) throw new Error(`恢复原文校验失败：${path}`);
    } finally {
      this.internalMarkdownWrites.delete(path);
    }
  }

  private async moveReadingLink(from:string,to:string,before:string,after:string,vault:BinaryVault,originalBook?:string):Promise<void> {
    const store=this.callbacks.reading?.markdown;
    if (!store) return;
    const source=originalBook ?? parseBookCard(from,readingDocument(before)?.fm)?.ebook;
    const target=parseBookCard(to,readingDocument(after)?.fm)?.ebook;
    if (!source || !target) return;
    const keep=await vault.exists(source);
    if (!keep && source!==target) {
      // A book can be shared before its startup migration has synced. Follow
      // the new key even if the app stops between the move and the next sync.
      const state=this.settings().privateSyncState;
      if (state.readingRetirements?.some(item=>item.ebook===source)) {
        const readingRetirements=state.readingRetirements.map(item=>item.ebook===source ? {...item,ebook:target} : item);
        try {
          await this.persistPrivateSyncState({...state,readingRetirements});
          await store.relocate(source,target,to,keep);
        } catch (error) {
          const latest=this.settings().privateSyncState;
          const restored=latest.readingRetirements?.map(item=>readingRetirements.includes(item) && item.ebook===target
            ? state.readingRetirements?.find(old=>old.path===item.path) ?? item : item);
          await this.persistPrivateSyncState({...latest,readingRetirements:restored});
          throw error;
        }
        return;
      }
    }
    await store.relocate(source,target,to,keep);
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
    // A failed createBinary can leave a readable prefix in assets/. Stage
    // outside both sync trees, then install only verified bytes at a new path.
    const vault = this.createVault();
    const root = downloadRoot(this.app.vault.configDir);
    const temporary = `${root}/${crypto.randomUUID()}.transfer`;
    const expected = { size: data.byteLength, sha256: await sha256Hex(data) };
    await vault.mkdir(root);
    await vault.mkdir(path.slice(0, path.lastIndexOf("/")));
    let staged = false;
    this.internalAssetWrites.add(path);
    try {
      if (vault.stageDownload) {
        await vault.stageDownload(temporary, data);
        staged = true;
      } else {
        staged = true;
        await vault.write(temporary, data);
      }
      if (!await matchesFile(vault, temporary, expected)) throw new Error(`附件暂存校验失败：${path}`);
      const hold = isAssetPath(path) ? `${publicationHolds(this.app.vault.configDir)}/${expected.sha256}` : undefined;
      if (hold) {
        if (await vault.exists(hold)) throw new Error(`附件迁移未完成，请核对：${path}`);
        const record = new TextEncoder().encode(path);
        await vault.write(hold, record.buffer);
        if (new TextDecoder().decode(await vault.read(hold)) !== path) throw new Error(`附件迁移记录校验失败：${path}`);
      }
      try {
        await publishNew(vault, temporary, path, expected);
      } catch (error) {
        // A rename can move the file and then report failure. Only the
        // consumed staging file plus matching bytes justify rollback. A
        // competing file (staging still present) must never be removed.
        if (!await vault.exists(temporary)) await this.discardTransferredAttachment(path);
        if (hold && !await vault.exists(path)) await vault.remove(hold);
        throw error;
      }
      staged = false;
      if (hold) await vault.remove(hold);
    } finally {
      this.internalAssetWrites.delete(path);
      if (staged && await vault.exists(temporary)) await vault.remove(temporary);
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
    // Normalization already moved the source; only infer a missing short link when unique.
    const byName = new Map<string,string | undefined>();
    for (const old of renames.keys()) {
      const name = old.slice(old.lastIndexOf("/")+1);
      byName.set(name, byName.has(name) ? undefined : old);
    }
    for (const {path} of this.app.vault.getFiles()) byName.delete(path.slice(path.lastIndexOf("/")+1));
    const resolveShort = (target:string, source:string) => {
      if (/[\\/]/.test(target)) return;
      return this.app.metadataCache?.getFirstLinkpathDest?.(target,source)?.path ?? byName.get(target);
    };
    const git = this.createRepository();
    const markdownFiles = this.app.vault.getMarkdownFiles().filter(file => isManagedPath(file.path, this.app.vault.configDir, this.sharedPluginIds));
    this.startProgress("更新附件链接", markdownFiles.length, "links");
    let changed = false;
    for (const file of markdownFiles) {
      const source = file.path;
      if (!isManagedPath(source, this.app.vault.configDir, this.sharedPluginIds)) continue;
      const original = await this.app.vault.read(file);
      if (file.path !== source) continue;
      let updated = rewriteEbookBinding(original,source,renames,resolveShort);
      for (const [oldPath, newPath] of renames) updated = rewriteAssetReferences(updated, source, oldPath, newPath,source,resolveShort);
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
    // Track renamed non-hashed ebooks in local-state only (never write private notes during public sync).
    await this.callbacks.reading?.recordEbookRenames(renames);
    return changed;
  }

  private async repairPublicMove(file: TFile, from: string, to: string, revision: number): Promise<void> {
    this.assertPublicReady();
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
    this.emitSnapshot();
  }

  private failure(error: unknown): { state: "offline" | "error"; message: string } {
    return { state: this.isOffline(error) ? "offline" : "error", message: error instanceof Error ? error.message : String(error) };
  }

  /** Called inside the queue. Settle only after all I/O, journal restoration and finally blocks. */
  private async runCommand<T>(command: SyncCommand, work: (id: number, settle: (result: SyncOutcome) => void) => Promise<T>): Promise<T> {
    const settings = this.settings();
    let id: number;
    try { id = this.machine.begin(command, settings.publicSyncTransaction, settings.publicSyncTransactionInvalid); }
    catch (error) { this.emitSnapshot(); throw error; }
    if (this.machine.run?.phase !== "private") this.publicTarget = { ...settings };
    const completion: { outcome: SyncOutcome } = { outcome: "success" };
    try {
      const result = await work(id, value => { completion.outcome = value; });
      const { outcome } = completion;
      if (this.progress && command !== "recover" && (outcome === "success" || (outcome === "uninitialized" && command === "public-clear"))) {
        this.progress = { ...this.progress, overallPercent: 100 };
        this.emitSnapshot();
      }
      this.machine.finish(id, outcome);
      return result;
    } catch (error) {
      const outcome = completion.outcome = this.failure(error);
      // A resolution may already have committed its recovery snapshot. In
      // that case the next action is recovery, not opening the old editor.
      if (command === "resolve" && this.settings().publicSyncTransaction?.phase !== "conflict"
        && this.settings().publicSyncTransaction) this.machine.resolutionRecorded(id);
      this.machine.finish(id, outcome);
      this.logger.error("Synchronization failed", { syncRunId: id, command, error: outcome.message });
      throw error;
    } finally {
      const { outcome } = completion;
      this.publicTarget = undefined;
      this.timeline = undefined;
      this.progress = undefined;
      this.logger.debug("Synchronization settled", { syncRunId: id, command, outcome, state: this.state });
      this.emitSnapshot();
      if (outcome === "deferred") this.scheduleLocalCheck();
    }
  }

  private emitSnapshot(): void {
    try { this.callbacks.onSnapshot(this.snapshot()); }
    catch (error) { this.logger.warn("Unable to display synchronization status", { error: String(error) }); }
  }

  private startProgress(phase: string, total: number, step: SyncStep = "single"): void {
    this.logger.debug("Sync phase started", { phase, total });
    this.timeline?.enter(step);
    this.progress = { phase, current: 0, total, overallPercent: this.timeline?.measure(0, total) ?? 0 };
    this.emitSnapshot();
  }

  private updateProgress(phase: string, current: number, total: number, item?: string): void {
    const safeTotal = Number.isFinite(total) ? Math.max(total, 1) : 1;
    const count = Number.isFinite(current) ? Math.min(Math.max(current, 0), safeTotal) : 0;
    this.progress = {
      phase,
      current: count,
      overallPercent: this.timeline?.measure(count, safeTotal) ?? Math.min(99, Math.floor(100 * count / safeTotal)),
      total: safeTotal,
      item
    };
    this.emitSnapshot();
  }

  private advanceProgress(item?: string): void {
    if (!this.progress) return;
    this.updateProgress(this.progress.phase, this.progress.current + 1, this.progress.total, item);
    this.logger.debug("Sync progress advanced", { phase: this.progress.phase, current: this.progress.current, total: this.progress.total, item });
  }

  private isOffline(error: unknown): boolean {
    if (error instanceof VersionGateError) return false;
    const message = error instanceof Error ? error.message : String(error);
    return /network|offline|fetch|timeout|timed out|failed to fetch|socket hang up|net::ERR_|ECONN|ENOTFOUND|ETIMEDOUT|EPIPE|EAI_AGAIN/i.test(message);
  }
}
