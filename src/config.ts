import type { PrivateSyncEntry, PrivateSyncState, PublicSyncTransaction, TeamCoreSettings } from "./types";
import { DEFAULT_SETTINGS } from "./types";
import { base64UrlDecodeBytes, base64UrlEncodeBytes } from "./crypto";
import { normalizeAuthorDisplayMappings } from "./author-display";
import { isPrivatePath, normalizeVaultPath } from "./vault";
import { compressSync, decompressSync, strFromU8, strToU8 } from "fflate/browser";

const IMPORT_VERSION = 1;
const COMPRESSED_PREFIX = "tc1.";
const PRIVATE_COMPRESSED_PREFIX = "tcp1.";

type SharedSettings = Pick<TeamCoreSettings,
  | "gitUrl"
  | "gitUsername"
  | "gitPassword"
  | "s3Endpoint"
  | "s3Region"
  | "s3Bucket"
  | "s3Prefix"
  | "s3AccessKey"
  | "s3SecretKey"
  | "attachmentStorageProvider"
  | "attachmentWebdavUrl"
  | "attachmentWebdavUsername"
  | "attachmentWebdavPassword"
  | "autoSync"
  | "autoSyncIdleMs"
  | "authorDisplayMappings">;

interface ImportBundle {
  version: 1;
  settings: Omit<SharedSettings, "gitUsername" | "autoSync">;
}

function selectSettings(settings: TeamCoreSettings): SharedSettings {
  return {
    gitUrl: settings.gitUrl,
    gitUsername: settings.gitUsername,
    gitPassword: settings.gitPassword,
    s3Endpoint: settings.s3Endpoint,
    s3Region: settings.s3Region,
    s3Bucket: settings.s3Bucket,
    s3Prefix: settings.s3Prefix,
    s3AccessKey: settings.s3AccessKey,
    s3SecretKey: settings.s3SecretKey,
    attachmentStorageProvider: settings.attachmentStorageProvider,
    attachmentWebdavUrl: settings.attachmentWebdavUrl,
    attachmentWebdavUsername: settings.attachmentWebdavUsername,
    attachmentWebdavPassword: settings.attachmentWebdavPassword,
    autoSync: settings.autoSync,
    autoSyncIdleMs: settings.autoSyncIdleMs,
    authorDisplayMappings: settings.authorDisplayMappings
  };
}

function sharedSettings(settings: TeamCoreSettings): ImportBundle {
  const { gitUsername: _ignored, autoSync: _localAutoSync, ...general } = selectSettings(settings);
  return { version: IMPORT_VERSION, settings: general };
}

function encodeBundle(prefix: string, bundle: ImportBundle | PrivateImportBundle): string {
  // Export strings identify the configuration, not the time it was copied.
  const payload = compressSync(strToU8(JSON.stringify(bundle)), { mtime: 0 });
  return `${prefix}${base64UrlEncodeBytes(payload)}`;
}

export function exportSettings(settings: TeamCoreSettings): string {
  return encodeBundle(COMPRESSED_PREFIX, sharedSettings(settings));
}

interface PrivateImportBundle {
  version: 1;
  /** Older exports carried the setting but actually addressed the bucket root. */
  usesS3Prefix?: true;
  settings: Pick<TeamCoreSettings,
    | "privateSyncProvider"
    | "privateSyncWithTeam"
    | "privateWebdavUrl"
    | "privateWebdavUsername"
    | "privateWebdavPassword"
    | "privateS3Endpoint"
    | "privateS3Region"
    | "privateS3Bucket"
    | "privateS3Prefix"
    | "privateS3AccessKey"
    | "privateS3SecretKey">;
}

export function privateSettings(settings: TeamCoreSettings): PrivateImportBundle["settings"] {
  return {
    privateSyncProvider: settings.privateSyncProvider,
    privateSyncWithTeam: settings.privateSyncWithTeam,
    privateWebdavUrl: settings.privateWebdavUrl,
    privateWebdavUsername: settings.privateWebdavUsername,
    privateWebdavPassword: settings.privateWebdavPassword,
    privateS3Endpoint: settings.privateS3Endpoint,
    privateS3Region: settings.privateS3Region,
    privateS3Bucket: settings.privateS3Bucket,
    privateS3Prefix: settings.privateS3Prefix,
    privateS3AccessKey: settings.privateS3AccessKey,
    privateS3SecretKey: settings.privateS3SecretKey
  };
}

