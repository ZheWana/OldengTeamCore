import { AGENTS_GUIDE_PATH, PRIVATE_PREFIX, TRASH_PREFIX } from "./constants";
import { normalizeVaultPath, type BinaryVault } from "./vault";
import { isSharedPluginManifestV2Content, parseSharedPluginManifestV2, serializeSharedPluginManifestV2, type SharedPluginManifestV2 } from "./shared-plugins-v2";

export const SHARED_PLUGINS_START = "# >>> Oldeng Team Core shared plugins";
export const SHARED_PLUGINS_END = "# <<< Oldeng Team Core shared plugins";
export const SHARED_PLUGIN_STATE_PATH = ".team/shared-plugins.json";
const COMMUNITY_PLUGINS_FILE = "community-plugins.json";
const SHARED_PLUGIN_STATE_VERSION = 1;
const PLUGIN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface LocalCommunityPlugin {
  id: string;
  name: string;
  version?: string;
}

function configPath(configDir: string): string {
  const config = normalizeVaultPath(configDir);
  if (!config) throw new Error("无法确定 Obsidian 配置目录");
  return config;
}

function pluginPrefix(configDir: string): string {
  return `${configPath(configDir)}/plugins/`;
}

export function isSafeSharedPluginId(value: string): boolean {
  return value.length > 0 && value.length <= 100 && !value.endsWith(".") && !/^team-core$/i.test(value) && !(value in Object.prototype) && PLUGIN_ID_PATTERN.test(value);
}

export function normalizeSharedPluginIds(ids: readonly string[]): string[] {
  const invalid = ids.find((id) => !isSafeSharedPluginId(id) || id === "team-core");
  if (invalid !== undefined) throw new Error(`共享插件 ID 无效或禁止共享：${invalid}`);
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}

export function isPluginPath(path: string, configDir: string): boolean {
  const normalized = normalizeVaultPath(path);
  const prefix = pluginPrefix(configDir);
  return normalized.startsWith(prefix) && normalized.slice(prefix.length).length > 0;
}

export function pluginIdFromPath(path: string, configDir: string): string | undefined {
  const normalized = normalizeVaultPath(path);
  const prefix = pluginPrefix(configDir);
  if (!normalized.startsWith(prefix)) return undefined;
  const remainder = normalized.slice(prefix.length);
  const id = remainder.split("/")[0];
  return isSafeSharedPluginId(id) ? id : undefined;
}

export function isPotentialPluginPath(path: string, configDir: string): boolean {
  const id = pluginIdFromPath(path, configDir);
  return Boolean(id && id !== "team-core");
}

export function isSharedPluginPath(path: string, configDir: string, ids: readonly string[]): boolean {
  const id = pluginIdFromPath(path, configDir);
  return Boolean(id && id !== "team-core" && ids.includes(id));
}

export function isCommunityPluginStatePath(path: string, configDir: string): boolean {
  return normalizeVaultPath(path) === `${configPath(configDir)}/${COMMUNITY_PLUGINS_FILE}`;
}

export function readSharedPluginIdsFromGitignore(content: string, configDir: string): string[] {
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  const start = lines.indexOf(SHARED_PLUGINS_START);
  if (start < 0) return [];
  const end = lines.indexOf(SHARED_PLUGINS_END, start + 1);
  if (end < 0) throw new Error(".gitignore 中的共享插件区块不完整，请补齐结束标记后再同步");

  const prefix = pluginPrefix(configDir);
  const ids: string[] = [];
  for (const rawLine of lines.slice(start + 1, end)) {
    const line = rawLine.trim();
    if (!line.startsWith(`!${prefix}`) || !line.endsWith("/**")) continue;
    const id = line.slice(prefix.length + 1, -3).replace(/\/$/, "");
    if (!isSafeSharedPluginId(id)) throw new Error(`.gitignore 中的共享插件 ID 无效：${id}`);
    if (id === "team-core") throw new Error("team-core 不允许加入共享插件白名单");
    ids.push(id);
  }
  return normalizeSharedPluginIds(ids);
}

export function stripSharedPluginsFromGitignore(content: string, configDir: string): string {
  const normalizedContent = content.replace(/\r\n?/g, "\n");
  let lines = normalizedContent.split("\n");
  const start = lines.indexOf(SHARED_PLUGINS_START);
  if (start >= 0) {
    const end = lines.indexOf(SHARED_PLUGINS_END, start + 1);
    if (end < 0) throw new Error(".gitignore 中的共享插件区块不完整");
    lines = [...lines.slice(0, start), ...lines.slice(end + 1)];
  }
  const config = configPath(configDir);
  lines = lines.filter((line) => line.trim() !== `${config}/`);
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.length ? `${lines.join("\n")}\n` : "";
}

