export type SyncState =
  | "uninitialized"
  | "synced"
  | "local-changes"
  | "syncing"
  | "conflict"
  | "offline"
  | "error";

export type PrivateSyncProvider = "webdav" | "s3";
export type AttachmentStorageProvider = "webdav" | "s3";

export interface PrivateSyncEntry {
  sha256?: string;
  size?: number;
  updatedAt?: number;
  deletedAt?: number;
  /** Immutable remote object path. Legacy entries use their original path. */
  objectKey?: string;
}

export interface ReadingRetirement {
  path:string;
  ebook:string;
  minutes:number;
  updatedAt:number;
}

export interface PrivateSyncState {
  version: 1;
  entries: Record<string, PrivateSyncEntry>;
  /** Runtime-only quarantine: never write over a journal that failed to load. */
  unavailable?: true;
  /** A complete local baseline has been established at least once. */
  baselineEstablished?: boolean;
  /** Missed events require a full comparison against the retained baseline. */
  fullScanPending?: boolean;
  /** Older versions always used the bucket root, even with a configured prefix. */
  s3Prefix?: string;
  /** Local generation of the storage target, also saved with its configuration. */
  targetId?: string;
  /**
   * Local paths changed since the last confirmed private-sync baseline. This
   * journal survives a plugin reload so routine synchronization can inspect
   * only changed files instead of hashing the whole private workspace.
   */
  pendingPaths?: string[];
  /** Retirements may only publish together with the verified reading ledger. */
  readingRetirements?: ReadingRetirement[];
  /** A migration may have no file source (local-state only). */
  readingMigrationPending?: true;
}

export interface TeamCoreSettings {
  gitUrl: string;
  gitUsername: string;
  gitPassword: string;
  s3Endpoint: string;
  s3Region: string;
  s3Bucket: string;
  s3Prefix: string;
  s3AccessKey: string;
  s3SecretKey: string;
  /** Shared public-attachment object store. Existing installs stay on S3. */
  attachmentStorageProvider: AttachmentStorageProvider;
  attachmentWebdavUrl: string;
  attachmentWebdavUsername: string;
  attachmentWebdavPassword: string;
  autoSync: boolean;
  /** Sliding quiet window before an automatic sync is allowed to start. */
  autoSyncIdleMs: number;
  authorDisplayMappings: Record<string, string>;
  privateSyncEnabled: boolean;
  privateSyncWithTeam: boolean;
  privateSyncProvider: PrivateSyncProvider;
  privateWebdavUrl: string;
  privateWebdavUsername: string;
  privateWebdavPassword: string;
  privateS3Endpoint: string;
  privateS3Region: string;
  privateS3Bucket: string;
  privateS3Prefix: string;
  privateS3AccessKey: string;
  privateS3SecretKey: string;
  privateSyncState: PrivateSyncState;
  /** Stable, local-only installation identity. It is never shared in configuration bundles. */
  installationId: string;
  /** Public paths deleted locally and awaiting explicit remote-impact confirmation. */
  pendingDeletionPaths: string[];
  /** Deleted public folders, retained so confirmation can restore a whole folder at once. */
  pendingDeletionFolders: string[];
  /** Public Vault rename events awaiting an explicit sync-impact acknowledgement. */
  pendingPublicMoves: PendingPublicMove[];
  /**
   * Local-only checkpoint for the pull-first public synchronization transaction.
   * It deliberately references a Git stash rather than carrying note bytes in
   * data.json, so an interrupted operation can be recovered without copying
   * the knowledge base into plugin settings.
   */
  publicSyncTransaction?: PublicSyncTransaction;
  /** Runtime only: preserve the malformed checkpoint on disk for recovery. */
  publicSyncTransactionInvalid?: true;
  /** Download remote attachments on demand when opening a note instead of eagerly during sync. */
  lazyAttachments: boolean;
  /** Enable local-only loopback MCP server (127.0.0.1) for external AI agents on desktop. */
  aiBridgeEnabled: boolean;
  editorParagraphSpacing: "default" | "comfortable" | "relaxed";
  aiClientMode: "mcp" | "cli";
  aiCliProvider: "claude" | "opencode" | "codex" | "custom";
  aiCliCommand: string;
  aiCliExtraArgs: string;
  /** Allow external AI agents to perform write actions (author updates, private note edits, sync). */
  aiBridgeAllowWrite: boolean;
  /** Allow external AI agents to access and manage notes under the private folder. */
  aiBridgeAllowPrivateNotes: boolean;
  /** Optional HTTPS endpoint hosting an end-to-end encrypted team configuration envelope. */
  remoteConfigUrl: string;
  /** Local-only private note path where pulled inbox items are inserted. */
  inboxTargetNotePath: string;
  inboxTargetMode?: "note" | "board";
  /** Local-only target heading or Kanban column name inside inboxTargetNotePath (empty = append to end). */
  inboxTargetSection: string;
  /** Local-only target heading or Kanban column name for `/反馈` items (empty = follow inboxTargetSection). */
  inboxFeedbackSection: string;
  /** Local-only remembered view mode ("kanban" | "markdown") per Kanban-formatted file path. */
  kanbanPreferredModes: Record<string, "kanban" | "markdown">;
  /** Local-only persistent bearer token for browser Clipper extension pairing. */
  clipperToken: string;
  /** Optional custom OpenAI-compatible TTS endpoint (empty = auto companion Edge-TTS or system voice). */
  ttsEndpoint: string;
  /** Optional API key for custom TTS endpoint. */
  ttsApiKey: string;
  /** Optional model name for custom OpenAI-compatible TTS endpoint. */
  ttsModel: string;
}

