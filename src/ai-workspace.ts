import type { App } from "obsidian";
import { ASSETS_PREFIX, FILE_AUTHORS_PATH, PRIVATE_FOLDER, UNCLAIMED_AUTHOR } from "./constants";
import type { TeamCoreSettings } from "./types";
import { ensureAgentsGuide, REALTIME_COLLABORATION_RULES } from "./agents-guide";
import { createVaultAdapter, normalizeVaultPath } from "./vault";

export const AGENTS_MD_PATH = "AGENTS.md";
export const CLAUDE_MD_PATH = "CLAUDE.md";
export const PROJECT_MCP_CONFIG_PATH = ".mcp.json";
export const AI_BRIDGE_SERVER_NAME = "oldeng-team-core";
export const AI_BRIDGE_PLUGIN_DIR = "plugins/team-core";
export const AI_BRIDGE_SHIM_FILENAME = "mcp-stdio.mjs";
export const AI_BRIDGE_STATE_FILENAME = "ai-bridge.json";
export const AI_BRIDGE_SEQ_FILENAME = "ai-bridge-seq.json";

export function externalAiPrompt(vaultName: string): string {
  return `请通过 ${AI_BRIDGE_SERVER_NAME} MCP 与 Obsidian 知识库「${vaultName}」开始实时协作：先调用 poll_obsidian_events 处理积压请求，队列空时调用 watch_obsidian_events 挂起后台监听，唤醒后按工具说明与 AGENTS.md 规范持续协作。`;
}

export async function copyExternalAiPrompt(vaultName: string, clipboard: Pick<Clipboard, "writeText">, notify: (message: string) => void): Promise<void> {
  try {
    await clipboard.writeText(externalAiPrompt(vaultName));
  } catch {
    notify("复制失败，请检查剪贴板权限后重试");
    return;
  }
  notify("已复制启动词，粘贴到已接入本地接口的外部 AI 窗口即可开始协作");
}

export function aiBridgeShimPath(configDir: string): string {
  return normalizeVaultPath(`${configDir}/${AI_BRIDGE_PLUGIN_DIR}/${AI_BRIDGE_SHIM_FILENAME}`);
}

export function aiBridgeStatePath(configDir: string): string {
  return normalizeVaultPath(`${configDir}/${AI_BRIDGE_PLUGIN_DIR}/${AI_BRIDGE_STATE_FILENAME}`);
}

export function aiBridgeSeqPath(configDir: string): string {
  return normalizeVaultPath(`${configDir}/${AI_BRIDGE_PLUGIN_DIR}/${AI_BRIDGE_SEQ_FILENAME}`);
}

export function renderAgentsMarkdown(settings: Pick<TeamCoreSettings, "authorDisplayMappings">, configDir: string): string {
  const mappingEntries = Object.entries(settings.authorDisplayMappings)
    .filter(([source, display]) => source.trim() && display.trim())
    .sort(([left], [right]) => left.localeCompare(right));

  const memberTable = mappingEntries.length
    ? [
      "| Git 账号 | 显示姓名 |",
      "| :--- | :--- |",
      ...mappingEntries.map(([source, display]) => `| \`${source}\` | ${display} |`)
    ].join("\n")
    : "_尚未配置成员显示名称映射，可在 Obsidian 的 Oldeng Team Core 设置中维护。_";

  const shimPath = aiBridgeShimPath(configDir);

  return [
    "# 团队 Obsidian 知识库 AI 协作规范",
    "",
    "本知识库由 **Oldeng Team Core** 插件管理同步、附件与作者归属。任何在此目录工作的 AI Agent（Antigravity、Claude Code、OpenCode、Cursor、Codex 等）都必须遵守以下规则。",
    "",
    "## 1. 安全红线（必须严格遵守）",
    "",
    `- **严禁将 \`${PRIVATE_FOLDER}/\` 提交到公共 Git**：该目录为成员个人私密空间，由插件独立的私人同步通道管理。绝对不要对其执行 \`git add\` 或 \`git commit\`。`,
    `- **严禁直接将图片或大文件提交到 Git**：公共附件统一存放在 \`${ASSETS_PREFIX}\` 并由插件上传至对象存储，请勿使用 \`git add -f\` 强制跟踪 \`${ASSETS_PREFIX}\`。`,
    `- **严禁随意修改 \`${configDir}/\`**：该目录包含 Obsidian 与插件的本机配置及密钥状态。`,
    "- **优先通过本地 MCP 工具操作**：涉及同步、作者归属、双向链接检索和私人笔记管理时，优先调用本目录 `.mcp.json` 暴露的 `oldeng-team-core` MCP 工具，不要绕过插件直接执行危险的 Git 命令。",
    "",
    "## 2. 作者归属规则",
    "",
    `- 初始批量导入且尚未被成员编辑过的历史笔记默认显示为 \`${UNCLAIMED_AUTHOR}\`。`,
    `- 手动作者归属记录在 \`${FILE_AUTHORS_PATH}\`，请通过 MCP 工具 \`set_note_authors\` / \`clear_note_authors\` 修改，不要手改 JSON 结构。`,
    "- 帮他人润色、排版或修复格式时，除非用户明确要求，否则不要将文档作者覆盖为当前用户。",
    "",
    "### 团队成员名称映射",
    "",
    memberTable,
    "",
    "## 3. 本地目录级 MCP 工具（`oldeng-team-core`）",
    "",
    `本目录已配置 \`.mcp.json\`，通过 \`node ${shimPath}\` 自动连接当前正在运行的 Obsidian 桌面端插件（仅监听本机 \`127.0.0.1\`，凭证存放在本地配置目录中，无明文密钥泄露风险）。`,
    "",
    "常用工具一览：",
    "- **状态与同步**：`get_vault_overview`、`list_local_changes`、`trigger_sync`",
    "- **知识图谱与检索**：`get_note_info`（含作者、Frontmatter、标签、大纲、出链与反链）、`search_notes`（支持按标题、标签、作者或死链筛选）",
    "- **作者治理**：`list_unclaimed_notes`、`set_note_authors`、`clear_note_authors`",
    `- **私人笔记管理（需在插件设置中显式授权）**：\`list_private_notes\`、\`read_private_note\`、\`write_private_note\`、\`publish_private_note\`（将 \`${PRIVATE_FOLDER}/\` 中的草稿安全发布到公共知识库）`,
    "",
    "> 如果 MCP 提示未连接，请确认 Obsidian 已打开当前知识库，并在 **设置 → Oldeng Team Core → AI 协作与本地 MCP** 中开启「启用本地 AI MCP 服务」。",
    "",
    REALTIME_COLLABORATION_RULES,
    ""
  ].join("\n");
}

