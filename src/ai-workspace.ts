import type { App } from "obsidian";
import { ASSETS_PREFIX, FILE_AUTHORS_PATH, PRIVATE_FOLDER, UNCLAIMED_AUTHOR } from "./constants";
import type { TeamCoreSettings } from "./types";
import { ensureAgentsGuide, NOTE_EDIT_INTENT, REALTIME_COLLABORATION_RULES } from "./agents-guide";
import { createVaultAdapter, normalizeVaultPath } from "./vault";

export const AGENTS_MD_PATH = "AGENTS.md";
export const CLAUDE_MD_PATH = "CLAUDE.md";
export const PROJECT_MCP_CONFIG_PATH = ".mcp.json";
export const AI_BRIDGE_SERVER_NAME = "oldeng-team-core";
export const AI_BRIDGE_PLUGIN_DIR = "plugins/team-core";
export const AI_BRIDGE_SHIM_FILENAME = "mcp-stdio.mjs";
export const AI_BRIDGE_STATE_FILENAME = "ai-bridge.json";

export function externalAiPrompt(vaultName: string): string {
  return `请通过 ${AI_BRIDGE_SERVER_NAME} MCP 与 Obsidian 知识库「${vaultName}」协作：先调用 poll_obsidian_events 处理积压请求，再调用 watch_obsidian_events 并在后台运行返回的命令；唤醒后再次调用 poll_obsidian_events 领取事件；每个请求都要${NOTE_EDIT_INTENT}；修改笔记时将读取所得的 sha256 作为 expected_sha256 传入，撤回单篇改动用 discard_local_change，处理完继续挂起监听。`;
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
    "      return { port: parsed.port, token: parsed.token };",
    "    }",
    "  } catch {",
    "    // Obsidian not running or AI Bridge not enabled",
    "  }",
    "  return null;",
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
    "  const state = readBridgeState();",
    "  if (!state) {",
    "    if (hasId) {",
    "      writeJson({",
    "        jsonrpc: \"2.0\",",
    "        id: msg.id,",
    "        error: {",
    "          code: -32000,",
    "          message: \"Obsidian 未运行或 Oldeng Team Core 本地 AI MCP 未开启。请打开 Obsidian 并在插件设置中启用本地 AI MCP 服务。\"",
    "        }",
    "      });",
    "    }",
    "    return;",
    "  }",
    "  try {",
    "    const response = await fetch(`http://127.0.0.1:${state.port}/mcp`, {",
    "      method: \"POST\",",
    "      headers: {",
    "        \"Content-Type\": \"application/json\",",
    "        Authorization: `Bearer ${state.token}`",
    "      },",
    "      body: JSON.stringify(msg)",
    "    });",
    "    if (response.status === 204 || !hasId) return;",
    "    const text = await response.text();",
    "    if (text.trim()) process.stdout.write(`${text.trim()}\\n`);",
    "  } catch (error) {",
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
const { values } = parseArgs({ options: { 'after-id': { type:'string', default:'0' }, timeout: { type:'string', default:'0' } } });
const after = Number(values['after-id']), timeout = Number(values.timeout);
if (![after, timeout].every(n => Number.isSafeInteger(n) && n >= 0)) throw Error('Invalid cursor or timeout');
const { port, token } = JSON.parse(readFileSync(new URL('./ai-bridge.json', import.meta.url), 'utf8'));
const req = get({ hostname:'127.0.0.1', port, path:'/events/stream?after_id='+after, headers:{ Authorization:'Bearer '+token } }, res => {
  if (res.statusCode !== 200) throw Error('Bridge HTTP '+res.statusCode);
  const lines = createInterface({ input:res });
  lines.on('line', line => {
    if (!line.startsWith('data:')) return;
    const event = JSON.parse(line.slice(5));
    if (event.id <= after) return;
    process.stdout.write(JSON.stringify(event)+'\n', () => process.exit(0));
    lines.removeAllListeners();
    req.destroy();
  });
  lines.on('close', () => { process.exitCode = 1; });
});
req.on('error', err => { console.error(err.message); process.exitCode = 1; });
if (timeout) setTimeout(() => process.exit(124), timeout * 1000).unref();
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
