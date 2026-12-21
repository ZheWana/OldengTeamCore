import { TFile, type App } from "obsidian";
import { type SyncStep } from "./sync-progress";
import { GitRepository, type ConflictEditorSession, type ConflictResolution } from "./git";
import { createEmptyManifest, readManifest } from "./manifest";
import type { AssetManifest, Logger, PublicSyncTransaction, TeamCoreSettings } from "./types";
import { recoveryAction } from "./sync-machine";
import { hashFromAssetPath, isAssetPath, normalizeVaultPath, sha256VaultFile, type BinaryVault } from "./vault";
import { readSharedPluginIds } from "./shared-plugins";
import { type RemoteReconciliationResult } from "./sync-policy";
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
  createPublicSyncTransaction(baseOid: string): PublicSyncTransaction;
  applySharedPluginState(vault: BinaryVault): Promise<boolean>;
  recordSharedPluginChange(before: readonly string[], after: readonly string[], enabledStateChanged?: boolean): boolean;
  readonly pendingFiles: Set<string>;
  readonly logger: Logger;
  hasPublicStagedChanges: boolean;
  readonly callbacks: SyncCallbacks;
  reconcileMergedRemote(git: GitRepository, vault: BinaryVault, manifestBeforeRemote: AssetManifest, previousSharedPluginIds?: string[]): Promise<void>;
  readonly pendingAssets: Set<string>;
  fullAttachmentScanPending: boolean;
  readonly recoveryCommitPending: boolean;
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
      const transaction = this.host.settings().publicSyncTransaction;
      if (transaction?.phase === "conflict") await git.verifyReplayConflict(transaction);
      return git.getConflictEditorSession();
    });
  }

  async resolveConflicts(resolutions: readonly ConflictResolution[]): Promise<void> {
    const vault = this.host.createVault();
    const previousSharedPluginIds = [...this.host.sharedPluginIds];
    this.host.sharedPluginIds = await readSharedPluginIds(vault, this.host.app.vault.configDir);
    const git = this.host.createRepository(vault);
    const transaction = this.host.settings().publicSyncTransaction;
    if (transaction?.phase === "conflict") {
      const { id, stashOid } = transaction;
      if (!stashOid) throw new Error("冲突记录缺少同步暂存");
      const paths = await git.teamCoreStashPaths(stashOid);
      await this.host.withInternalManagedWrites(paths, () => git.resolveConflicts(resolutions, {
        replay: transaction,
        save: (remoteOid, mergedOid) => this.host.persistPublicSyncTransaction({ ...transaction, remoteOid, mergedOid, phase: "restoring" })
      }));
      await this.host.persistPublicSyncTransaction({ ...transaction, phase: "restored" });
      await git.dropTeamCoreStash(id, stashOid);
      await this.host.persistPublicSyncTransaction(undefined);
    } else {
      await git.resolveConflicts(resolutions, { save: (base, target) => this.recordIntegration(base, target) });
      await this.host.persistPublicSyncTransaction(undefined);
    }
    this.host.sharedPluginIds = await readSharedPluginIds(vault, this.host.app.vault.configDir);
    const enabledStateChanged = await this.host.applySharedPluginState(vault);
    this.host.recordSharedPluginChange(previousSharedPluginIds, this.host.sharedPluginIds, enabledStateChanged);
    for (const { path } of resolutions) this.host.pendingFiles.delete(path);
    this.host.hasPublicStagedChanges = await git.hasStagedPublicChanges();
  }

  private async recordIntegration(baseOid: string, remoteOid: string): Promise<void> {
    const transaction = this.host.settings().publicSyncTransaction ?? this.host.createPublicSyncTransaction(baseOid);
    if (transaction.baseOid !== baseOid) throw new Error("本地提交与同步事务不匹配，已暂停合并");
    await this.host.persistPublicSyncTransaction({ ...transaction, phase: "integrating", remoteOid });
  }

  /** Resume an interrupted pull-first transaction before normal state detection. */
  async recoverPublicSyncTransaction(): Promise<void> {
    const transaction = this.host.settings().publicSyncTransaction;
    if (!transaction) return;
    const vault = this.host.createVault();
    const git = this.host.createRepository(vault);
    if (!(await git.exists())) {
      this.host.logger.warn("Pending pull-first transaction retained because the local Git repository is unavailable", { transactionId: transaction.id, phase: transaction.phase });
      return;
    }
    const stashOid = await git.findTeamCoreStash(transaction.id, transaction.stashOid, transaction.baseOid);
    if (stashOid && !transaction.stashOid && transaction.phase !== "preparing") throw new Error("同步事务出现意外的暂存引用，已停止恢复");
    const action = recoveryAction(transaction, !!stashOid);
    if (action === "integrate") {
      const { baseOid, remoteOid } = transaction;
      if (!remoteOid) throw new Error("同步事务缺少合并目标");
      await git.integrateCommit(baseOid, remoteOid);
      if ((await git.conflictedFiles()).length) throw new Error("合并完成后仍存在未解决的冲突，已保留恢复点");
      await this.host.reconcileMergedRemote(git, vault, createEmptyManifest());
      if (!stashOid) {
        await this.host.persistPublicSyncTransaction(undefined);
        return;
      }
    }
    if (action === "clear" || action === "drop") {
      if (stashOid) await git.dropTeamCoreStash(transaction.id, stashOid);
      await this.host.persistPublicSyncTransaction(undefined);
      return;
    }
    if (!stashOid) throw new Error("无法读取同步暂存");
    if (action === "conflict") {
      const conflicts = await git.verifyReplayConflict(transaction);
      this.host.logger.warn("Interrupted pull-first transaction is waiting for conflict resolution", { transactionId: transaction.id, files: conflicts });
      return;
    }

    let mergedOid = transaction.mergedOid;
    const currentHead = await git.headOid();
    if (!currentHead) throw new Error("无法读取未完成同步事务的当前 HEAD");
    if (transaction.remoteOid && currentHead !== transaction.remoteOid) throw new Error("恢复期间 HEAD 已变化，已保留同步暂存");
    if (transaction.phase === "preparing" || transaction.phase === "stashed" || (transaction.phase === "restoring" && !mergedOid && !transaction.remoteOid)) {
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
    if ((await git.conflictedFiles()).length) await git.verifyReplayConflict(transaction);
    await this.host.withInternalManagedWrites(restorePaths, () => git.applyTeamCoreMergedSnapshot(mergedOid, currentHead, stashOid));
    if (!await git.isTeamCoreMergedSnapshotApplied(mergedOid)) {
      throw new Error("未完成同步事务只恢复了部分三方合并结果；已保留快照，拒绝自动重复覆盖");
    }
    await git.clearReplayConflict(transaction.id, stashOid);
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
    const merge = await this.host.withInternalManagedWrites(remoteWritePaths, () => git.mergeRemote(
      (base, target) => this.recordIntegration(base, target)
    ));
    this.host.logger.debug("Git remote merge completed", {
      durationMs: Date.now() - mergeStartedAt,
      merged: merge.merged,
      conflicts: merge.conflicts.length,
      materializedPathCount: remoteWritePaths.length
    });
    this.host.advanceProgress();
    if (merge.conflicts.length) return { conflicts: merge.conflicts, deferred: false };
    await this.host.reconcileMergedRemote(git, vault, manifestBeforeRemote, previousSharedPluginIds);
    if (!allowStashedLocalSignals && this.host.settings().publicSyncTransaction?.phase === "integrating") {
      await this.host.persistPublicSyncTransaction(undefined);
    }
    return { conflicts: [], deferred: false, reconciled: true };
  }

  /**
   * Establishes a single authoritative recovery boundary after startup or an
   * unexpected dirty-worktree guard. Vault events are fast but ephemeral; Git
   * status is the source of truth when those events may have been missed.
   */
  async recoverLocalWorktree(git: GitRepository, vault: BinaryVault, mark?: (stage: string) => void): Promise<boolean> {
    let recoveredPublicChanges = false;
    if (!this.host.publicRecoveryCheckComplete) {
      const recovery = await git.recoverManagedWorktree();
      mark?.("recoverManagedWorktree");
      if (recovery.hasChanges) {
        const stageStart=performance.now();
        const stagedPaths=await git.stageManagedChanges([], recovery.pathsToStage);
        this.host.logger.debug("Managed recovery staging",{
          scannedFiles:recovery.scannedFiles,
          stagedChanges:stagedPaths.length,
          totalMs:Math.round(performance.now()-stageStart)
        });
        const staged = await git.listPublicStagedChanges(true);
        for (const { path } of staged) if (path.endsWith(".md")) this.host.pendingFiles.add(path);
        this.host.hasPublicStagedChanges = staged.length > 0;
        mark?.("stageRecoveredChanges");
      }
      recoveredPublicChanges = recovery.hasChanges;
      this.host.publicRecoveryCheckComplete = true;
    }

    if (!this.host.recoveryAttachmentCheckComplete) {
      if (await this.requiresAttachmentReconciliation(vault)) this.host.fullAttachmentScanPending = true;
      mark?.("attachmentCheck");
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

}
