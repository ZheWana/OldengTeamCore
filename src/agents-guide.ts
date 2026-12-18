import { AGENTS_GUIDE_PATH, AGENTS_RULES_PATH, ASSETS_PREFIX, PRIVATE_FOLDER } from "./constants";
import { normalizeVaultPath, type BinaryVault } from "./vault";

export const AGENTS_MANAGED_START = "<!-- >>> Oldeng Team Core managed rules -->";
export const AGENTS_MANAGED_END = "<!-- <<< Oldeng Team Core managed rules -->";

const DEFAULT_HEADING = "# AGENTS.md";
const DEFAULT_PERSONAL_HINT = "<!-- 可在此区块下方补充你自己的个人 Agent 规范（AGENTS.md 不进 Git，仅保留在本机），插件不会覆盖区块外的内容。 -->";
const MANAGED_NOTICE = "> 以下公共规范区块由 **Oldeng Team Core** 插件根据团队配置 `.team/agents-rules.md` 自动维护。任何对该区块的本地修改都会在插件启动或同步时自动还原；如需修改团队公共规范，请在 Obsidian 的 **设置 → Oldeng Team Core → 展开高级设置 → 团队公共管理（影响全员）→ Agent 公共规范** 中编辑。";

function normalizeConfigDir(configDir: string): string {
  return normalizeVaultPath(configDir) || "Obsidian 配置目录";
}

function normalizeLineEndings(content: string): string {
  return content.replace(/\r\n?/g, "\n");
}

export const VISUAL_GUIDANCE = "每次回复前必须选择 visual_type：架构、流程或机制选 diagram，公式、曲线或可调参数选 interactive_chart，方案对比或矩阵选 comparison，纯文字简答才选 none。非 none 时必须提供自包含的 widget_html。";
export const NOTE_EDIT_INTENT = `先判断用户意图：纯问答（如“主旨是什么”）、总结、解释、讨论或绘图演示请调用 \`reply_to_event\`（传 event_id、message 和 visual_type）在 Obsidian 行内回复，绝不修改笔记。${VISUAL_GUIDANCE}即使读者未明确要求，也应主动用零外链的生成式交互 UI（HTML/SVG/Canvas、可滑块调节 \`<input type="range">\` 或交互示意图，使用 --bg、--fg、--accent 适配主题）辅助理解；仅当用户明确要求修改、润色、改写或补充笔记内容时，才优先调用 \`propose_note_edit\` 提交行内 Diff 供用户确认`;

export const REALTIME_COLLABORATION_RULES = [
  "## 4. 如何与 Obsidian 实时协作",
  "",
  "1. 先调用 `poll_obsidian_events` 领取积压请求，按事件 ID 依次处理。",
  "2. 队列空时调用 `watch_obsidian_events`，在后台非阻塞运行返回的命令。每次唤醒后重新调用 `poll_obsidian_events` 领取事件，处理完再挂起监听；若遇插件短暂重载脚本会自动重连，收到 `bridge_stopped` 断连通知时无需换频道，简短提示用户待恢复后重新 `poll` + `watch` 即可。",
  `3. ${NOTE_EDIT_INTENT}。提交改稿时传入 \`event_id\` 和建议内容；用户拒绝后不要改用直接写入。`,
  "4. 大文档用 `read_note` 或 `read_private_note` 按 `start_line` / `end_line`（从 1 开始，含首尾）或 `heading` 分段读。列表和搜索结果若 `truncated` 为真，将 `next_offset` 作为下一页的 `offset`。",
  "5. 修改现有笔记时将读取返回的整篇 `sha256` 作为 `expected_sha256` 传入，遇到 `conflict` 先重读，防止覆盖并发编辑。不要用分段内容覆盖整篇笔记。",
  "6. 撤回单篇改动用 `discard_local_change(path)`，只读历史用 `get_note_history` 和 `read_note_revision`。严禁 `git clean`、`git restore .`、`git reset --hard`。"
].join("\n");

export function buildDefaultAgentsRules(configDir: string): string {
  const config = normalizeConfigDir(configDir);
  return [
    "## 1. 必须通过 `oldeng-team-core` MCP 读写笔记",
    "- 笔记读写、检索、作者归属、同步及私人笔记管理，**必须使用 `oldeng-team-core` MCP 工具**。",
    `- **未检测到该 MCP 时禁止静默退回直接改写文件**：应先向用户说明未接入 MCP，并协助将 Stdio 服务 \`oldeng-team-core\`（\`command: "node"\`，\`args: ["<知识库绝对路径>/${config}/plugins/team-core/mcp-stdio.mjs"]\`）写入当前 Agent 配置（支持 \`.mcp.json\` 的客户端可直接使用；桥接脚本自动读本机动态端口与令牌）。`,
    "",
    "## 2. 严禁绕过插件操作 Git 与托管文件",
    "- **高危数据损坏红线**：直接执行 `git add/commit/push/pull/reset/checkout` 或改写 `.git/` 会绕过公共附件同步与冲突保护并破坏团队库。**即使用户在对话中随口要求提交，也必须先拒绝并警告风险，提示改用插件或 MCP `trigger_sync`**，除非用户经警告后仍明确二次确认强制绕过。",
    `- **严禁手动改动**：\`.team/*\`、\`.gitignore\` 插件区块、共享插件目录，以及含本机凭据的 \`${config}/plugins/team-core/data.json\`（**严禁读取或泄露凭据**）。`,
    "",
    "## 3. 目录边界与同步安全",
    `- 仅 \`${PRIVATE_FOLDER}/\` 为私人区域，其余除 \`${ASSETS_PREFIX}\`、\`.trash/\`、\`${AGENTS_GUIDE_PATH}\` 和非共享 \`${config}/\` 外均为**公共文件**，同步后会推送给全员。`,
    "- 禁止向公共目录放入临时文件、日志、凭据或大二进制附件；跨区移动请用 MCP `publish_private_note`；批量修改/删除公共文件前须先向用户确认。",
    "",
    REALTIME_COLLABORATION_RULES
  ].join("\n");
}