export function exportPrivateSettings(settings: TeamCoreSettings): string {
  assertPrivateStateAvailable(settings.privateSyncState);
  assertPrivateS3Binding(settings, settings.privateSyncState);
  return encodeBundle(PRIVATE_COMPRESSED_PREFIX, { version: 1, usesS3Prefix: true, settings: privateSettings(settings) });
}

export function applyFetchedTeamSettings(current: TeamCoreSettings, fetched: TeamCoreSettings): TeamCoreSettings {
  return { ...current, ...sharedSettings(fetched).settings, remoteConfigUrl: fetched.remoteConfigUrl };
}

/** Only the active storage namespace owns the baseline. Signing credentials can rotate. */
export function samePrivateTarget(a: TeamCoreSettings, b: TeamCoreSettings): boolean {
  const address = (url: string) => url.trim().replace(/\/+$/, "");
  if (a.privateSyncProvider !== b.privateSyncProvider) return false;
  return a.privateSyncProvider === "s3"
    ? address(a.privateS3Endpoint) === address(b.privateS3Endpoint) && a.privateS3Bucket === b.privateS3Bucket
      && privateS3Prefix(a) === privateS3Prefix(b)
    : address(a.privateWebdavUrl) === address(b.privateWebdavUrl) && a.privateWebdavUsername === b.privateWebdavUsername;
}

export type PrivateSettingsUpdate = Partial<PrivateImportBundle["settings"] & Pick<TeamCoreSettings, "privateSyncEnabled">>;

export function privateS3Prefix(settings: TeamCoreSettings): string {
  return settings.privateS3Prefix.replace(/^\/+|\/+$/g, "");
}

export function assertPrivateS3Binding(settings: TeamCoreSettings, state: PrivateSyncState): void {
  if (settings.privateSyncProvider !== "s3") return;
  if ((state.s3Prefix !== undefined || state.baselineEstablished || Object.keys(state.entries).length) && (state.s3Prefix ?? "") !== privateS3Prefix(settings)) {
    throw new Error("私人笔记 S3 前缀与同步记录不符，已停止操作。旧版实际使用桶根目录，请核对后清空私人 S3 Prefix 以继续使用原数据。");
  }
}

export function updatePrivateSettings(current: TeamCoreSettings, changes: PrivateSettingsUpdate): TeamCoreSettings {
  assertPrivateStateAvailable(current.privateSyncState);
  const next = { ...current, ...privateSettings({ ...current, ...changes }), privateSyncEnabled: changes.privateSyncEnabled ?? current.privateSyncEnabled };
  const previousTarget = current.privateSyncProvider === "s3" && (current.privateSyncState.s3Prefix !== undefined || current.privateSyncState.baselineEstablished || Object.keys(current.privateSyncState.entries).length)
    ? { ...current, privateS3Prefix: current.privateSyncState.s3Prefix ?? "" } : current;
  if (!samePrivateTarget(current, next) && !samePrivateTarget(previousTarget, next)) {
    next.privateSyncState = { version: 1, entries: {}, baselineEstablished: false, pendingPaths: [], targetId: crypto.randomUUID(),
      ...(next.privateSyncProvider === "s3" ? { s3Prefix: privateS3Prefix(next) } : {}) };
  } else if (next.privateSyncEnabled !== current.privateSyncEnabled) {
    next.privateSyncState = { ...current.privateSyncState, pendingPaths: [], fullScanPending: true };
  }
  return next;
}

