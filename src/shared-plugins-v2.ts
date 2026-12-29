import { unzipSync, zipSync } from "fflate/browser";
import { sha256Hex } from "./crypto";
import { S3NotFoundError, S3Transport } from "./s3";
import { applySharedPluginState, isSafeSharedPluginId } from "./shared-plugins";
import type { Logger, TeamCoreSettings } from "./types";
import { normalizeVaultPath, type BinaryVault } from "./vault";
import { WebDavTransport } from "./webdav";

export const SHARED_PLUGIN_V2_VERSION = 2 as const;
const MAX_PLUGIN_BUNDLE_BYTES = 32 * 1024 * 1024;
const MAX_PLUGIN_CONFIG_BYTES = 4 * 1024 * 1024;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const IGNORED_PLUGIN_FILES = new Set([".DS_Store", "Thumbs.db", "data.json"]);

export interface SharedPluginV2Entry {
  name?: string;
  version: string;
  enabled: boolean;
  bundleSha256: string;
  bundleSize: number;
  configSha256?: string;
  configSize?: number;
  configRevision: number;
  updatedAt: string;
  updatedBy: string;
}

export interface SharedPluginManifestV2 {
  version: typeof SHARED_PLUGIN_V2_VERSION;
  plugins: Record<string, SharedPluginV2Entry>;
}

export interface AppliedSharedPluginRecord {
  bundleSha256: string;
  configRevision: number;
}

export type AppliedSharedPluginsMap = Record<string, AppliedSharedPluginRecord>;

export interface SharedPluginObjectStore {
  enabled(): boolean;
  uploadBundle(sha256: string, data: ArrayBuffer): Promise<void>;
  downloadBundle(sha256: string): Promise<ArrayBuffer>;
  uploadConfig(sha256: string, data: ArrayBuffer): Promise<void>;
  downloadConfig(sha256: string): Promise<ArrayBuffer>;
}

export function createEmptySharedPluginManifestV2(): SharedPluginManifestV2 {
  return { version: SHARED_PLUGIN_V2_VERSION, plugins: {} };
}