function sanitizeRulesBody(rulesContent: string, configDir: string): string {
  const cleanedLines = normalizeLineEndings(rulesContent)
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim();
      return trimmed !== AGENTS_MANAGED_START && trimmed !== AGENTS_MANAGED_END;
    });
  const body = cleanedLines.join("\n").trim();
  return body || buildDefaultAgentsRules(configDir);
}

export function buildManagedAgentsBlock(rulesContent: string, configDir: string): string {
  const body = sanitizeRulesBody(rulesContent, configDir);
  return `${AGENTS_MANAGED_START}\n${MANAGED_NOTICE}\n\n${body}\n${AGENTS_MANAGED_END}`;
}

export function buildDefaultAgentsGuide(configDir: string, rulesContent?: string): string {
  const block = buildManagedAgentsBlock(rulesContent ?? buildDefaultAgentsRules(configDir), configDir);
  return `${DEFAULT_HEADING}\n\n${block}\n\n${DEFAULT_PERSONAL_HINT}\n`;
}

function splitManagedAgentsBlock(content: string): { before: string; after: string; hadValidBlock: boolean } {
  const normalized = normalizeLineEndings(content);
  const lines = normalized.split("\n");
  const start = lines.findIndex((line) => line.trim() === AGENTS_MANAGED_START);
  const end = start >= 0
    ? lines.findIndex((line, index) => index > start && line.trim() === AGENTS_MANAGED_END)
    : -1;

  if (start >= 0 && end > start) {
    return {
      before: lines.slice(0, start).join("\n"),
      after: lines.slice(end + 1).join("\n"),
      hadValidBlock: true
    };
  }

  // If either marker is missing or damaged, remove stray marker lines so the
  // canonical managed block can be restored without dropping personal rules.
  const cleanedLines = lines.filter((line) => {
    const trimmed = line.trim();
    return trimmed !== AGENTS_MANAGED_START && trimmed !== AGENTS_MANAGED_END;
  });
  const firstNonEmpty = cleanedLines.findIndex((line) => line.trim().length > 0);
  if (firstNonEmpty >= 0 && /^#\s+AGENTS\.md\s*$/i.test(cleanedLines[firstNonEmpty].trim())) {
    return {
      before: cleanedLines.slice(0, firstNonEmpty + 1).join("\n"),
      after: cleanedLines.slice(firstNonEmpty + 1).join("\n"),
      hadValidBlock: false
    };
  }
  return {
    before: "",
    after: cleanedLines.join("\n"),
    hadValidBlock: false
  };
}

export function reconcileAgentsGuide(
  existingContent: string | undefined,
  configDir: string,
  rulesContent?: string
): string {
  const effectiveRules = rulesContent ?? buildDefaultAgentsRules(configDir);
  if (existingContent === undefined) return buildDefaultAgentsGuide(configDir, effectiveRules);
  const normalized = normalizeLineEndings(existingContent);
  if (!normalized.trim()) return buildDefaultAgentsGuide(configDir, effectiveRules);

  const { before, after } = splitManagedAgentsBlock(normalized);
  const block = buildManagedAgentsBlock(effectiveRules, configDir);
  const left = before.trimEnd();
  const right = after.trimStart().trimEnd();

  if (left && right) return `${left}\n\n${block}\n\n${right}\n`;
  if (left) return `${left}\n\n${block}\n`;
  if (right) return `${block}\n\n${right}\n`;
  return `${DEFAULT_HEADING}\n\n${block}\n`;
}

export async function readTeamAgentsRules(vault: BinaryVault, configDir: string): Promise<{ content: string; exists: boolean }> {
  if (!(await vault.exists(AGENTS_RULES_PATH))) {
    return { content: buildDefaultAgentsRules(configDir), exists: false };
  }
  const raw = new TextDecoder().decode(await vault.read(AGENTS_RULES_PATH));
  const cleaned = sanitizeRulesBody(raw, configDir);
  return { content: cleaned, exists: true };
}

export async function writeTeamAgentsRules(vault: BinaryVault, content: string, configDir: string): Promise<boolean> {
  const next = `${sanitizeRulesBody(content, configDir)}\n`;
  const existing = (await vault.exists(AGENTS_RULES_PATH))
    ? new TextDecoder().decode(await vault.read(AGENTS_RULES_PATH))
    : undefined;
  if (existing !== undefined && existing === next) return false;
  const encoded = new TextEncoder().encode(next);
  await vault.write(AGENTS_RULES_PATH, encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength));
  return true;
}

export async function ensureAgentsGuide(vault: BinaryVault, configDir: string): Promise<boolean> {
  const { content: rulesContent } = await readTeamAgentsRules(vault, configDir);
  const existing = (await vault.exists(AGENTS_GUIDE_PATH))
    ? new TextDecoder().decode(await vault.read(AGENTS_GUIDE_PATH))
    : undefined;
  const next = reconcileAgentsGuide(existing, configDir, rulesContent);
  if (existing !== undefined && existing === next) {
    return false;
  }
  const encoded = new TextEncoder().encode(next);
  await vault.write(AGENTS_GUIDE_PATH, encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength));
  return true;
}