export function importPrivateSettings(encoded: string, current: TeamCoreSettings): TeamCoreSettings {
  let parsed: unknown;
  try {
    const value = encoded.trim();
    if (!value.startsWith(PRIVATE_COMPRESSED_PREFIX)) throw new Error("unsupported private configuration format");
    parsed = JSON.parse(strFromU8(decompressSync(base64UrlDecodeBytes(value.slice(PRIVATE_COMPRESSED_PREFIX.length)))));
  } catch {
    throw new Error("私人笔记配置字符串无法解析");
  }
  if (!parsed || typeof parsed !== "object") throw new Error("私人笔记配置字符串格式无效");
  const bundle = parsed as Partial<PrivateImportBundle>;
  if (bundle.version !== 1 || !bundle.settings || typeof bundle.settings !== "object") throw new Error("不支持的私人笔记配置版本");
  const fields = privateSettings({ ...current, ...bundle.settings });
  if (Array.isArray(bundle.settings) || !["s3", "webdav"].includes(fields.privateSyncProvider)
    || Object.entries(fields).some(([key, value]) => typeof value !== (key === "privateSyncWithTeam" ? "boolean" : "string"))) {
    throw new Error("私人笔记配置字段无效");
  }
  if (fields.privateSyncProvider === "s3" && fields.privateS3Prefix.replace(/\//g, "") && bundle.usesS3Prefix !== true) {
    throw new Error("旧版私人配置未实际使用 S3 前缀，请在原设备核对桶根目录并清空 Prefix 后重新复制配置。");
  }
  return updatePrivateSettings(current, { ...fields, privateSyncEnabled: true });
}

export function importSettings(encoded: string, current: TeamCoreSettings): TeamCoreSettings {
  let parsed: unknown;
  try {
    const value = encoded.trim();
    if (!value.startsWith(COMPRESSED_PREFIX)) throw new Error("unsupported configuration format");
    const compressed = value.slice(COMPRESSED_PREFIX.length);
    if (!compressed) throw new Error("empty configuration payload");
    parsed = JSON.parse(strFromU8(decompressSync(base64UrlDecodeBytes(compressed))));
  } catch {
    throw new Error("配置字符串无法解析");
  }
  if (!parsed || typeof parsed !== "object") throw new Error("配置字符串格式无效");
  const bundle = parsed as Partial<ImportBundle>;
  if (bundle.version !== IMPORT_VERSION || !bundle.settings || typeof bundle.settings !== "object") throw new Error("不支持的配置版本");
  const input = bundle.settings as Partial<SharedSettings>;
  if (input.authorDisplayMappings !== undefined && (!input.authorDisplayMappings || typeof input.authorDisplayMappings !== "object" || Array.isArray(input.authorDisplayMappings))) {
    throw new Error("Git 作者显示名称映射无效");
  }
  const merged = selectSettings({
    ...DEFAULT_SETTINGS,
    ...selectSettings(current),
    ...input,
    autoSync: current.autoSync,
    gitUsername: current.gitUsername
  });
  if (typeof merged.gitUrl !== "string" || typeof merged.gitPassword !== "string" || typeof merged.s3Endpoint !== "string" || typeof merged.s3Bucket !== "string" || typeof merged.attachmentWebdavUrl !== "string") throw new Error("配置字段无效");
  if (typeof merged.autoSync !== "boolean") throw new Error("自动同步开关无效");
  merged.authorDisplayMappings = normalizeAuthorDisplayMappings(merged.authorDisplayMappings);
  if (!Number.isFinite(merged.autoSyncIdleMs) || merged.autoSyncIdleMs < 1_000) throw new Error("同步窗口必须为至少 1 秒的有效时长");
  return { ...current, ...selectSettings(normalizeSettings({ ...current, ...merged })) };
}

export function mergeSettings(data: unknown): TeamCoreSettings {
  const input = data && typeof data === "object" ? data as Partial<TeamCoreSettings> & { privateSyncTargetId?: string } : {};
  let privateSyncState = normalizePrivateSyncState(input.privateSyncState);
  // The configuration is the commit point of a switch. A crash before the
  // second file was written must never attach the previous store's history.
  if (input.privateSyncTargetId !== undefined && (typeof input.privateSyncTargetId !== "string" || !input.privateSyncTargetId)) {
    privateSyncState = unavailablePrivateState();
  } else if (!privateSyncState.unavailable && input.privateSyncTargetId && input.privateSyncTargetId !== privateSyncState.targetId) {
    privateSyncState = { version: 1, entries: {}, targetId: input.privateSyncTargetId, fullScanPending: true, baselineEstablished: false, pendingPaths: [] };
    if (input.privateSyncProvider === "s3" && typeof input.privateS3Prefix === "string") {
      privateSyncState.s3Prefix = input.privateS3Prefix.replace(/^\/+|\/+$/g, "");
    }
  }
  // Even an old installation with a cleared history must not silently start
  // uploading to the previously ignored prefix on its first automatic run.
  if (input.privateSyncProvider === "s3") privateSyncState.s3Prefix ??= "";
  const publicSyncTransaction = normalizePublicSyncTransaction(input.publicSyncTransaction);
  return normalizeSettings({
    ...DEFAULT_SETTINGS,
    gitUrl: typeof input.gitUrl === "string" ? input.gitUrl : DEFAULT_SETTINGS.gitUrl,
    autoSync: typeof input.autoSync === "boolean" ? input.autoSync : DEFAULT_SETTINGS.autoSync,
    gitUsername: typeof input.gitUsername === "string" ? input.gitUsername : DEFAULT_SETTINGS.gitUsername,
    gitPassword: typeof input.gitPassword === "string" ? input.gitPassword : DEFAULT_SETTINGS.gitPassword,
    s3Endpoint: typeof input.s3Endpoint === "string" ? input.s3Endpoint : DEFAULT_SETTINGS.s3Endpoint,
    s3Region: typeof input.s3Region === "string" ? input.s3Region : DEFAULT_SETTINGS.s3Region,
    s3Bucket: typeof input.s3Bucket === "string" ? input.s3Bucket : DEFAULT_SETTINGS.s3Bucket,
    s3Prefix: typeof input.s3Prefix === "string" ? input.s3Prefix : DEFAULT_SETTINGS.s3Prefix,
    s3AccessKey: typeof input.s3AccessKey === "string" ? input.s3AccessKey : DEFAULT_SETTINGS.s3AccessKey,
    s3SecretKey: typeof input.s3SecretKey === "string" ? input.s3SecretKey : DEFAULT_SETTINGS.s3SecretKey,
    attachmentStorageProvider: input.attachmentStorageProvider === "webdav" ? "webdav" : "s3",
    attachmentWebdavUrl: typeof input.attachmentWebdavUrl === "string" ? input.attachmentWebdavUrl : DEFAULT_SETTINGS.attachmentWebdavUrl,
    attachmentWebdavUsername: typeof input.attachmentWebdavUsername === "string" ? input.attachmentWebdavUsername : DEFAULT_SETTINGS.attachmentWebdavUsername,
    attachmentWebdavPassword: typeof input.attachmentWebdavPassword === "string" ? input.attachmentWebdavPassword : DEFAULT_SETTINGS.attachmentWebdavPassword,
    // Existing local data keeps its prior save-debounce value as the shared
    // quiet window for both activity-driven sync and passive remote refresh.
    autoSyncIdleMs: typeof input.autoSyncIdleMs === "number"
      ? input.autoSyncIdleMs
      : typeof (input as { debounceMs?: unknown }).debounceMs === "number"
        ? (input as { debounceMs: number }).debounceMs
        : DEFAULT_SETTINGS.autoSyncIdleMs,
    authorDisplayMappings: input.authorDisplayMappings ?? DEFAULT_SETTINGS.authorDisplayMappings,
    privateSyncEnabled: !privateSyncState.unavailable && input.privateSyncEnabled === true,
    privateSyncWithTeam: typeof input.privateSyncWithTeam === "boolean" ? input.privateSyncWithTeam : DEFAULT_SETTINGS.privateSyncWithTeam,
    privateSyncProvider: input.privateSyncProvider === "s3" ? "s3" : "webdav",
    privateWebdavUrl: typeof input.privateWebdavUrl === "string" ? input.privateWebdavUrl : DEFAULT_SETTINGS.privateWebdavUrl,
    privateWebdavUsername: typeof input.privateWebdavUsername === "string" ? input.privateWebdavUsername : DEFAULT_SETTINGS.privateWebdavUsername,
    privateWebdavPassword: typeof input.privateWebdavPassword === "string" ? input.privateWebdavPassword : DEFAULT_SETTINGS.privateWebdavPassword,
    privateS3Endpoint: typeof input.privateS3Endpoint === "string" ? input.privateS3Endpoint : DEFAULT_SETTINGS.privateS3Endpoint,
    privateS3Region: typeof input.privateS3Region === "string" ? input.privateS3Region : DEFAULT_SETTINGS.privateS3Region,
    privateS3Bucket: typeof input.privateS3Bucket === "string" ? input.privateS3Bucket : DEFAULT_SETTINGS.privateS3Bucket,
    privateS3Prefix: typeof input.privateS3Prefix === "string" ? input.privateS3Prefix : DEFAULT_SETTINGS.privateS3Prefix,
    privateS3AccessKey: typeof input.privateS3AccessKey === "string" ? input.privateS3AccessKey : DEFAULT_SETTINGS.privateS3AccessKey,
    privateS3SecretKey: typeof input.privateS3SecretKey === "string" ? input.privateS3SecretKey : DEFAULT_SETTINGS.privateS3SecretKey,
    privateSyncState,
    installationId: normalizeInstallationId(input.installationId),
    pendingDeletionPaths: Array.isArray(input.pendingDeletionPaths) ? input.pendingDeletionPaths : DEFAULT_SETTINGS.pendingDeletionPaths,
    pendingDeletionFolders: Array.isArray(input.pendingDeletionFolders) ? input.pendingDeletionFolders : DEFAULT_SETTINGS.pendingDeletionFolders,
    pendingPublicMoves: Array.isArray(input.pendingPublicMoves) ? input.pendingPublicMoves : DEFAULT_SETTINGS.pendingPublicMoves,
    publicSyncTransaction,
    ...(input.publicSyncTransaction !== undefined && !publicSyncTransaction ? { publicSyncTransactionInvalid: true } : {}),
    lazyAttachments: typeof input.lazyAttachments === "boolean" ? input.lazyAttachments : DEFAULT_SETTINGS.lazyAttachments,
    editorParagraphSpacing: input.editorParagraphSpacing === "default" || input.editorParagraphSpacing === "relaxed"
      ? input.editorParagraphSpacing : DEFAULT_SETTINGS.editorParagraphSpacing,
    aiClientMode: input.aiClientMode === "cli" ? "cli" : "mcp",
    aiCliProvider: input.aiCliProvider === "opencode" || input.aiCliProvider === "codex" || input.aiCliProvider === "custom" ? input.aiCliProvider : "claude",
    aiCliCommand: typeof input.aiCliCommand === "string" ? input.aiCliCommand.trim() : "",
    aiCliExtraArgs: typeof input.aiCliExtraArgs === "string" ? input.aiCliExtraArgs : "",
    aiBridgeEnabled: typeof input.aiBridgeEnabled === "boolean" ? input.aiBridgeEnabled : DEFAULT_SETTINGS.aiBridgeEnabled,
    aiBridgeAllowWrite: typeof input.aiBridgeAllowWrite === "boolean" ? input.aiBridgeAllowWrite : DEFAULT_SETTINGS.aiBridgeAllowWrite,
    aiBridgeAllowPrivateNotes: typeof input.aiBridgeAllowPrivateNotes === "boolean" ? input.aiBridgeAllowPrivateNotes : DEFAULT_SETTINGS.aiBridgeAllowPrivateNotes,
    remoteConfigUrl: typeof input.remoteConfigUrl === "string" ? input.remoteConfigUrl.trim() : DEFAULT_SETTINGS.remoteConfigUrl,
    inboxTargetNotePath: typeof input.inboxTargetNotePath === "string" && input.inboxTargetNotePath.trim()
      ? normalizeVaultPath(input.inboxTargetNotePath)
      : DEFAULT_SETTINGS.inboxTargetNotePath,
    inboxTargetMode: input.inboxTargetMode === "note" || input.inboxTargetMode === "board" ? input.inboxTargetMode : undefined,
    inboxTargetSection: typeof input.inboxTargetSection === "string" ? input.inboxTargetSection.trim() : DEFAULT_SETTINGS.inboxTargetSection,
    inboxFeedbackSection: typeof input.inboxFeedbackSection === "string" ? input.inboxFeedbackSection.trim() : DEFAULT_SETTINGS.inboxFeedbackSection,
    kanbanPreferredModes: normalizeKanbanPreferredModes(input.kanbanPreferredModes),
    clipperToken: typeof input.clipperToken === "string" ? input.clipperToken.trim() : DEFAULT_SETTINGS.clipperToken,
    ttsEndpoint: typeof input.ttsEndpoint === "string" ? input.ttsEndpoint.trim() : DEFAULT_SETTINGS.ttsEndpoint,
    ttsApiKey: typeof input.ttsApiKey === "string" ? input.ttsApiKey.trim() : DEFAULT_SETTINGS.ttsApiKey,
    ttsModel: typeof input.ttsModel === "string" ? input.ttsModel.trim() : DEFAULT_SETTINGS.ttsModel
  });
}

function normalizeKanbanPreferredModes(value: unknown): Record<string, "kanban" | "markdown"> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, "kanban" | "markdown"> = {};
  for (const [rawPath, mode] of Object.entries(value as Record<string, unknown>)) {
    const normalized = normalizeVaultPath(rawPath);
    if (!normalized) continue;
    if (mode === "kanban" || mode === "markdown") result[normalized] = mode;
  }
  return result;
}

