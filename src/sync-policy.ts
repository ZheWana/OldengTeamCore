import { AGENTS_RULES_PATH, FILE_AUTHORS_PATH, MANIFEST_PATH, PRIVATE_FOLDER } from "./constants";
import { isPushReconciliationError } from "./git";
import { SHARED_PLUGIN_STATE_PATH } from "./shared-plugins";
import type { AssetManifestEntry, LocalChangeCategory, PendingPublicMove, TeamCoreSettings } from "./types";
import { isAssetPath, isConfigPath, isManagedPath, isPrivateAssetPath, isPrivatePath, normalizeVaultPath } from "./vault";

export const MAX_PUSH_RECONCILIATION_RETRIES = 2;
export const ATTACHMENT_UPLOAD_CONCURRENCY = 4;

/** Deletions have materially different user impact: knowledge content versus team environment. */
export interface RemoteDeletionGroups {
  knowledgePaths: string[];
  configurationPaths: string[];
  /** Folder roots captured by Obsidian's delete event, for whole-folder undo. */
  folders: string[];
  moves: PendingPublicMove[];
}

export interface RemoteDeletionDecision {
  confirmed: boolean;
  /** Deleted paths selected for restoration from the current Git HEAD. */
  restorePaths: string[];
}

export interface PublicFolderDeletionPaths {
  managedPaths: string[];
  assetPaths: string[];
}

export interface RemoteReconciliationResult {
  conflicts: string[];
  deferred: boolean;
  reconciled?: boolean;
}

/** Shared plugin files and their team-wide enablement/rule state affect every member. */
export function isPublicPluginConfigurationPath(path: string, configDir: string): boolean {
  const normalized = normalizeVaultPath(path);
  return isConfigPath(normalized, configDir)
    || normalized === ".gitignore"
    || normalized === SHARED_PLUGIN_STATE_PATH
    || normalized === AGENTS_RULES_PATH;
}

export async function runWithConcurrency<T>(items: readonly T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  if (!items.length) return;
  const concurrency = Math.max(1, Math.min(limit, items.length));
  let index = 0;
  let failure: { error: unknown } | undefined;
  const runners = Array.from({ length: concurrency }, async () => {
    while (!failure && index < items.length) {
      const current = items[index++];
      try { await worker(current); }
      catch (error) { failure ??= { error }; }
    }
  });
  // Keep the sync lock until every in-flight writer has stopped.
  await Promise.all(runners);
  if (failure) throw failure.error;
}

export function classifyPublicLocalChange(path: string, configDir: string): LocalChangeCategory {
  const normalized = normalizeVaultPath(path);
  if (normalized === MANIFEST_PATH) return "attachments";
  if (normalized === ".gitignore" || normalized === FILE_AUTHORS_PATH || normalized === SHARED_PLUGIN_STATE_PATH
    || normalized === AGENTS_RULES_PATH || isConfigPath(normalized, configDir)) return "settings";
  if (normalized.endsWith(".md")) return "documents";
  return "other";
}

export function groupRemoteDeletionPaths(paths: readonly string[], configDir: string, folders: readonly string[] = []): RemoteDeletionGroups {
  const knowledgePaths: string[] = [];
  const configurationPaths: string[] = [];
  for (const candidate of [...new Set(paths.map(normalizeVaultPath).filter(Boolean))].sort()) {
    if (candidate === ".gitignore" || candidate === FILE_AUTHORS_PATH || candidate === SHARED_PLUGIN_STATE_PATH
      || candidate === AGENTS_RULES_PATH || isConfigPath(candidate, configDir)) configurationPaths.push(candidate);
    else knowledgePaths.push(candidate);
  }
  const allPaths = new Set([...knowledgePaths, ...configurationPaths]);
  const normalizedFolders = [...new Set(folders.map(normalizeVaultPath).filter(Boolean))]
    .filter((folder) => [...allPaths].some((path) => path === folder || path.startsWith(`${folder}/`)))
    .sort();
  return { knowledgePaths, configurationPaths, folders: normalizedFolders, moves: [] };
}

/** Coalesce a chain such as A → B → C into one user-visible A → C move. */
export function mergePendingPublicMove(moves: readonly PendingPublicMove[], sourcePath: string, targetPath: string): PendingPublicMove[] {
  const from = normalizeVaultPath(sourcePath);
  const to = normalizeVaultPath(targetPath);
  if (!from || !to || from === to) return [...moves];
  const next = new Map(moves.map((move) => [move.from, move]));
  let origin = from;
  for (const move of next.values()) {
    if (move.to === from) {
      origin = move.from;
      next.delete(move.from);
      break;
    }
  }
  next.set(origin, { from: origin, to });
  return [...next.values()].filter((move) => move.from !== move.to).sort((left, right) => left.from.localeCompare(right.from));
}

