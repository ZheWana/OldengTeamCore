import { AGENTS_GUIDE_PATH, AGENTS_RULES_PATH, ASSETS_PREFIX, FILE_AUTHORS_PATH, MANIFEST_PATH, PRIVATE_FOLDER } from "./constants";
import { SHARED_PLUGINS_END, SHARED_PLUGINS_START, SHARED_PLUGIN_STATE_PATH } from "./shared-plugins";
import { normalizeVaultPath, type BinaryVault } from "./vault";

export const AGENTS_MANAGED_START = "<!-- >>> Oldeng Team Core managed rules -->";
export const AGENTS_MANAGED_END = "<!-- <<< Oldeng Team Core managed rules -->";

const DEFAULT_HEADING = "# AGENTS.md";
const DEFAULT_PERSONAL_HINT = "<!-- 可在此区块下方补充你自己的个人 Agent 规范（AGENTS.md 不进 Git，仅保留在本机），插件不会覆盖区块外的内容。 -->";
const MANAGED_NOTICE = "> 以下公共规范区块由 **Oldeng Team Core** 插件根据团队配置 `.team/agents-rules.md` 自动维护。任何对该区块的本地修改都会在插件启动或同步时自动还原；如需修改团队公共规范，请在 Obsidian 的 **设置 → Oldeng Team Core → AI 协作与本地接口 → Agent 公共规范** 中编辑。";

function normalizeConfigDir(configDir: string): string {
  return normalizeVaultPath(configDir) || "Obsidian 配置目录";
}

function normalizeLineEndings(content: string): string {
  return content.replace(/\r\n?/g, "\n");
}