function validateEntry(id: string, raw: unknown): SharedPluginV2Entry {
  if (!isSafeSharedPluginId(id) || id === "team-core") {
    throw new Error(`公共插件清单包含无效或禁止共享的插件 ID：${id}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`公共插件条目格式无效：${id}`);
  }
  const input = raw as Record<string, unknown>;
  if (typeof input.version !== "string" || !input.version.trim()) {
    throw new Error(`公共插件版本号无效：${id}`);
  }
  if (typeof input.enabled !== "boolean") {
    throw new Error(`公共插件启用状态无效：${id}`);
  }
  if (typeof input.bundleSha256 !== "string" || !SHA256_RE.test(input.bundleSha256)) {
    throw new Error(`公共插件安装包校验和无效：${id}`);
  }
  if (typeof input.bundleSize !== "number" || !Number.isSafeInteger(input.bundleSize) || input.bundleSize <= 0 || input.bundleSize > MAX_PLUGIN_BUNDLE_BYTES) {
    throw new Error(`公共插件安装包大小无效：${id}`);
  }
  const hasConfigHash = input.configSha256 !== undefined;
  const hasConfigSize = input.configSize !== undefined;
  if (hasConfigHash !== hasConfigSize) {
    throw new Error(`公共插件初始配置字段不完整：${id}`);
  }
  let configSha256: string | undefined;
  let configSize: number | undefined;
  if (hasConfigHash) {
    if (typeof input.configSha256 !== "string" || !SHA256_RE.test(input.configSha256)) {
      throw new Error(`公共插件初始配置校验和无效：${id}`);
    }
    if (typeof input.configSize !== "number" || !Number.isSafeInteger(input.configSize) || input.configSize < 0 || input.configSize > MAX_PLUGIN_CONFIG_BYTES) {
      throw new Error(`公共插件初始配置大小无效：${id}`);
    }
    configSha256 = input.configSha256.toLowerCase();
    configSize = input.configSize;
  }
  if (typeof input.configRevision !== "number" || !Number.isSafeInteger(input.configRevision) || input.configRevision < 0) {
    throw new Error(`公共插件配置修订号无效：${id}`);
  }
  if (typeof input.updatedAt !== "string" || Number.isNaN(Date.parse(input.updatedAt))) {
    throw new Error(`公共插件更新时间无效：${id}`);
  }
  if (typeof input.updatedBy !== "string" || !input.updatedBy.trim()) {
    throw new Error(`公共插件发布人无效：${id}`);
  }
  const name = typeof input.name === "string" && input.name.trim() ? input.name.trim() : undefined;
  return {
    ...(name ? { name } : {}),
    version: input.version.trim(),
    enabled: input.enabled,
    bundleSha256: input.bundleSha256.toLowerCase(),
    bundleSize: input.bundleSize,
    ...(configSha256 !== undefined ? { configSha256, configSize } : {}),
    configRevision: input.configRevision,
    updatedAt: new Date(input.updatedAt).toISOString(),
    updatedBy: input.updatedBy.trim()
  };
}

export function validateSharedPluginManifestV2(raw: unknown): SharedPluginManifestV2 {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("公共插件清单格式无效：应为对象");
  }
  const input = raw as { version?: unknown; plugins?: unknown };
  if (input.version !== SHARED_PLUGIN_V2_VERSION || !input.plugins || typeof input.plugins !== "object" || Array.isArray(input.plugins)) {
    throw new Error(`公共插件清单版本或结构不受支持：${String(input.version)}`);
  }
  const plugins: Record<string, SharedPluginV2Entry> = {};
  for (const [id, entry] of Object.entries(input.plugins as Record<string, unknown>)) {
    plugins[id] = validateEntry(id, entry);
  }
  return { version: SHARED_PLUGIN_V2_VERSION, plugins };
}

export function parseSharedPluginManifestV2(content: string): SharedPluginManifestV2 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw new Error(`公共插件清单 JSON 无效：${error instanceof Error ? error.message : String(error)}`);
  }
  return validateSharedPluginManifestV2(parsed);
}

export function isSharedPluginManifestV2Content(content: string): boolean {
  try {
    const parsed = JSON.parse(content) as { version?: unknown };
    return parsed?.version === SHARED_PLUGIN_V2_VERSION;
  } catch {
    return false;
  }
}

export function serializeSharedPluginManifestV2(manifest: SharedPluginManifestV2): string {
  const valid = validateSharedPluginManifestV2(manifest);
  const plugins = Object.fromEntries(
    Object.entries(valid.plugins).sort(([a], [b]) => a.localeCompare(b))
  );
  return `${JSON.stringify({ version: SHARED_PLUGIN_V2_VERSION, plugins }, null, 2)}\n`;
}

function sameEntry(a: SharedPluginV2Entry | undefined, b: SharedPluginV2Entry | undefined): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function mergeSharedPluginManifestV2(
  base: SharedPluginManifestV2,
  ours: SharedPluginManifestV2,
  theirs: SharedPluginManifestV2
): SharedPluginManifestV2 | undefined {
  const b = validateSharedPluginManifestV2(base).plugins;
  const o = validateSharedPluginManifestV2(ours).plugins;
  const t = validateSharedPluginManifestV2(theirs).plugins;
  const plugins: Record<string, SharedPluginV2Entry> = {};
  const allIds = new Set([...Object.keys(b), ...Object.keys(o), ...Object.keys(t)]);
  for (const id of allIds) {
    const baseEntry = b[id];
    const ourEntry = o[id];
    const theirEntry = t[id];
    let merged: SharedPluginV2Entry | undefined;
    if (sameEntry(ourEntry, theirEntry)) merged = ourEntry;
    else if (sameEntry(ourEntry, baseEntry)) merged = theirEntry;
    else if (sameEntry(theirEntry, baseEntry)) merged = ourEntry;
    else return undefined;
    if (merged) plugins[id] = merged;
  }
  return { version: SHARED_PLUGIN_V2_VERSION, plugins };
}

export function normalizeAppliedSharedPlugins(raw: unknown): AppliedSharedPluginsMap {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: AppliedSharedPluginsMap = {};
  for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!isSafeSharedPluginId(id) || id === "team-core" || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as { bundleSha256?: unknown; configRevision?: unknown };
    if (typeof item.bundleSha256 !== "string" || !SHA256_RE.test(item.bundleSha256)) continue;
    const configRevision = typeof item.configRevision === "number" && Number.isSafeInteger(item.configRevision) && item.configRevision >= 0
      ? item.configRevision
      : 0;
    result[id] = { bundleSha256: item.bundleSha256.toLowerCase(), configRevision };
  }
  return result;
}

function isSafeArchiveEntryPath(rawPath: string): boolean {
  const normalized = rawPath;
  if (/[\\:]/.test(rawPath)) return false;
  if (!normalized || normalized.startsWith("/") || normalized.endsWith("/")) return false;
  if (normalized.includes("\0")) return false;
  const parts = normalized.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part === ".git")) return false;
  return !parts.some(part => /[. ]$/.test(part) || /^(?:\.git|data\.json|__proto__)$/i.test(part));
}

function shouldPackPluginFile(relativePath: string): boolean {
  const name = relativePath.split("/").pop() ?? "";
  if (!name || IGNORED_PLUGIN_FILES.has(name)) return false;
  if (relativePath.startsWith(".git/") || relativePath.includes("/.git/")) return false;
  if (/\.(bak|log|tmp)$/i.test(name)) return false;
  return isSafeArchiveEntryPath(relativePath);
}

async function collectPluginFiles(vault: BinaryVault, rootDir: string, currentDir: string, out: Map<string, Uint8Array>): Promise<void> {
  const listing = await vault.list(currentDir);
  for (const rawFile of [...listing.files].sort((a, b) => a.localeCompare(b))) {
    const file = normalizeVaultPath(rawFile);
    if (!file.startsWith(`${rootDir}/`)) continue;
    const rel = file.slice(rootDir.length + 1);
    if (!shouldPackPluginFile(rel)) continue;
    const bytes = new Uint8Array(await vault.read(file));
    out.set(rel, bytes);
  }
  for (const rawFolder of [...listing.folders].sort((a, b) => a.localeCompare(b))) {
    const folder = normalizeVaultPath(rawFolder);
    const segment = folder.split("/").pop() ?? "";
    if (!segment || segment === ".git" || segment === "node_modules") continue;
    await collectPluginFiles(vault, rootDir, folder, out);
  }
}

export interface PackedPluginArtifact {
  id: string;
  name: string;
  version: string;
  bundleBytes: ArrayBuffer;
  bundleSha256: string;
  bundleSize: number;
  configBytes?: ArrayBuffer;
  configSha256?: string;
  configSize?: number;
}

export async function packLocalPlugin(vault: BinaryVault, configDir: string, pluginId: string): Promise<PackedPluginArtifact> {
  if (!isSafeSharedPluginId(pluginId) || pluginId === "team-core") {
    throw new Error(`插件 ID 无效或不允许打包：${pluginId}`);
  }
  const rootDir = `${normalizeVaultPath(configDir)}/plugins/${pluginId}`;
  if (!(await vault.exists(rootDir))) {
    throw new Error(`本机未安装插件：${pluginId}`);
  }
  const files = new Map<string, Uint8Array>();
  await collectPluginFiles(vault, rootDir, rootDir, files);
  if (!files.has("manifest.json") || !files.has("main.js")) {
    throw new Error(`插件 ${pluginId} 缺少 manifest.json 或 main.js，无法发布`);
  }
  let name = pluginId;
  let version = "0.0.0";
  try {
    const parsed = JSON.parse(new TextDecoder().decode(files.get("manifest.json"))) as { id?:unknown; name?: unknown; version?: unknown };
    if (parsed.id !== pluginId || typeof parsed.version !== "string" || !parsed.version.trim()) throw new Error("插件标识或版本无效");
    if (typeof parsed.name === "string" && parsed.name.trim()) name = parsed.name.trim();
    if (typeof parsed.version === "string" && parsed.version.trim()) version = parsed.version.trim();
  } catch {
    throw new Error(`插件 ${pluginId} 的 manifest.json 格式无效`);
  }

  const deterministicMtime = new Date(2000, 0, 1);
  const zipInput: Record<string, [Uint8Array, { mtime: Date }]> = {};
  for (const [rel, bytes] of [...files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    zipInput[rel] = [bytes, { mtime: deterministicMtime }];
  }
  const zipped = zipSync(zipInput);
  if (zipped.byteLength > MAX_PLUGIN_BUNDLE_BYTES) {
    throw new Error(`插件 ${pluginId} 打包体积超出限制（${zipped.byteLength} 字节）`);
  }
  const bundleBytes = zipped.buffer.slice(zipped.byteOffset, zipped.byteOffset + zipped.byteLength);
  const bundleSha256 = await sha256Hex(bundleBytes);

  let configBytes: ArrayBuffer | undefined;
  let configSha256: string | undefined;
  let configSize: number | undefined;
  const dataPath = `${rootDir}/data.json`;
  if (await vault.exists(dataPath)) {
    const rawConfig = await vault.read(dataPath);
    if (rawConfig.byteLength > MAX_PLUGIN_CONFIG_BYTES) {
      throw new Error(`插件 ${pluginId} 的 data.json 超出大小限制`);
    }
    JSON.parse(new TextDecoder().decode(rawConfig));
    configBytes = rawConfig;
    configSha256 = await sha256Hex(rawConfig);
    configSize = rawConfig.byteLength;
  }

  return {
    id: pluginId,
    name,
    version,
    bundleBytes,
    bundleSha256,
    bundleSize: bundleBytes.byteLength,
    configBytes,
    configSha256,
    configSize
  };
}

export async function installPluginBundle(
  vault: BinaryVault,
  configDir: string,
  pluginId: string,
  bundleBytes: ArrayBuffer,
  expectedSha256: string,
  expectedVersion?: string
): Promise<void> {
  if (!isSafeSharedPluginId(pluginId) || pluginId === "team-core") {
    throw new Error(`插件 ID 无效：${pluginId}`);
  }
  if (await sha256Hex(bundleBytes) !== expectedSha256.toLowerCase()) {
    throw new Error(`公共插件安装包哈希校验失败：${pluginId}`);
  }
  let total = 0;
  const names = new Set<string>();
  const unpacked = unzipSync(new Uint8Array(bundleBytes), { filter: file => {
    if (file.name.endsWith("/")) return false;
    total += file.originalSize;
    const key = file.name.toLowerCase();
    if (total > 4 * MAX_PLUGIN_BUNDLE_BYTES || names.has(key) || !isSafeArchiveEntryPath(file.name)) throw new Error(`公共插件压缩包无效：${pluginId}`);
    names.add(key);
    return true;
  } });
  const meta = JSON.parse(new TextDecoder().decode(unpacked["manifest.json"])) as {id?:string;version?:string};
  if (!unpacked["main.js"] || meta.id !== pluginId || (expectedVersion && meta.version !== expectedVersion)) throw new Error(`公共插件标识或版本不符：${pluginId}`);
  const entries = Object.entries(unpacked).filter(([entryPath]) => !entryPath.endsWith("/"));
  for (const [entryPath] of entries) {
    if (!isSafeArchiveEntryPath(entryPath)) {
      throw new Error(`公共插件压缩包包含非法路径：${pluginId}/${entryPath}`);
    }
  }
  const rootDir = `${normalizeVaultPath(configDir)}/plugins/${pluginId}`;
  await vault.mkdir(rootDir);
  entries.sort(([a],[b]) => Number(a === "manifest.json") - Number(b === "manifest.json"));
  await writeVerifiedFiles(vault, rootDir, entries);
}

async function writeVerifiedFiles(vault: BinaryVault, rootDir: string, entries: [string, Uint8Array][]) {
  const backups = new Map<string, ArrayBuffer | undefined>();
  try {
    for (const [entryPath, bytes] of entries) {
      const targetPath = `${rootDir}/${entryPath}`;
      const parent = targetPath.slice(0, targetPath.lastIndexOf("/"));
      if (parent !== rootDir) await vault.mkdir(parent);
      backups.set(targetPath, await vault.exists(targetPath) ? await vault.read(targetPath) : undefined);
      await vault.write(targetPath, bytes.slice().buffer);
      const check = new Uint8Array(await vault.read(targetPath));
      if (check.length !== bytes.length || check.some((b,i) => b !== bytes[i])) throw new Error(`插件写入校验失败：${targetPath}`);
    }
  } catch (error) {
    for (const [path,bytes] of [...backups].reverse()) {
      if (bytes) await vault.write(path, bytes);
      else if (await vault.exists(path)) await vault.remove(path);
    }
    throw error;
  }
}

export async function installPluginConfig(
  vault: BinaryVault,
  configDir: string,
  pluginId: string,
  configBytes: ArrayBuffer,
  expectedSha256: string
): Promise<void> {
  if (!isSafeSharedPluginId(pluginId) || pluginId === "team-core" || await sha256Hex(configBytes) !== expectedSha256.toLowerCase()) {
    throw new Error(`公共插件配置文件哈希校验失败：${pluginId}`);
  }
  const rootDir = `${normalizeVaultPath(configDir)}/plugins/${pluginId}`;
  await vault.mkdir(rootDir);
  JSON.parse(new TextDecoder().decode(configBytes));
  await writeVerifiedFiles(vault, rootDir, [["data.json",new Uint8Array(configBytes)]]);
}

class S3SharedPluginObjectStore implements SharedPluginObjectStore {
  private readonly s3: S3Transport;
  private readonly prefix: string;

  constructor(settings: TeamCoreSettings, logger: Logger) {
    this.s3 = new S3Transport(settings, logger);
    this.prefix = settings.s3Prefix.replace(/^\/+|\/+$/g, "");
  }

  enabled(): boolean { return this.s3.enabled(); }

  private key(kind: "bundles" | "configs", sha256: string, ext: string): string {
    const base = `shared-plugins/v2/${kind}/${sha256.toLowerCase()}.${ext}`;
    return this.prefix ? `${this.prefix}/${base}` : base;
  }

  async uploadBundle(sha256: string, data: ArrayBuffer): Promise<void> {
    await this.s3.writeObject(this.key("bundles", sha256, "zip"), data, "application/zip");
  }

  async downloadBundle(sha256: string): Promise<ArrayBuffer> {
    const data = await this.s3.readObject(this.key("bundles", sha256, "zip"));
    if (!data) throw new S3NotFoundError(this.key("bundles", sha256, "zip"));
    return data;
  }

  async uploadConfig(sha256: string, data: ArrayBuffer): Promise<void> {
    await this.s3.writeObject(this.key("configs", sha256, "json"), data, "application/json");
  }

  async downloadConfig(sha256: string): Promise<ArrayBuffer> {
    const data = await this.s3.readObject(this.key("configs", sha256, "json"));
    if (!data) throw new S3NotFoundError(this.key("configs", sha256, "json"));
    return data;
  }
}

class WebDavSharedPluginObjectStore extends WebDavTransport implements SharedPluginObjectStore {
  private readonly namespace = "oldeng-team-core-shared-plugins/v2";

  constructor(settings: TeamCoreSettings, logger: Logger) {
    super(settings.attachmentWebdavUrl, settings.attachmentWebdavUsername, settings.attachmentWebdavPassword, "公共插件存储", logger);
  }

  enabled(): boolean { return true; }

  private path(kind: "bundles" | "configs", sha256: string, ext: string): string {
    return `${this.namespace}/${kind}/${sha256.toLowerCase()}.${ext}`;
  }

  private async put(kind: "bundles" | "configs", sha256: string, ext: string, data: ArrayBuffer, mime: string): Promise<void> {
    await this.createCollections(`${this.namespace}/${kind}`);
    const target = this.path(kind, sha256, ext);
    const response = await this.request("PUT", target, data, mime);
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`上传公共插件对象失败（HTTP ${response.status}）：${target}`);
    }
  }

  private async get(kind: "bundles" | "configs", sha256: string, ext: string): Promise<ArrayBuffer> {
    const target = this.path(kind, sha256, ext);
    const response = await this.request("GET", target);
    if (response.status === 404) throw new S3NotFoundError(target);
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`下载公共插件对象失败（HTTP ${response.status}）：${target}`);
    }
    return response.arrayBuffer;
  }

  uploadBundle(sha256: string, data: ArrayBuffer): Promise<void> { return this.put("bundles", sha256, "zip", data, "application/zip"); }
  downloadBundle(sha256: string): Promise<ArrayBuffer> { return this.get("bundles", sha256, "zip"); }
  uploadConfig(sha256: string, data: ArrayBuffer): Promise<void> { return this.put("configs", sha256, "json", data, "application/json"); }
  downloadConfig(sha256: string): Promise<ArrayBuffer> { return this.get("configs", sha256, "json"); }
}

export function createSharedPluginObjectStore(settings: TeamCoreSettings, logger: Logger): SharedPluginObjectStore {
  return settings.attachmentStorageProvider === "webdav"
    ? new WebDavSharedPluginObjectStore(settings, logger)
    : new S3SharedPluginObjectStore(settings, logger);
}

export interface SharedPluginSyncV2Result {
  changed: boolean;
  updatedPlugins: string[];
  nextApplied: AppliedSharedPluginsMap;
}

export async function syncSharedPluginsV2FromRemote(
  vault: BinaryVault,
  configDir: string,
  manifest: SharedPluginManifestV2,
  store: SharedPluginObjectStore,
  applied: AppliedSharedPluginsMap,
  options?: { forcePluginId?: string; checkpoint?: (applied: AppliedSharedPluginsMap) => Promise<void> }
): Promise<SharedPluginSyncV2Result> {
  const valid = validateSharedPluginManifestV2(manifest);
  const nextApplied: AppliedSharedPluginsMap = { ...applied };
  const updatedPlugins: string[] = [];
  const baseDir = `${normalizeVaultPath(configDir)}/plugins`;

  for (const [id, entry] of Object.entries(valid.plugins)) {
    const force = options?.forcePluginId === id;
    const prev = nextApplied[id];
    const manifestPath = `${baseDir}/${id}/manifest.json`;
    const dataPath = `${baseDir}/${id}/data.json`;
    const manifestMissing = !(await vault.exists(manifestPath));
    const needsBundle = force || manifestMissing || prev?.bundleSha256 !== entry.bundleSha256 || !(await vault.exists(`${baseDir}/${id}/main.js`));
    const dataExists = await vault.exists(dataPath);
    const needsConfig = Boolean(entry.configSha256)
      && (!dataExists || (prev?.configRevision ?? 0) < entry.configRevision);

    if (needsBundle) {
      if (!store.enabled()) throw new Error("公共附件对象存储配置不完整，无法拉取团队公共插件");
      const bundle = await store.downloadBundle(entry.bundleSha256);
      if (bundle.byteLength !== entry.bundleSize) throw new Error(`公共插件安装包大小不符：${id}`);
      await installPluginBundle(vault, configDir, id, bundle, entry.bundleSha256, entry.version);
    }
    if (needsConfig && entry.configSha256) {
      if (!store.enabled()) throw new Error("公共附件对象存储配置不完整，无法拉取团队公共插件配置");
      const config = await store.downloadConfig(entry.configSha256);
      if (config.byteLength !== entry.configSize) throw new Error(`公共插件配置大小不符：${id}`);
      if (!await vault.exists(dataPath) || (prev?.configRevision ?? 0) < entry.configRevision) {
        await installPluginConfig(vault, configDir, id, config, entry.configSha256);
      }
    }
    if (needsBundle || needsConfig) {
      updatedPlugins.push(id);
    }
    nextApplied[id] = {
      bundleSha256: entry.bundleSha256,
      configRevision: Math.max(prev?.configRevision ?? 0, entry.configRevision)
    };
    if (needsConfig || needsBundle) await options?.checkpoint?.({ ...nextApplied });
  }

  // Drop local applied records for plugins removed from the team manifest.
  for (const id of Object.keys(nextApplied)) {
    if (!(id in valid.plugins)) delete nextApplied[id];
  }

  const allIds = Object.keys(valid.plugins);
  const enabledIds = allIds.filter((id) => valid.plugins[id].enabled);
  const enablementChanged = await applySharedPluginState(vault, configDir, allIds, enabledIds);
  return {
    changed: updatedPlugins.length > 0 || enablementChanged,
    updatedPlugins,
    nextApplied
  };
}

export async function publishPluginToManifestV2(
  vault: BinaryVault,
  configDir: string,
  currentManifest: SharedPluginManifestV2,
  pluginId: string,
  store: SharedPluginObjectStore,
  options: { enabled: boolean; forceConfigOverride: boolean; updatedBy: string }
): Promise<SharedPluginManifestV2> {
  if (!store.enabled()) throw new Error("公共附件对象存储配置不完整，无法发布公共插件");
  const packed = await packLocalPlugin(vault, configDir, pluginId);
  if (options.forceConfigOverride && !packed.configBytes) throw new Error("没有 data.json，无法强制覆盖成员配置");
  await store.uploadBundle(packed.bundleSha256, packed.bundleBytes);
  if (packed.configBytes && packed.configSha256) {
    await store.uploadConfig(packed.configSha256, packed.configBytes);
  }
  const existing = currentManifest.plugins[pluginId];
  const prevRev = existing?.configRevision ?? 0;
  const configRevision = options.forceConfigOverride && packed.configSha256
    ? prevRev + 1
    : prevRev;
  return validateSharedPluginManifestV2({
    version: SHARED_PLUGIN_V2_VERSION,
    plugins: {
      ...currentManifest.plugins,
      [pluginId]: {
        name: packed.name,
        version: packed.version,
        enabled: options.enabled,
        bundleSha256: packed.bundleSha256,
        bundleSize: packed.bundleSize,
        ...(packed.configSha256 !== undefined ? { configSha256: packed.configSha256, configSize: packed.configSize } : {}),
        configRevision,
        updatedAt: new Date().toISOString(),
        updatedBy: options.updatedBy.trim() || "admin"
      }
    }
  });
}