export const PRIVATE_STATE_ERROR = "无法读取私人笔记同步记录，已暂停私人同步。请检查或从备份恢复 private-sync-state.json 后重新加载插件。";

export function assertPrivateStateAvailable(state: PrivateSyncState): void {
  if (state.unavailable) throw new Error(PRIVATE_STATE_ERROR);
}

/** Recreating a missing root can turn a local storage failure into remote deletions. */
export function assertPrivateRootCanBeCreated(state: PrivateSyncState): void {
  assertPrivateStateAvailable(state);
  if (Object.values(state.entries).some(entry => entry.sha256 && !entry.deletedAt)) {
    throw new Error("私人笔记目录缺失，已停止操作以避免误删网盘文件。请检查本机目录，或从个人网盘恢复。");
  }
}

function unavailablePrivateState(): PrivateSyncState {
  return { version: 1, entries: {}, unavailable: true };
}

/** Local and remote histories must agree on what counts as a live file or a deletion. */
export function parsePrivateEntries(value: unknown): Record<string, PrivateSyncEntry> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("记录结构无效");
  const entries: Record<string, PrivateSyncEntry> = {};
  for (const [name, entry] of Object.entries(value as Record<string, PrivateSyncEntry>)) {
    const path = name.replace(/\\/g, "/");
    if (!path || normalizeVaultPath(path) !== path || path in entries) throw new Error(`${name}: 路径无效或重复`);
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`${name}: 条目不是对象`);
    const { sha256, size, updatedAt, deletedAt, objectKey } = entry;
    if (deletedAt !== undefined) {
      if (!Number.isFinite(deletedAt) || deletedAt <= 0 || sha256 !== undefined || size !== undefined || updatedAt !== undefined || objectKey !== undefined) {
        throw new Error(`${path}: 删除条目字段无效`);
      }
      entries[path] = { deletedAt };
    } else {
      if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(sha256) || !Number.isSafeInteger(size) || (size ?? -1) < 0
        || !Number.isFinite(updatedAt) || (updatedAt ?? 0) <= 0 || (objectKey !== undefined && (typeof objectKey !== "string"
          || !objectKey.startsWith("oldeng-team-core-private/v1/files/") || objectKey.includes("..")))) throw new Error(`${path}: 活跃条目字段无效`);
      entries[path] = { sha256: sha256.toLowerCase(), size, updatedAt, ...(objectKey ? { objectKey } : {}) };
    }
  }
  return entries;
}

