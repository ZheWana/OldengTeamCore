import { type PublicWorktreeChange } from "./git";
import type { PrivateSettingsUpdate } from "./config";
import type { PendingPublicMove, PrivateSyncState, PublicSyncTransaction, SyncSnapshot } from "./types";
import { type RemoteDeletionDecision, type RemoteDeletionGroups } from "./sync-policy";

export interface SyncCallbacks {
  reading?: import("./reading-state").ReadingState;
  onSnapshot(snapshot: SyncSnapshot): void;
  onNotice(message: string): void;
  onRestartRequired(): void;
  onPrivateSyncState(state: PrivateSyncState): void | Promise<void>;
  onPrivateSettings?(settings: PrivateSettingsUpdate & { privateSyncTargetId?: string }): Promise<void>;
  onPendingDeletionPaths?(paths: string[]): void | Promise<void>;
  onPendingDeletionFolders?(folders: string[]): void | Promise<void>;
  onPendingPublicMoves?(moves: PendingPublicMove[]): void | Promise<void>;
  onPublicSyncTransaction?(transaction: PublicSyncTransaction | undefined): void | Promise<void>;
  confirmRemoteDeletions?(groups: RemoteDeletionGroups): Promise<RemoteDeletionDecision>;
  confirmPublicConfigurationChanges?(changes: readonly PublicWorktreeChange[]): Promise<boolean>;
}