export function renderClaudeMdPointer(): string {
  return `@${AGENTS_MD_PATH}\n`;
}

export function renderMcpConfigJson(configDir: string, absoluteShimPath?: string): string {
  return `${JSON.stringify({
    mcpServers: {
      [AI_BRIDGE_SERVER_NAME]: {
        command: "node",
        args: [absoluteShimPath || aiBridgeShimPath(configDir)]
      }
    }
  }, null, 2)}\n`;
}

export async function ensureProjectMcpConfig(app: App): Promise<boolean> {
  const configDir = app.vault.configDir;
  const expectedEntry = {
    command: "node",
    args: [aiBridgeShimPath(configDir)]
  };
  let root: Record<string, unknown> = {};
  let existingRaw: string | undefined;
  if (await app.vault.adapter.exists(PROJECT_MCP_CONFIG_PATH)) {
    existingRaw = await app.vault.adapter.read(PROJECT_MCP_CONFIG_PATH);
    try {
      const parsed: unknown = JSON.parse(existingRaw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        root = parsed as Record<string, unknown>;
      }
    } catch {
      // Preserve malformed user file instead of overwriting it silently
      return false;
    }
  }
  const servers = (root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers))
    ? { ...(root.mcpServers as Record<string, unknown>) }
    : {};
  servers[AI_BRIDGE_SERVER_NAME] = expectedEntry;
  const nextRaw = `${JSON.stringify({ ...root, mcpServers: servers }, null, 2)}\n`;
  if (existingRaw === nextRaw) return false;
  await app.vault.adapter.write(PROJECT_MCP_CONFIG_PATH, nextRaw);
  return true;
}