function normalizePrivateSyncState(value: unknown): PrivateSyncState {
  if (value === undefined) return { version: 1, entries: {} };
  if (!value || typeof value !== "object") return unavailablePrivateState();
  const input = value as Partial<PrivateSyncState>;
  if (input.unavailable || input.version !== 1 || (input.targetId !== undefined && (typeof input.targetId !== "string" || !input.targetId))
    || (input.s3Prefix !== undefined && typeof input.s3Prefix !== "string")
    || (input.baselineEstablished !== undefined && typeof input.baselineEstablished !== "boolean")
    || (input.readingMigrationPending !== undefined && input.readingMigrationPending !== true)
    || (input.fullScanPending !== undefined && typeof input.fullScanPending !== "boolean")) return unavailablePrivateState();
  let entries: Record<string, PrivateSyncEntry>;
  try { entries = parsePrivateEntries(input.entries); }
  catch { return unavailablePrivateState(); }
  if (input.readingRetirements!==undefined && (!Array.isArray(input.readingRetirements) || input.readingRetirements.some(item=>
    !item || typeof item.path!=="string" || !item.path || normalizeVaultPath(item.path)!==item.path || typeof item.ebook!=="string" ||
    !Number.isSafeInteger(item.minutes) || !Number.isSafeInteger(item.updatedAt)))) return unavailablePrivateState();
  const pendingPaths = Array.isArray(input.pendingPaths)
    ? [...new Set(input.pendingPaths
      .filter((path): path is string => typeof path === "string")
      .map((path) => path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))
      .filter((path) => path.length > 0 && normalizeVaultPath(path) === path))].sort()
    : [];
  return { version: 1, entries, baselineEstablished: input.baselineEstablished === true, pendingPaths,
    ...(input.readingRetirements?.length ? {readingRetirements:input.readingRetirements} : {}),
    ...(input.readingMigrationPending===true ? {readingMigrationPending:true} : {}),
    ...(typeof input.targetId === "string" ? { targetId: input.targetId } : {}),
    ...(typeof input.s3Prefix === "string" ? { s3Prefix: input.s3Prefix } : {}),
    ...(input.fullScanPending === true || (input.pendingPaths !== undefined && (!Array.isArray(input.pendingPaths) || pendingPaths.length !== input.pendingPaths.length))
      ? { fullScanPending: true } : {}) };
}