export function mergeSharedPluginIds(base: readonly string[], ours: readonly string[], theirs: readonly string[]): string[] {
  const baseIds = new Set(normalizeSharedPluginIds(base));
  const ourIds = new Set(normalizeSharedPluginIds(ours));
  const theirIds = new Set(normalizeSharedPluginIds(theirs));
  const allIds = new Set([...baseIds, ...ourIds, ...theirIds]);
  const merged: string[] = [];
  for (const id of allIds) {
    const before = baseIds.has(id);
    const local = ourIds.has(id);
    const remote = theirIds.has(id);
    const enabled = local === remote ? local : local === before ? remote : local;
    if (enabled) merged.push(id);
  }
  return normalizeSharedPluginIds(merged);
}

function parsePluginIdArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} 格式无效：应为插件 ID 数组`);
  const ids = value.filter((id): id is string => typeof id === "string");
  if (ids.length !== value.length) throw new Error(`${label} 格式无效：应为插件 ID 数组`);
  return [...new Set(ids)];
}

export function parseSharedPluginState(content: string): string[] {
  let value: unknown;
  try { value = JSON.parse(content); } catch (error) { throw new Error(`公共插件启用状态格式无效：${error instanceof Error ? error.message : String(error)}`); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("公共插件启用状态格式无效：应为对象");
  const state = value as { version?: unknown; enabled?: unknown };
  if (state.version !== SHARED_PLUGIN_STATE_VERSION) throw new Error(`公共插件启用状态版本不受支持：${String(state.version)}`);
  return normalizeSharedPluginIds(parsePluginIdArray(state.enabled, "公共插件启用状态"));
}

export function serializeSharedPluginState(ids: readonly string[]): string {
  return `${JSON.stringify({ version: SHARED_PLUGIN_STATE_VERSION, enabled: normalizeSharedPluginIds(ids) }, null, 2)}\n`;
}

export function mergeSharedPluginState(base: readonly string[], ours: readonly string[], theirs: readonly string[]): string {
  return serializeSharedPluginState(mergeSharedPluginIds(base, ours, theirs));
}

export async function readCommunityPluginIds(vault: BinaryVault, configDir: string): Promise<string[]> {
  const path = `${configPath(configDir)}/${COMMUNITY_PLUGINS_FILE}`;
  if (!(await vault.exists(path))) return [];
  let value: unknown;
  try { value = JSON.parse(new TextDecoder().decode(await vault.read(path))); } catch (error) { throw new Error(`Obsidian 公共插件启用列表格式无效：${error instanceof Error ? error.message : String(error)}`); }
  return parsePluginIdArray(value, "Obsidian 公共插件启用列表");
}

export type SharedPluginDocument =
  | { version: 1; enabled: string[] }
  | SharedPluginManifestV2;

export function parseSharedPluginDocument(content: string): SharedPluginDocument {
  if (isSharedPluginManifestV2Content(content)) {
    return parseSharedPluginManifestV2(content);
  }
  return { version: 1, enabled: parseSharedPluginState(content) };
}

export function serializeSharedPluginDocument(doc: SharedPluginDocument): string {
  return doc.version === 2 ? serializeSharedPluginManifestV2(doc) : serializeSharedPluginState(doc.enabled);
}

export async function readSharedPluginDocument(vault: BinaryVault): Promise<SharedPluginDocument | undefined> {
  if (!(await vault.exists(SHARED_PLUGIN_STATE_PATH))) return undefined;
  return parseSharedPluginDocument(new TextDecoder().decode(await vault.read(SHARED_PLUGIN_STATE_PATH)));
}

export async function writeSharedPluginManifestV2(vault: BinaryVault, manifest: SharedPluginManifestV2): Promise<void> {
  const next = serializeSharedPluginManifestV2(manifest);
  const encoded = new TextEncoder().encode(next);
  await vault.mkdir(".team");
  await vault.write(SHARED_PLUGIN_STATE_PATH, encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength));
}

export async function readSharedPluginState(vault: BinaryVault): Promise<string[] | undefined> {
  if (!(await vault.exists(SHARED_PLUGIN_STATE_PATH))) return undefined;
  const content = new TextDecoder().decode(await vault.read(SHARED_PLUGIN_STATE_PATH));
  if (isSharedPluginManifestV2Content(content)) return undefined;
  return parseSharedPluginState(content);
}

export async function writeSharedPluginState(vault: BinaryVault, ids: readonly string[]): Promise<void> {
  if ((await readSharedPluginDocument(vault))?.version === 2) throw new Error("不能使用旧版启用列表覆盖公共插件清单");
  const next = serializeSharedPluginState(ids);
  const current = await readSharedPluginState(vault);
  if (current && serializeSharedPluginState(current) === next) return;
  const encoded = new TextEncoder().encode(next);
  await vault.write(SHARED_PLUGIN_STATE_PATH, encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength));
}

/**
 * Applies the shared enablement without touching personal plugin choices.
 * Obsidian's own community-plugins.json remains local and is never committed.
 */
export async function applySharedPluginState(vault: BinaryVault, configDir: string, sharedIds: readonly string[], enabledSharedIds: readonly string[]): Promise<boolean> {
  const shared = new Set(normalizeSharedPluginIds(sharedIds));
  const enabled = normalizeSharedPluginIds(enabledSharedIds).filter((id) => shared.has(id));
  const current = await readCommunityPluginIds(vault, configDir);
  const personal = current.filter((id) => !shared.has(id));
  const next = [...new Set([...personal, ...enabled])];
  if (JSON.stringify(current) === JSON.stringify(next)) return false;
  const path = `${configPath(configDir)}/${COMMUNITY_PLUGINS_FILE}`;
  const encoded = new TextEncoder().encode(`${JSON.stringify(next, null, 2)}\n`);
  await vault.write(path, encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength));
  return true;
}

export function updateSharedPluginsInGitignore(content: string, configDir: string, ids: readonly string[]): string {
  const normalizedIds = normalizeSharedPluginIds(ids);
  const lines = stripSharedPluginsFromGitignore(content, configDir).split("\n");
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const config = configPath(configDir);
  const prefix = pluginPrefix(configDir);
  const block = [
    SHARED_PLUGINS_START,
    `!${config}/`,
    `${config}/*`,
    `!${prefix}`,
    `${config}/plugins/*`,
    ...normalizedIds.flatMap((id) => [`!${prefix}${id}/`, `!${prefix}${id}/**`]),
    SHARED_PLUGINS_END
  ];
  if (lines.length) lines.push("");
  lines.push(...block);
  return `${lines.join("\n")}\n`;
}

export async function readSharedPluginIds(vault: BinaryVault, configDir: string): Promise<string[]> {
  if (await vault.exists(SHARED_PLUGIN_STATE_PATH) && isSharedPluginManifestV2Content(new TextDecoder().decode(await vault.read(SHARED_PLUGIN_STATE_PATH)))) return [];
  if (!(await vault.exists(".gitignore"))) return [];
  const content = new TextDecoder().decode(await vault.read(".gitignore"));
  return readSharedPluginIdsFromGitignore(content, configDir);
}

export async function writeSharedPluginIds(vault: BinaryVault, configDir: string, ids: readonly string[]): Promise<boolean> {
  let current = "";
  if (await vault.exists(".gitignore")) current = new TextDecoder().decode(await vault.read(".gitignore"));
  // The shared block is always last. Appending defaults after it would move
  // them again on the next sync and create a spurious configuration change.
  const lines = stripSharedPluginsFromGitignore(current, configDir).split("\n");
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  for (const entry of ["assets/", PRIVATE_PREFIX, TRASH_PREFIX, AGENTS_GUIDE_PATH]) if (!lines.some((line) => line.trim() === entry)) lines.push(entry);
  const next = updateSharedPluginsInGitignore(lines.join("\n"), configDir, ids);
  if (next === current.replace(/\r\n?/g, "\n")) return false;
  const encoded = new TextEncoder().encode(next);
  await vault.write(".gitignore", encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength));
  return true;
}

export async function listLocalCommunityPlugins(vault: BinaryVault, configDir: string): Promise<LocalCommunityPlugin[]> {
  const root = pluginPrefix(configDir).replace(/\/$/, "");
  if (!(await vault.exists(root))) return [];
  const entries = await vault.list(root);
  const plugins: LocalCommunityPlugin[] = [];
  for (const folder of entries.folders) {
    const id = normalizeVaultPath(folder).split("/").pop() ?? "";
    if (!isSafeSharedPluginId(id) || id === "team-core") continue;
    let name = id;
    let version: string | undefined;
    const manifestPath = `${root}/${id}/manifest.json`;
    if (await vault.exists(manifestPath)) {
      try {
        const manifest = JSON.parse(new TextDecoder().decode(await vault.read(manifestPath))) as { name?: unknown; version?: unknown };
        if (typeof manifest.name === "string" && manifest.name.trim()) name = manifest.name.trim();
        if (typeof manifest.version === "string" && manifest.version.trim()) version = manifest.version.trim();
      } catch {
        // The folder can still be shared; keep its stable directory ID visible.
      }
    }
    plugins.push({ id, name, version });
  }
  return plugins.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}
