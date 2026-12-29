import type { DataAdapter } from "obsidian";
import { SerializedPluginData } from "./persistence";

type Files = Pick<DataAdapter, "exists" | "read" | "write" | "remove" | "rename">;
type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}

const localKeys = ["readingProgress", "readingProgressDeleted", "externalReadingProgress", "recentExternalPdfs", "ebookRenames", "sharedPluginsApplied", "inboxBoard", "inboxReceipts", "aiBridgeSeq"];
const separateKeys = [...localKeys, "privateSyncState", "diagnosticLogs"];

/** Publish all destinations before retiring any source. A restart between those
 * steps reuses the completed copies, including a possibly newer event counter. */
export async function openLocalState(adapter: Files, configDir: string, data: unknown, saveConfig: (config: Fields) => Promise<void>) {
  const prefix = `${configDir}/plugins/team-core/`;
  const statePath = prefix + "private-sync-state.json";
  const localPath = prefix + "local-state.json";
  // An interrupted two-rename replacement must never look like a fresh vault.
  for (const path of [statePath,localPath]) {
    const backup=path+".previous";
    if (await adapter.exists(backup) && !await adapter.exists(path)) await adapter.rename(backup, path);
  }
  const replace = async (statePath:string, value: unknown) => {
    const label=statePath===localPath?"本机状态":"私人同步基线";
    const backup = statePath + ".previous";
    const next = statePath + ".next";
    const text = JSON.stringify(value);
    await adapter.write(next, text);
    if (await adapter.read(next) !== text) throw new Error(`${label}写入校验失败，已保留原文件`);
    if (await adapter.exists(statePath)) {
      if (await adapter.exists(backup)) await adapter.remove(backup);
      await adapter.rename(statePath, backup);
    }
    try {
      await adapter.rename(next, statePath);
    } catch (error) {
      if (!await adapter.exists(statePath) && await adapter.exists(backup)) await adapter.rename(backup, statePath);
      throw error;
    }
    if (await adapter.read(statePath) !== text) throw new Error(`${label}安装校验失败，已保留恢复记录`);
    if (await adapter.exists(backup)) await adapter.remove(backup);
  };
  const read = async (name: string): Promise<unknown> => {
    const path = prefix + name;
    if (!await adapter.exists(path)) return undefined;
    return JSON.parse(await adapter.read(path)) as unknown;
  };
  const write = (name: string, value: unknown) => adapter.write(prefix + name, JSON.stringify(value));
  const [saved, logs, baseline, board, seq] = await Promise.all([
    // `undefined` means absent; a failed read must never fall back to an old
    // embedded baseline or migrate it over the unreadable file.
    read("local-state.json"), read("diagnostic-logs.json"), read("private-sync-state.json").catch(() => null),
    read("inbox-board.json"), read("ai-bridge-seq.json")
  ]);
  if (saved !== undefined && (!saved || typeof saved !== "object" || Array.isArray(saved))) throw new Error("本机状态格式无效，已保留原文件");
  const config = { ...fields(data) };
  const local = { ...fields(saved) };
  const diagnosticLogs = logs ?? config.diagnosticLogs;
  const privateSyncState = baseline === undefined ? config.privateSyncState : baseline;
  for (const key of localKeys) if (key in config && !(key in local)) local[key] = config[key];
  if (board !== undefined && !("inboxBoard" in local)) local.inboxBoard = board;
  // Multiple legacy versions can coexist after restoring a device backup.
  // Only retire each source after its exact contents are present locally.
  for (const [source,value] of [["pluginData",config.inboxBoard],["legacyFile",board]] as const) {
    if (value === undefined || JSON.stringify(value) === JSON.stringify(local.inboxBoard)) continue;
    const key = `archivedInboxBoard_${source}`;
    if (key in local && JSON.stringify(local[key]) !== JSON.stringify(value)) throw new Error(`旧收件箱归档冲突：${key}，已保留源文件`);
    local[key] = value;
  }
  if (seq !== undefined) {
    const counter = fields(seq).sequence ?? seq;
    if (typeof counter !== "number" || !Number.isSafeInteger(counter) || counter < 0) throw new Error("旧 AI 序号文件格式无效，已保留原文件");
    local.aiBridgeSeq = Math.max(typeof local.aiBridgeSeq === "number" ? local.aiBridgeSeq : 0, counter);
  }
  if (logs === undefined && diagnosticLogs !== undefined) await write("diagnostic-logs.json", diagnosticLogs);
  if (baseline === undefined && privateSyncState !== undefined) await replace(statePath,privateSyncState);
  if (JSON.stringify(local) !== JSON.stringify(saved ?? {})) await replace(localPath,local);
  const migrated = separateKeys.filter(key => key in config && !(key === "privateSyncState" && baseline === null));
  if (migrated.length) {
    for (const key of migrated) delete config[key];
    await saveConfig(config);
  }
  if (board !== undefined) await adapter.remove(prefix + "inbox-board.json");
  if (seq !== undefined) await adapter.remove(prefix + "ai-bridge-seq.json");

  // Each file has one writer. In particular, an event arriving during a
  // progress write must not replace the other fields with an older snapshot.
  const settings = new SerializedPluginData(config, saveConfig);
  const state = new SerializedPluginData(local, snapshot => replace(localPath, snapshot));
  const diagnostics = new SerializedPluginData({}, snapshot => write("diagnostic-logs.json", snapshot.entries));
  let lastBaseline = privateSyncState;
  const privateState = new SerializedPluginData({}, async snapshot => {
    if (lastBaseline === snapshot.value) return;
    await replace(statePath,snapshot.value);
    lastBaseline = snapshot.value;
  });
  return { config, local, diagnosticLogs, privateSyncState, settings, state, diagnostics, privateState };
}