function normalizeInstallationId(value: unknown): string {
  return typeof value === "string" && /^[a-f0-9]{48}$/i.test(value) ? value.toLowerCase() : "";
}

function normalizePendingPublicMoves(value: unknown): TeamCoreSettings["pendingPublicMoves"] {
  if (!Array.isArray(value)) return [];
  const moves = new Map<string, { from: string; to: string }>();
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const source = item as { from?: unknown; to?: unknown };
    if (typeof source.from !== "string" || typeof source.to !== "string") continue;
    const from = normalizeVaultPath(source.from);
    const to = normalizeVaultPath(source.to);
    if (!from || !to || from === to || isPrivatePath(from) || isPrivatePath(to)) continue;
    moves.set(from, { from, to });
  }
  return [...moves.values()].sort((left, right) => left.from.localeCompare(right.from));
}

function normalizePublicSyncTransaction(value: unknown): PublicSyncTransaction | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Partial<PublicSyncTransaction>;
  const phase = input.phase;
  if (input.version !== 1
    || typeof input.id !== "string" || !/^[a-f0-9]{24}$/i.test(input.id)
    || typeof input.baseOid !== "string" || !/^[a-f0-9]{40}$/i.test(input.baseOid)
    || (phase !== "preparing" && phase !== "stashed" && phase !== "integrating" && phase !== "remote-merged" && phase !== "restoring" && phase !== "conflict" && phase !== "restored")
    || (phase === "integrating" && (!input.remoteOid || input.mergedOid !== undefined))
    || (phase === "preparing" && input.stashOid !== undefined)
    || ((phase === "preparing" || phase === "stashed") && input.remoteOid !== undefined)
    || (phase !== "integrating" && phase !== "preparing" && !input.stashOid)
    || ((phase === "remote-merged" || phase === "conflict") && !input.remoteOid)
    || (phase === "restoring" && !!input.mergedOid !== !!input.remoteOid)
    || (input.mergedOid !== undefined && phase !== "restoring" && phase !== "restored")
    || typeof input.startedAt !== "string" || !Number.isFinite(Date.parse(input.startedAt))
    || (input.stashOid !== undefined && (typeof input.stashOid !== "string" || !/^[a-f0-9]{40}$/i.test(input.stashOid)))
    || (input.remoteOid !== undefined && (typeof input.remoteOid !== "string" || !/^[a-f0-9]{40}$/i.test(input.remoteOid)))
    || (input.mergedOid !== undefined && (typeof input.mergedOid !== "string" || !/^[a-f0-9]{40}$/i.test(input.mergedOid)))) return undefined;
  return {
    version: 1,
    id: input.id.toLowerCase(),
    baseOid: input.baseOid.toLowerCase(),
    phase,
    startedAt: input.startedAt,
    ...(input.stashOid ? { stashOid: input.stashOid.toLowerCase() } : {}),
    ...(input.remoteOid ? { remoteOid: input.remoteOid.toLowerCase() } : {}),
    ...(input.mergedOid ? { mergedOid: input.mergedOid.toLowerCase() } : {})
  };
}