/** Classify a deleted folder's already-indexed descendants in one batch. */
export function classifyPublicFolderDeletionPaths(paths: readonly string[], configDir: string, sharedPluginIds: readonly string[]): PublicFolderDeletionPaths {
  const managedPaths: string[] = [];
  const assetPaths: string[] = [];
  for (const path of [...new Set(paths.map(normalizeVaultPath).filter(Boolean))].sort()) {
    if (isAssetPath(path)) assetPaths.push(path);
    else if (isManagedPath(path, configDir, sharedPluginIds)) managedPaths.push(path);
  }
  return { managedPaths, assetPaths };
}

export function classifyPrivateLocalChange(relativePath: string): LocalChangeCategory {
  const normalized = normalizeVaultPath(relativePath);
  if (isPrivateAssetPath(`${PRIVATE_FOLDER}/${normalized}`)) return "attachments";
  if (normalized.endsWith(".md")) return "documents";
  return "other";
}

export async function pushWithNonFastForwardRetry(
  push: () => Promise<void>,
  reconcile: (attempt: number, maximum: number) => Promise<RemoteReconciliationResult>,
  maximumRetries = MAX_PUSH_RECONCILIATION_RETRIES
): Promise<RemoteReconciliationResult> {
  let retries = 0;
  while (true) {
    try {
      await push();
      return { conflicts: [], deferred: false };
    } catch (error) {
      if (!isPushReconciliationError(error) || retries >= maximumRetries) throw error;
      retries += 1;
      const result = await reconcile(retries, maximumRetries);
      if (result.conflicts.length || result.deferred) return result;
    }
  }
}

export function shouldMaterializeRemoteAttachment(previous: AssetManifestEntry | undefined, current: AssetManifestEntry, localFileExists: boolean): boolean {
  return !localFileExists || !previous || previous.sha256 !== current.sha256 || previous.size !== current.size;
}

export function shouldProtectMismatchedLocalAttachment(
  localFileExists: boolean,
  uploadedBy: string,
  uploadedFrom: string | undefined,
  installationId: string,
  username: string
): boolean {
  if (!localFileExists) return false;
  // New manifest entries carry a durable installation identity. Only legacy
  // entries without that field fall back to the mutable Git display name.
  return uploadedFrom ? uploadedFrom === installationId : uploadedBy === username;
}

export function shouldTrackVaultEvent(path: string, configDir: string, sharedPluginIds: readonly string[]): boolean {
  const normalized = normalizeVaultPath(path);
  return normalized !== MANIFEST_PATH
    && !isPrivatePath(normalized)
    && (isAssetPath(normalized) || isManagedPath(normalized, configDir, sharedPluginIds));
}

/** Private Vault events are local-only unless the optional private sync is enabled. */
export function shouldTrackPrivateSyncEvent(settings: Pick<TeamCoreSettings, "privateSyncEnabled">): boolean {
  return settings.privateSyncEnabled;
}

/**
 * Vault events and internal writers already identify every managed change in
 * a normal cycle. Use those signals to avoid a redundant whole-vault status
 * scan before staging; the staging operation itself still performs the one
 * authoritative scan when a commit is actually required.
 */
export function shouldCommitManagedChanges(signals: {
  pendingNotes: number;
  attachmentsChanged: boolean;
  gitignoreChanged: boolean;
  sharedPluginStateChanged: boolean;
  recoveryCommitPending?: boolean;
}): boolean {
  return signals.pendingNotes > 0
    || signals.attachmentsChanged
    || signals.gitignoreChanged
    || signals.sharedPluginStateChanged
    || Boolean(signals.recoveryCommitPending);
}

export function shouldPublishPrivateDraftRename(
  previousPath: string,
  currentPath: string,
  extension: string,
  configDir: string,
  sharedPluginIds: readonly string[]
): boolean {
  return extension === "md"
    && isPrivatePath(previousPath)
    && isManagedPath(currentPath, configDir, sharedPluginIds);
}

export function takePendingPaths(pending: Set<string>): Set<string> {
  const snapshot = new Set(pending);
  for (const path of snapshot) pending.delete(path);
  return snapshot;
}

export function shouldNormalizeMovedAttachment(previousPath: string, currentPath: string, configDir: string): boolean {
  const previous = normalizeVaultPath(previousPath);
  const current = normalizeVaultPath(currentPath);
  return (isAssetPath(previous) || isPrivateAssetPath(previous))
    && !isConfigPath(current, configDir)
    && isManagedPath(current, configDir);
}