export function buildDefaultAgentsRules(configDir: string): string {
  const config = normalizeConfigDir(configDir);
  return [
    "## 1. 强制通过 oldeng-team-core MCP 工具读写笔记",
    "- **必须**优先且强制使用 **`oldeng-team-core` MCP 工具**来读取、检索、新建、编辑、归属与同步知识库笔记，**禁止**绕过 MCP 直接用 shell 或文件系统脚本批量改写、移动、删除笔记。",
    "- 公共笔记读写与检索：`read_note`、`write_note`、`get_note_info`、`search_notes`、`list_unclaimed_notes`、`set_note_authors`、`clear_note_authors`、`get_vault_overview`、`list_local_changes`、`trigger_sync`。",
    `- 私人笔记管理（需用户在插件设置中授权）：\`list_private_notes\`、\`read_private_note\`、\`write_private_note\`、\`publish_private_note\`（将 \`${PRIVATE_FOLDER}/\` 草稿安全发布到公共区）。`,
    `- **未检测到 \`oldeng-team-core\` MCP 时的自动安装指引（AI 自行完成）**：`,
    `  - 插件在桌面端默认自动运行本地桥接服务，并已在本目录生成 \`.mcp.json\` 与零依赖 Stdio 桥接脚本 \`${config}/plugins/team-core/mcp-stdio.mjs\`（自动读取同目录 \`ai-bridge.json\` 的动态端口与令牌，**无明文密钥**）。`,
    `  - 若当前 Agent 未自动加载 \`.mcp.json\`（例如仅读取全局 MCP 配置的客户端，如 Antigravity 的 \`~/.gemini/config/mcp_config.json\`、OpenCode 或其他客户端），**请主动帮用户将以下条目写入当前 Agent 的 MCP 配置文件**（将路径替换为当前知识库的绝对路径），然后提示用户刷新 MCP 或重开会话即可生效：`,
    `    - 服务名：\`oldeng-team-core\``,
    `    - 启动方式（Stdio）：\`command: "node"\`，\`args: ["<当前知识库绝对路径>/${config}/plugins/team-core/mcp-stdio.mjs"]\``,
    "  - 若已接入但连接报错，请提示用户先打开 Obsidian 桌面端并确认 **Oldeng Team Core** 插件已启用，切勿绕过 MCP 硬改仓库。",
    "",
    "## 2. 严禁直接操作根目录 Git 仓库",
    "- **禁止**对本工作区根目录执行任何会修改 Git 状态或历史的命令（如 `git add`、`git commit`、`git push`、`git pull`、`git fetch`、`git merge`、`git rebase`、`git reset`、`git checkout`、`git stash`、`git clean`）以及直接读写 `.git/` 目录。",
    "- 根目录 Git 仓库由 **Oldeng Team Core** 插件统一托管（协调 S3 附件上传、清单更新、Git 提交与冲突双父提交）。同步、拉取、冲突解决与重置必须通过 MCP `trigger_sync` 或由用户在 Obsidian 内通过插件完成。",
    "",
    "## 3. 受插件托管的文件与目录（严禁随意改动）",
    `- \`${MANIFEST_PATH}\`：公共附件 S3 清单，由插件在确认上传成功后自动维护，严禁手动修改。`,
    `- \`${SHARED_PLUGIN_STATE_PATH}\`：团队共享插件白名单，严禁手动修改。`,
    `- \`${FILE_AUTHORS_PATH}\`：文档手动作者归属表，受严格格式校验，仅通过 MCP \`set_note_authors\` / \`clear_note_authors\` 或插件 UI 修改。`,
    `- \`${AGENTS_RULES_PATH}\`：团队 Agent 公共规范源，应通过插件设置面板维护，严禁擅自修改。`,
    `- \`.gitignore\`：\`${SHARED_PLUGINS_START}\` 与 \`${SHARED_PLUGINS_END}\` 之间的区块由插件自动维护，切勿破坏标记或规则。`,
    `- \`${config}/plugins/team-core/data.json\`：包含本机 Git / S3 凭据与个人配置，**严禁泄露、打印、复制到笔记或写入任何公共目录**。`,
    `- 已列入团队共享白名单的 \`${config}/plugins/<plugin-id>/\` 目录会同步给全体成员，不要随意改动其文件或配置。`,
    "",
    "## 4. 公共区域与私人区域边界",
    `- 仅精确路径 \`${PRIVATE_FOLDER}/\` 为本机私人区域（不进入公共 Git，内部附件位于 \`${PRIVATE_FOLDER}/${ASSETS_PREFIX}\`，不上传公共 S3）。`,
    `- 除 \`${ASSETS_PREFIX}\`、\`${PRIVATE_FOLDER}/\`、\`.trash/\`、\`${AGENTS_GUIDE_PATH}\` 及非共享的 \`${config}/\` 外，工作区中几乎所有文件都会被视为公共文件并在下次同步时提交到团队 Git 仓库。名称相似但路径不同的目录（如 \`${PRIVATE_FOLDER}备份/\`）仍属于公共区域。`,
    "- **禁止**在公共目录中放置临时脚本、日志、缓存、敏感凭据、草稿或大型二进制文件。",
    `- **不要**直接通过文件系统在公共区域与 \`${PRIVATE_FOLDER}/\` 之间移动含附件的笔记；应使用 MCP \`publish_private_note\` 或在 Obsidian 内由插件自动迁移独占附件并重写链接。`,
    "",
    "## 5. 附件管理规范",
    `- 公共附件存放在根目录 \`${ASSETS_PREFIX}\`（不进 Git，走 S3 同步），采用内容寻址命名：\`tc-sha256-<64位小写SHA-256>.<扩展名>\`。`,
    "- 不要将图片、PDF、压缩包等二进制附件直接放进普通 Markdown 笔记目录；不要随意删除 `assets/` 中可能被多篇笔记共享的附件。",
    "",
    "## 6. 双向同步与删除保护",
    "- 插件同步为**双向同步**，本地对公共文件的修改和删除会推送到远端并影响所有成员。批量修改、重命名或删除公共文件前必须先向用户确认。",
    "- 若误删公共文件且尚未同步，应提醒用户使用插件的 **「重置本地并重新同步」** 恢复，而非点击立即同步。"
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