function normalizeSettings(input: TeamCoreSettings): TeamCoreSettings {
  const merged: TeamCoreSettings = {
    ...DEFAULT_SETTINGS,
    ...input,
    autoSyncIdleMs: Number.isFinite(input.autoSyncIdleMs) && input.autoSyncIdleMs >= 1_000
      ? Math.round(input.autoSyncIdleMs)
      : DEFAULT_SETTINGS.autoSyncIdleMs,
    privateSyncEnabled: typeof input.privateSyncEnabled === "boolean" ? input.privateSyncEnabled : false,
    privateSyncWithTeam: typeof input.privateSyncWithTeam === "boolean" ? input.privateSyncWithTeam : false,
    attachmentStorageProvider: input.attachmentStorageProvider === "webdav" ? "webdav" : "s3",
    privateSyncProvider: input.privateSyncProvider === "s3" ? "s3" : "webdav",
    installationId: normalizeInstallationId(input.installationId),
    pendingDeletionPaths: Array.isArray(input.pendingDeletionPaths)
      ? [...new Set(input.pendingDeletionPaths.filter((path): path is string => typeof path === "string").map(normalizeVaultPath).filter(path => path && !isPrivatePath(path)))].sort()
      : [],
    pendingDeletionFolders: Array.isArray(input.pendingDeletionFolders)
      ? [...new Set(input.pendingDeletionFolders.filter((path): path is string => typeof path === "string").map(normalizeVaultPath).filter(path => path && !isPrivatePath(path)))].sort()
      : [],
    pendingPublicMoves: normalizePendingPublicMoves(input.pendingPublicMoves),
    publicSyncTransaction: normalizePublicSyncTransaction(input.publicSyncTransaction),
    lazyAttachments: typeof input.lazyAttachments === "boolean" ? input.lazyAttachments : DEFAULT_SETTINGS.lazyAttachments,
    aiBridgeEnabled: typeof input.aiBridgeEnabled === "boolean" ? input.aiBridgeEnabled : DEFAULT_SETTINGS.aiBridgeEnabled,
    aiBridgeAllowWrite: typeof input.aiBridgeAllowWrite === "boolean" ? input.aiBridgeAllowWrite : DEFAULT_SETTINGS.aiBridgeAllowWrite,
    aiBridgeAllowPrivateNotes: typeof input.aiBridgeAllowPrivateNotes === "boolean" ? input.aiBridgeAllowPrivateNotes : DEFAULT_SETTINGS.aiBridgeAllowPrivateNotes,
    remoteConfigUrl: typeof input.remoteConfigUrl === "string" ? input.remoteConfigUrl.trim() : "",
    inboxTargetNotePath: typeof input.inboxTargetNotePath === "string" && input.inboxTargetNotePath.trim()
      ? normalizeVaultPath(input.inboxTargetNotePath)
      : DEFAULT_SETTINGS.inboxTargetNotePath,
    inboxTargetMode: input.inboxTargetMode === "note" || input.inboxTargetMode === "board" ? input.inboxTargetMode : undefined,
    inboxTargetSection: typeof input.inboxTargetSection === "string" ? input.inboxTargetSection.trim() : "",
    inboxFeedbackSection: typeof input.inboxFeedbackSection === "string" ? input.inboxFeedbackSection.trim() : "",
    kanbanPreferredModes: normalizeKanbanPreferredModes(input.kanbanPreferredModes),
    clipperToken: typeof input.clipperToken === "string" ? input.clipperToken.trim() : "",
    ttsEndpoint: typeof input.ttsEndpoint === "string" ? input.ttsEndpoint.trim() : "",
    ttsApiKey: typeof input.ttsApiKey === "string" ? input.ttsApiKey.trim() : "",
    ttsModel: typeof input.ttsModel === "string" ? input.ttsModel.trim() : ""
  };
  try {
    return { ...merged, authorDisplayMappings: normalizeAuthorDisplayMappings(input.authorDisplayMappings) };
  } catch {
    return { ...merged, authorDisplayMappings: {} };
  }
}
