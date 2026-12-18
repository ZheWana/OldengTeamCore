import { TFile, type App } from "obsidian";
import { type SyncStep } from "./sync-progress";
import { GitRepository, type ConflictEditorSession, type ConflictResolution } from "./git";
import { createEmptyManifest, readManifest } from "./manifest";
import type { AssetManifest, Logger, PublicSyncTransaction, SyncProgress, SyncSnapshot, SyncState, TeamCoreSettings } from "./types";
import { hashFromAssetPath, isAssetPath, normalizeVaultPath, type BinaryVault } from "./vault";
import { readSharedPluginIds } from "./shared-plugins";
import { type RemoteReconciliationResult } from "./sync-policy";
import { sha256VaultFile } from "./attachment-planner";
import type { SyncCallbacks } from "./sync-callbacks";

interface SyncConflictHost {
  runExclusive<T>(operation: () => Promise<T>): Promise<T>;
  createVault(): BinaryVault;
  sharedPluginIds: string[];
  readonly app: App;
  createRepository(vault?: BinaryVault, settings?: TeamCoreSettings, sharedPluginIds?: readonly string[]): GitRepository;
  readonly settings: () => TeamCoreSettings;
  withInternalManagedWrites<T>(paths: readonly string[], operation: () => Promise<T>): Promise<T>;
  persistPublicSyncTransaction(transaction: PublicSyncTransaction | undefined): Promise<void>;
  applySharedPluginState(vault: BinaryVault): Promise<boolean>;
  recordSharedPluginChange(before: readonly string[], after: readonly string[], enabledStateChanged?: boolean): boolean;
  readonly pendingFiles: Set<string>;
  lastError: string;
  progress: SyncProgress | undefined;
  setState(state: SyncState): void;
  runCycle(force: boolean, onConfirmationRequired?: () => void): Promise<void>;
  snapshot(): SyncSnapshot;
  readonly logger: Logger;
  hasPublicStagedChanges: boolean;
  readonly callbacks: SyncCallbacks;
  reconcileMergedRemote(git: GitRepository, vault: BinaryVault, manifestBeforeRemote: AssetManifest, previousSharedPluginIds?: string[]): Promise<void>;
  readonly pendingAssets: Set<string>;
  fullAttachmentScanPending: boolean;
  recoveryCommitPending: boolean;
  startProgress(phase: string, total: number, step?: SyncStep): void;
  advanceProgress(item?: string): void;
  publicRecoveryCheckComplete: boolean;
  recoveryAttachmentCheckComplete: boolean;
}

export class SyncConflict {
  constructor(private readonly host: SyncConflictHost) {}

  async getConflictEditorSession(): Promise<ConflictEditorSession> {
    return this.host.runExclusive(async () => {
      const vault = this.host.createVault();
      this.host.sharedPluginIds = await readSharedPluginIds(vault, this.host.app.vault.configDir);
      const git = this.host.createRepository(vault);
      return git.getConflictEditorSession();
    });
  }

  async resolveConflicts(resolutions: readonly ConflictResolution[]): Promise<SyncSnapshot> {
    await this.host.runExclusive(async () => {
      const vault = this.host.createVault();
      const previousSharedPluginIds = [...this.host.sharedPluginIds];
      this.host.sharedPluginIds = await readSharedPluginIds(vault, this.host.app.vault.configDir);
      const git = this.host.createRepository(vault);
      const transaction = this.host.settings().publicSyncTransaction;
      if (transaction?.phase === "conflict" && transaction.stashOid) {
        const paths = await git.teamCoreStashPaths(transaction.stashOid);
        await this.host.withInternalManagedWrites(paths, () => git.resolveConflicts(resolutions));
        await this.host.persistPublicSyncTransaction({ ...transaction, phase: "restored" });
        await git.dropTeamCoreStash(transaction.id, transaction.stashOid);
        await this.host.persistPublicSyncTransaction(undefined);
      } else {
        await git.resolveConflicts(resolutions);
      }
      this.host.sharedPluginIds = await readSharedPluginIds(vault, this.host.app.vault.configDir);
      const enabledStateChanged = await this.host.applySharedPluginState(vault);
      this.host.recordSharedPluginChange(previousSharedPluginIds, this.host.sharedPluginIds, enabledStateChanged);
      for (const { path } of resolutions) this.host.pendingFiles.delete(path);
      this.host.lastError = "";
      this.host.progress = undefined;
      this.host.setState("local-changes");
    });
    await this.host.runCycle(true);
    return this.host.snapshot();
  }