export function renderMcpStdioShimScript(): string {
  return [
    "#!/usr/bin/env node",
    "// Universal zero-dependency stdio bridge for Oldeng Team Core local AI MCP server.",
    "// Reads sibling ai-bridge.json dynamically so multiple vaults and restarts stay in sync.",
    "import { readFileSync } from \"node:fs\";",
    "import readline from \"node:readline\";",
    "import process from \"node:process\";",
    "",
    "const stateUrl = new URL(\"./ai-bridge.json\", import.meta.url);",
    "",
    "function readBridgeState() {",
    "  try {",
    "    const raw = readFileSync(stateUrl, \"utf8\");",
    "    const parsed = JSON.parse(raw);",
    "    if (typeof parsed?.port === \"number\" && typeof parsed?.token === \"string\" && parsed.token) {",
    "      return { port: parsed.port, token: parsed.token, epoch: typeof parsed.epoch === \"string\" ? parsed.epoch : \"\" };",
    "    }",
    "  } catch {",
    "    // Obsidian not running or AI Bridge not enabled",
    "  }",
    "  return null;",
    "}",
    "",
    "async function waitBridgeState(previousEpoch, maxWaitMs = 2500) {",
    "  const deadline = Date.now() + maxWaitMs;",
    "  while (true) {",
    "    const next = readBridgeState();",
    "    if (next && (!previousEpoch || !next.epoch || next.epoch !== previousEpoch)) return next;",
    "    if (Date.now() >= deadline) return readBridgeState();",
    "    await new Promise(resolve => setTimeout(resolve, 200));",
    "  }",
    "}",
    "",
    "function writeJson(payload) {",
    "  process.stdout.write(`${JSON.stringify(payload)}\\n`);",
    "}",
    "",
    "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
    "rl.on(\"line\", async (line) => {",
    "  const trimmed = line.trim();",
    "  if (!trimmed) return;",
    "  let msg;",
    "  try {",
    "    msg = JSON.parse(trimmed);",
    "  } catch {",
    "    writeJson({ jsonrpc: \"2.0\", id: null, error: { code: -32700, message: \"Parse error\" } });",
    "    return;",
    "  }",
    "  const hasId = Object.prototype.hasOwnProperty.call(msg, \"id\");",
    "  let state = readBridgeState() ?? await waitBridgeState(\"\", 2500);",
    "  if (!state) {",
    "    if (hasId) {",
    "      writeJson({",
    "        jsonrpc: \"2.0\",",
    "        id: msg.id,",
    "        error: {",
    "          code: -32000,",
    "          message: \"Obsidian 未运行、插件正在重载或 Oldeng Team Core 本地 AI MCP 未开启。请确认 Obsidian 已打开并启用本地 AI MCP 后重试。\"",
    "        }",
    "      });",
    "    }",
    "    return;",
    "  }",
    "  const postMcp = (target) => fetch(`http://127.0.0.1:${target.port}/mcp`, {",
    "    method: \"POST\",",
    "    headers: {",
    "      \"Content-Type\": \"application/json\",",
    "      Authorization: `Bearer ${target.token}`",
    "    },",
    "    body: JSON.stringify(msg)",
    "  });",
    "  try {",
    "    let response = await postMcp(state);",
    "    if (response.status === 401) {",
    "      const refreshed = await waitBridgeState(state.epoch, 2500);",
    "      if (refreshed) response = await postMcp(refreshed);",
    "    }",
    "    if (response.status === 204 || !hasId) return;",
    "    const text = await response.text();",
    "    if (text.trim()) process.stdout.write(`${text.trim()}\\n`);",
    "  } catch (error) {",
    "    const refreshed = await waitBridgeState(state.epoch, 2500);",
    "    if (refreshed) {",
    "      try {",
    "        const response = await postMcp(refreshed);",
    "        if (response.status === 204 || !hasId) return;",
    "        const text = await response.text();",
    "        if (text.trim()) process.stdout.write(`${text.trim()}\\n`);",
    "        return;",
    "      } catch {}",
    "    }",
    "    if (hasId) {",
    "      writeJson({",
    "        jsonrpc: \"2.0\",",
    "        id: msg.id,",
    "        error: {",
    "          code: -32001,",
    "          message: `无法连接 Obsidian 本地 AI MCP (${error instanceof Error ? error.message : String(error)})`",
    "        }",
    "      });",
    "    }",
    "  }",
    "});",
    ""
  ].join("\n");
}