export const DEFAULT_SETTINGS: TeamCoreSettings = {
  gitUrl: "",
  gitUsername: "",
  gitPassword: "",
  s3Endpoint: "",
  s3Region: "",
  s3Bucket: "",
  s3Prefix: "",
  s3AccessKey: "",
  s3SecretKey: "",
  attachmentStorageProvider: "s3",
  attachmentWebdavUrl: "",
  attachmentWebdavUsername: "",
  attachmentWebdavPassword: "",
  autoSync: false,
  autoSyncIdleMs: 60_000,
  authorDisplayMappings: {},
  privateSyncEnabled: false,
  privateSyncWithTeam: false,
  privateSyncProvider: "webdav",
  privateWebdavUrl: "",
  privateWebdavUsername: "",
  privateWebdavPassword: "",
  privateS3Endpoint: "",
  privateS3Region: "",
  privateS3Bucket: "",
  privateS3Prefix: "",
  privateS3AccessKey: "",
  privateS3SecretKey: "",
  privateSyncState: { version: 1, entries: {}, baselineEstablished: false, pendingPaths: [] },
  installationId: "",
  pendingDeletionPaths: [],
  pendingDeletionFolders: [],
  pendingPublicMoves: [],
  publicSyncTransaction: undefined,
  lazyAttachments: true,
  aiBridgeEnabled: true,
  editorParagraphSpacing: "comfortable",
  aiClientMode: "mcp",
  aiCliProvider: "claude",
  aiCliCommand: "",
  aiCliExtraArgs: "",
  aiBridgeAllowWrite: true,
  aiBridgeAllowPrivateNotes: true,
  remoteConfigUrl: "",
  inboxTargetNotePath: "私人笔记/灵感收件箱.md",
  inboxTargetSection: "",
  inboxFeedbackSection: "",
  kanbanPreferredModes: {},
  clipperToken: "",
  ttsEndpoint: "",
  ttsApiKey: "",
  ttsModel: ""
};

export interface PendingPublicMove {
  from: string;
  to: string;
}