  /** Resume an interrupted pull-first transaction before normal state detection. */
  async recoverPublicSyncTransaction(): Promise<void> {
    await this.host.runExclusive(async () => {
      const transaction = this.host.settings().publicSyncTransaction;
      if (!transaction) return;
      const vault = this.host.createVault();
      const git = this.host.createRepository(vault);
      if (!(await git.exists())) {
        this.host.logger.warn("Pending pull-first transaction retained because the local Git repository is unavailable", { transactionId: transaction.id, phase: transaction.phase });
        return;
      }
      const stashOid = await git.findTeamCoreStash(transaction.id, transaction.stashOid);
      if (!stashOid) {
        if (transaction.phase === "preparing") {
          await this.host.persistPublicSyncTransaction(undefined);
          return;
        }
        if (transaction.phase === "restored") {
          await this.host.persistPublicSyncTransaction(undefined);
          return;
        }
        throw new Error("检测到未完成同步事务，但对应的 Team Core 暂存不存在；已停止同步以保护本地修改");
      }
      if (transaction.phase === "conflict") {
        const conflicts = await git.conflictedFiles();
        if (!conflicts.length) throw new Error("同步事务记录为冲突状态，但冲突恢复记录不存在");
        this.host.logger.warn("Interrupted pull-first transaction is waiting for conflict resolution", { transactionId: transaction.id, files: conflicts });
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
          await this.host.persistPublicSyncTransaction({ ...transaction, stashOid, phase: "restoring" });
          await this.host.withInternalManagedWrites(restorePaths, () => git.applyTeamCoreStash(transaction.id, stashOid));
          await this.host.persistPublicSyncTransaction({ ...transaction, stashOid, phase: "restored" });
          await git.dropTeamCoreStash(transaction.id, stashOid);
          await this.host.persistPublicSyncTransaction(undefined);
          this.host.hasPublicStagedChanges = await git.hasStagedPublicChanges();
          this.host.callbacks.onNotice("已恢复上次在拉取前暂存的本地修改；请再次同步以继续拉取远端。");
          return;
        }
        // HEAD advanced before the phase write completed. Re-run the
        // idempotent post-merge materialization and continue the replay.
        await this.host.reconcileMergedRemote(git, vault, createEmptyManifest());
      }
      if (!mergedOid) {
        const replay = await git.planTeamCoreStashReplay(transaction.id, stashOid);
        if (replay.conflicts.length) {
          await this.host.persistPublicSyncTransaction({ ...transaction, stashOid, remoteOid: replay.remoteOid, phase: "conflict" });
          this.host.logger.warn("Recovered pull-first transaction now requires conflict resolution", { transactionId: transaction.id, files: replay.conflicts });
          return;
        }
        if (!replay.mergedOid) throw new Error("恢复同步事务时没有生成三方结果快照");
        mergedOid = replay.mergedOid;
        await this.host.persistPublicSyncTransaction({ ...transaction, stashOid, remoteOid: replay.remoteOid, mergedOid, phase: "restoring" });
      }
      const restorePaths = await git.teamCoreStashPaths(stashOid);
      await this.host.withInternalManagedWrites(restorePaths, () => git.applyTeamCoreMergedSnapshot(mergedOid));
      if (!await git.isTeamCoreMergedSnapshotApplied(mergedOid)) {
        throw new Error("未完成同步事务只恢复了部分三方合并结果；已保留快照，拒绝自动重复覆盖");
      }
      const sharedPluginIdsBeforeReplay = [...this.host.sharedPluginIds];
      this.host.sharedPluginIds = await readSharedPluginIds(vault, this.host.app.vault.configDir);
      const enabledStateChanged = await this.host.applySharedPluginState(vault);
      this.host.recordSharedPluginChange(sharedPluginIdsBeforeReplay, this.host.sharedPluginIds, enabledStateChanged);
      await this.host.persistPublicSyncTransaction({ ...transaction, stashOid, mergedOid, phase: "restored" });
      await git.dropTeamCoreStash(transaction.id, stashOid);
      await this.host.persistPublicSyncTransaction(undefined);
      this.host.hasPublicStagedChanges = await git.hasStagedPublicChanges();
      this.host.logger.warn("Recovered interrupted pull-first transaction", { transactionId: transaction.id, phase: transaction.phase });
      this.host.callbacks.onNotice("已继续完成上次中断的远端合并，并恢复本地待同步修改。");
    });
  }

  async mergeFetchedRemote(git: GitRepository, vault: BinaryVault, manifestBeforeRemote: AssetManifest, allowStashedLocalSignals = false): Promise<RemoteReconciliationResult> {
    // A note may be edited while fetch is in flight. Defer the merge so the
    // next cycle commits that event-derived edit before checkout can
    // materialize remote data. Full worktree recovery is an explicit startup
    // boundary, not part of every incremental merge.
    if (!allowStashedLocalSignals && (this.host.hasPublicStagedChanges || this.host.pendingFiles.size || this.host.pendingAssets.size || this.host.fullAttachmentScanPending || this.host.recoveryCommitPending)) {
      return { conflicts: [], deferred: true };
    }
    this.host.startProgress("合并远端更改", 1, "merge");
    const previousSharedPluginIds = [...this.host.sharedPluginIds];
    const changedPathsStartedAt = Date.now();
    const remoteWritePaths = await git.remoteChangedPaths();
    this.host.logger.debug("Remote changed paths calculated", {
      durationMs: Date.now() - changedPathsStartedAt,
      count: remoteWritePaths.length
    });
    const mergeStartedAt = Date.now();
    const merge = await this.host.withInternalManagedWrites(remoteWritePaths, () => git.mergeRemote());
    this.host.logger.debug("Git remote merge completed", {
      durationMs: Date.now() - mergeStartedAt,
      merged: merge.merged,
      conflicts: merge.conflicts.length,
      materializedPathCount: remoteWritePaths.length
    });
    this.host.advanceProgress();
    if (merge.conflicts.length) return { conflicts: merge.conflicts, deferred: false };
    await this.host.reconcileMergedRemote(git, vault, manifestBeforeRemote, previousSharedPluginIds);
    return { conflicts: [], deferred: false };
  }

  /**
   * Establishes a single authoritative recovery boundary after startup or an
   * unexpected dirty-worktree guard. Vault events are fast but ephemeral; Git
   * status is the source of truth when those events may have been missed.
   */
  async recoverLocalWorktree(git: GitRepository, vault: BinaryVault): Promise<boolean> {
    let recoveredPublicChanges = false;
    if (!this.host.publicRecoveryCheckComplete) {
      const recovery = await git.recoverManagedWorktree();
      if (recovery.hasChanges) {
        await git.stageManagedChanges();
        for (const path of recovery.changedManagedPaths) if (path.endsWith(".md")) this.host.pendingFiles.add(path);
        this.host.hasPublicStagedChanges = await git.hasStagedPublicChanges();
      }
      recoveredPublicChanges = recovery.hasChanges;
      this.host.publicRecoveryCheckComplete = true;
    }
    this.host.recoveryCommitPending = false;

    if (!this.host.recoveryAttachmentCheckComplete) {
      if (await this.requiresAttachmentReconciliation(vault)) this.host.fullAttachmentScanPending = true;
      this.host.recoveryAttachmentCheckComplete = true;
    }
    return recoveredPublicChanges || this.host.fullAttachmentScanPending;
  }

  /**
   * Authoritative recovery validation. It intentionally hashes every public
   * attachment once: a same-sized external overwrite can otherwise retain a
   * valid-looking content-addressed filename and evade event recovery.
   */
  async requiresAttachmentReconciliation(vault: BinaryVault): Promise<boolean> {
    const manifest = await readManifest(vault);
    const lazy = this.host.settings().lazyAttachments;
    for (const [path, entry] of Object.entries(manifest.files)) {
      const file = this.host.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) {
        if (lazy) continue;
        return true;
      }
      if (hashFromAssetPath(path) !== entry.sha256 || file.stat.size !== entry.size) return true;
    }
    for (const file of this.host.app.vault.getFiles()) {
      const path = normalizeVaultPath(file.path);
      if (!isAssetPath(path)) continue;
      const expectedHash = hashFromAssetPath(path);
      const entry = manifest.files[path];
      if (!expectedHash || !entry || entry.sha256 !== expectedHash || entry.size !== file.stat.size) return true;
      if (await sha256VaultFile(vault, path, file.stat.size) !== entry.sha256) return true;
    }
    return false;
  }

  enterConflict(conflicts: string[], notify = true): void {
    this.host.progress = undefined;
    this.host.lastError = `待解决的 Git 冲突：${conflicts.join(", ")}`;
    if (notify) this.host.callbacks.onNotice(`检测到 Git 冲突：${conflicts.join(", ")}。已停止推送，请先解决冲突。`);
    this.host.setState("conflict");
  }
}