export function renderWatchEventsScript(): string {
  return String.raw`import { readFileSync } from 'node:fs';
import { get } from 'node:http';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
const { values } = parseArgs({ options: {
  timeout: { type:'string', default:'0' },
  'reconnect-grace': { type:'string', default:'15000' }
} });
const timeout = Number(values.timeout), graceMs = Number(values['reconnect-grace']);
if (![timeout, graceMs].every(n => Number.isSafeInteger(n) && n >= 0)) throw Error('Invalid timeout');
const stateUrl = new URL('./ai-bridge.json', import.meta.url);
const readState = () => {
  try {
    const parsed = JSON.parse(readFileSync(stateUrl, 'utf8'));
    if (typeof parsed?.port === 'number' && typeof parsed?.token === 'string' && parsed.token) {
      return { port: parsed.port, token: parsed.token, epoch: typeof parsed.epoch === 'string' ? parsed.epoch : '' };
    }
  } catch {}
  return null;
};
let done = false, activeReq = null, reconnectTimer = null, graceStart = 0, stoppedToken = '', stoppedEpoch = '', stoppedPort = 0, lastReason = '';
const finish = (payload, code = 0) => {
  if (done) return;
  done = true;
  clearTimeout(reconnectTimer);
  try { activeReq?.destroy(); } catch {}
  if (payload !== undefined) process.stdout.write(JSON.stringify(payload)+'\n', () => process.exit(code));
  else process.exit(code);
};
const disconnect = (reason) => finish({
  type: 'bridge_stopped',
  status: 'disconnected',
  reason,
  guidance: 'Obsidian 协作连接已断开（'+reason+'），无需更换频道或另开会话。请简短告知用户监听已暂停；待 Obsidian 重新打开或重载完成后，先调用 poll_obsidian_events() 再调用 watch_obsidian_events() 恢复监听（切勿死循环重试）。'
}, 0);
const scheduleReconnect = (reason, state = null) => {
  if (done) return;
  lastReason = reason || lastReason || 'Obsidian 插件正在重载或已关闭';
  if (state?.token) stoppedToken = state.token;
  if (state?.epoch) stoppedEpoch = state.epoch;
  if (state?.port) stoppedPort = state.port;
  if (!graceStart) graceStart = Date.now();
  if (Date.now() - graceStart >= graceMs) return disconnect(lastReason);
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    const next = readState();
    if (!next) {
      stoppedToken = ''; stoppedEpoch = ''; stoppedPort = 0;
    } else if (!stoppedToken || (next.epoch && stoppedEpoch && next.epoch !== stoppedEpoch) || next.token !== stoppedToken || next.port !== stoppedPort) {
      return connect(next);
    }
    scheduleReconnect(lastReason);
  }, 250);
};
const connect = (state = readState()) => {
  if (done) return;
  if (!state) return scheduleReconnect('Obsidian 本地协作服务未运行或正在重载');
  let eventName = 'message', sawStop = false;
  const req = get({ hostname:'127.0.0.1', port:state.port, path:'/events/stream', headers:{ Authorization:'Bearer '+state.token } }, res => {
    if (res.statusCode === 401) { req.destroy(); return scheduleReconnect('Obsidian 插件会话令牌已轮换，正在重连', state); }
    if (res.statusCode !== 200) { req.destroy(); return scheduleReconnect('Obsidian HTTP '+res.statusCode, state); }
    graceStart = 0; stoppedToken = ''; stoppedEpoch = ''; stoppedPort = 0;
    const lines = createInterface({ input:res });
    lines.on('line', line => {
      if (done) return;
      if (!line) { eventName = 'message'; return; }
      if (line.startsWith('event:')) { eventName = line.slice(6).trim() || 'message'; return; }
      if (!line.startsWith('data:')) return;
      let payload;
      try { payload = JSON.parse(line.slice(5)); } catch { return; }
      if (eventName === 'bridge_stopped') {
        sawStop = true;
        lines.removeAllListeners();
        req.destroy();
        return scheduleReconnect(payload?.message || 'Obsidian 插件正在重载或关闭', { ...state, epoch: payload?.epoch || state.epoch });
      }
      lines.removeAllListeners();
      finish(payload, 0);
    });
    lines.on('close', () => { if (!done && !sawStop) scheduleReconnect('Obsidian 监听连接已关闭', state); });
  });
  activeReq = req;
  req.on('error', err => { if (!done && !sawStop) scheduleReconnect(err.message, state); });
};
if (timeout) setTimeout(() => finish(undefined, 124), timeout * 1000).unref();
connect();
`;
}

export async function ensureAiBridgeShim(app: App): Promise<string> {
  const shimPath = aiBridgeShimPath(app.vault.configDir);
  const folder = shimPath.slice(0, shimPath.lastIndexOf("/"));
  if (folder && !(await app.vault.adapter.exists(folder))) {
    await app.vault.adapter.mkdir(folder);
  }
  await app.vault.adapter.write(shimPath, renderMcpStdioShimScript());
  await app.vault.adapter.write(`${folder}/watch-events.mjs`, renderWatchEventsScript());
  return shimPath;
}

export async function syncAiWorkspaceFiles(
  app: App,
  settings: Pick<TeamCoreSettings, "authorDisplayMappings">,
  options: { includeClaudePointer?: boolean } = {}
): Promise<string[]> {
  const configDir = app.vault.configDir;
  const written: string[] = [];

  await ensureAgentsGuide(createVaultAdapter(app.vault.adapter), configDir);
  written.push(AGENTS_MD_PATH);

  if (await ensureProjectMcpConfig(app)) {
    written.push(PROJECT_MCP_CONFIG_PATH);
  }

  const shimPath = await ensureAiBridgeShim(app);
  written.push(shimPath);

  if (options.includeClaudePointer !== false && !(await app.vault.adapter.exists(CLAUDE_MD_PATH))) {
    await app.vault.adapter.write(CLAUDE_MD_PATH, renderClaudeMdPointer());
    written.push(CLAUDE_MD_PATH);
  }

  return written;
}