export interface PublicSyncTransaction {
  version: 1;
  id: string;
  /** Local HEAD before starting integration or creating a temporary stash. */
  baseOid: string;
  /** Git's temporary-stash lifecycle; persisted before each non-idempotent step. */
  phase: "preparing" | "stashed" | "integrating" | "remote-merged" | "restoring" | "conflict" | "restored";
  startedAt: string;
  stashOid?: string;
  /** Fetched/integrated remote HEAD used as the three-way replay target. */
  remoteOid?: string;
  /** Durable, unreferenced merge commit whose tree is safe to materialize idempotently. */
  mergedOid?: string;
}

export interface AssetManifestEntry {
  sha256: string;
  size: number;
  mime: string;
  uploadedAt: string;
  uploadedBy: string;
  /** Stable installation ID of the uploader, when produced by a current client. */
  uploadedFrom?: string;
}

export interface AssetManifest {
  version: 1;
  files: Record<string, AssetManifestEntry>;
  /**
   * Shared deletion tombstones for content-addressed attachment objects.
   * These belong to the Git-tracked manifest rather than plugin-local state,
   * so every member uses the same 30-day recovery window.
   */
  retired: Record<string, AssetRetentionRecord>;
}

export interface AssetRetentionRecord {
  sha256: string;
  size: number;
  markedAt: string;
}

export interface CommitSummary {
  oid: string;
  shortOid: string;
  parents: string[];
  message: string;
  author: string;
  email: string;
  timestamp: number;
  files?: string[];
}

export interface CommitDocumentChange {
  path: string;
  status: "added" | "modified" | "deleted";
  previousLineCount?: number;
  currentLineCount?: number;
}

export interface CommitPluginChange {
  name: string;
  version?: string;
  changedFileCount: number;
}

/**
 * Human-facing categories for one commit. Paths remain in the Git layer so
 * callers can render document names without exposing implementation files.
 */
export interface CommitChangeDetails {
  markdownPaths: string[];
  documentChanges: CommitDocumentChange[];
  pluginNames: string[];
  pluginChanges: CommitPluginChange[];
  attachmentDocumentPaths: string[];
  hasUnassociatedAttachmentChanges: boolean;
  sharedPluginStateChanged: boolean;
  fileAuthorsChanged: boolean;
  sharedPluginRulesChanged: boolean;
  hasOtherChanges: boolean;
}

export interface ReferenceInfo {
  path: string;
  references: string[];
  count: number;
  orphan: boolean;
}

export interface SyncSnapshot {
  state: SyncState;
  run?: import("./sync-machine").SyncRun;
  areas?: { public: import("./sync-machine").SyncStatus; private?: import("./sync-machine").SyncStatus };
  publicHead?: string;
  lastError?: string;
  lastSyncAt?: number;
  currentAuthor?: string;
  pendingFiles: string[];
  pendingAssets?: string[];
  /** Areas currently reporting local changes; derived from Git/private journal. */
  localChangeAreas?: Array<"public" | "private">;
  progress?: SyncProgress;
}

export type LocalChangeArea = "public" | "private";
export type LocalChangeCategory = "documents" | "attachments" | "settings" | "other";
export type LocalChangeStatus = "added" | "modified" | "deleted" | "pending";

/** One local change awaiting either public Git or private-note synchronization. */
export interface LocalChangeItem {
  path: string;
  area: LocalChangeArea;
  category: LocalChangeCategory;
  status: LocalChangeStatus;
}

/** Read-only view model for the local-changes page. */
export interface LocalChangeSnapshot {
  publicChanges: LocalChangeItem[];
  privateChanges: LocalChangeItem[];
  privateSyncEnabled: boolean;
}

export interface SyncProgress {
  /** Monotone across all phases of the current operation. */
  overallPercent: number;
  phase: string;
  current: number;
  total: number;
  item?: string;
}

export interface Logger {
  debug(message: string, details?: unknown): void;
  warn(message: string, details?: unknown): void;
  error(message: string, details?: unknown): void;
}
