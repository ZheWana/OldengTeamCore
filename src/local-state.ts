import type { DataAdapter } from "obsidian";
import { SerializedPluginData } from "./persistence";

type Files = Pick<DataAdapter, "exists" | "read" | "write" | "remove">;
type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}

const localKeys = ["readingProgress", "readingProgressDeleted", "externalReadingProgress", "recentExternalPdfs", "inboxBoard", "inboxReceipts", "aiBridgeSeq"];
const separateKeys = [...localKeys, "privateSyncState", "diagnosticLogs"];

/** Publish all destinations before retiring any source. A restart between those
 * steps reuses the completed copies, including a possibly newer event counter. */
export async function openLocalState(adapter: Files, configDir: string, data: unknown, saveConfig: (config: Fields) => Promise<void>) {
  const prefix = `${configDir}/plugins/team-core/`;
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
  if (seq !== undefined) {
    const counter = fields(seq).sequence ?? seq;
    if (typeof counter !== "number" || !Number.isSafeInteger(counter) || counter < 0) throw new Error("旧 AI 序号文件格式无效，已保留原文件");
    local.aiBridgeSeq = Math.max(typeof local.aiBridgeSeq === "number" ? local.aiBridgeSeq : 0, counter);
  }
  if (logs === undefined && diagnosticLogs !== undefined) await write("diagnostic-logs.json", diagnosticLogs);
  if (baseline === undefined && privateSyncState !== undefined) await write("private-sync-state.json", privateSyncState);
  if (JSON.stringify(local) !== JSON.stringify(saved ?? {})) await write("local-state.json", local);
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
  const state = new SerializedPluginData(local, snapshot => write("local-state.json", snapshot));
  const diagnostics = new SerializedPluginData({}, snapshot => write("diagnostic-logs.json", snapshot.entries));
  let lastBaseline = privateSyncState;
  const privateState = new SerializedPluginData({}, async snapshot => {
    if (lastBaseline === snapshot.value) return;
    await write("private-sync-state.json", snapshot.value);
    lastBaseline = snapshot.value;
  });
  return { config, local, diagnosticLogs, privateSyncState, settings, state, diagnostics, privateState };
}
