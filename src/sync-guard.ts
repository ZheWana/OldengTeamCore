import { FILE_AUTHORS_PATH, MANIFEST_PATH, PRIVATE_FOLDER } from "./constants";
import { parseFileAuthorRegistry } from "./file-authors";
import { parseAssetManifest } from "./manifest";
import { maskMarkdownCode } from "./markdown-code";
import { hasPersonalReading } from "./reading-markdown";
import { parseSharedPluginDocument, SHARED_PLUGIN_STATE_PATH } from "./shared-plugins";
import type { TeamCoreSettings } from "./types";
import { collectPrivateAttachmentReferences, isAssetPath, isConfigPath, isImageAttachmentPath, normalizeVaultPath, type BinaryVault } from "./vault";

export const MAX_PUBLIC_GIT_BINARY_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_SCAN_BYTES = 512 * 1024;
const CONFIG_BUNDLE_PATTERN = /(^|[^A-Za-z0-9_-])(tc1|tcp1)\.[A-Za-z0-9_-]{24,}/;
const PRIVATE_WIKILINK_PATTERN = new RegExp(`\\[\\[[ \\t]*${PRIVATE_FOLDER}/[^\\]\\r\\n]+\\]\\]`);
const PRIVATE_MDLINK_PATTERN = new RegExp(`\\]\\(\\s*<?(?:\\./)?${PRIVATE_FOLDER}/[^>)]+>?\\s*\\)`);
const JUNK_SEGMENT_PATTERN = /(^|\/)(node_modules|__pycache__|\.venv)(\/|$)/i;
const JUNK_EXTENSION_PATTERN = /\.(tmp|log)$/i;
const TEXT_SCAN_EXTENSIONS = /\.(md|txt|json|yml|yaml)$/i;
const MIN_SECRET_SCAN_LENGTH = 8;

export type SyncGuardViolationKind =
  | "corrupted-meta"
  | "private-link"
  | "private-reading"
  | "leaked-secret"
  | "oversized-binary"
  | "junk-file"
  | "raw-image";

export interface SyncGuardViolation {
  kind: SyncGuardViolationKind;
  path: string;
  message: string;
}

function collectConfiguredSecrets(settings: Pick<
  TeamCoreSettings,
  "gitPassword" | "s3SecretKey" | "attachmentWebdavPassword" | "privateWebdavPassword" | "privateS3SecretKey"
>): string[] {
  const candidates = [
    settings.gitPassword,
    settings.s3SecretKey,
    settings.attachmentWebdavPassword,
    settings.privateWebdavPassword,
    settings.privateS3SecretKey
  ];
  return [...new Set(candidates.map((v) => v.trim()).filter((v) => v.length >= MIN_SECRET_SCAN_LENGTH))];
}

function containsPrivateMarkdownLink(markdown: string, filepath: string): boolean {
  if (collectPrivateAttachmentReferences(markdown, filepath).length > 0) return true;
  const withoutCode = maskMarkdownCode(markdown);
  return PRIVATE_WIKILINK_PATTERN.test(withoutCode) || PRIVATE_MDLINK_PATTERN.test(withoutCode);
}

export async function validatePublicChangesBeforeCommit(
  vault: Pick<BinaryVault, "stat" | "read">,
  paths: readonly string[],
  settings: Pick<
    TeamCoreSettings,
    "gitPassword" | "s3SecretKey" | "attachmentWebdavPassword" | "privateWebdavPassword" | "privateS3SecretKey"
  >,
  configDir: string
): Promise<SyncGuardViolation[]> {
  const violations: SyncGuardViolation[] = [];
  const secrets = collectConfiguredSecrets(settings);
  const decoder = new TextDecoder();

  for (const rawPath of [...new Set(paths.map(normalizeVaultPath).filter(Boolean))]) {
    const info = await vault.stat(rawPath);
    if (!info || info.type !== "file") continue;

    // 1. Strict schema validation for .team/*.json metadata files
    if (rawPath === MANIFEST_PATH || rawPath === SHARED_PLUGIN_STATE_PATH || rawPath === FILE_AUTHORS_PATH) {
      try {
        const text = decoder.decode(await vault.read(rawPath));
        if (rawPath === MANIFEST_PATH) {
          parseAssetManifest(text);
        } else if (rawPath === SHARED_PLUGIN_STATE_PATH) {
          parseSharedPluginDocument(text);
        } else {
          parseFileAuthorRegistry(text);
        }
      } catch (error) {
        violations.push({
          kind: "corrupted-meta",
          path: rawPath,
          message: `元数据文件已损坏（${rawPath}）：${error instanceof Error ? error.message : String(error)}。请从 Git 恢复后再同步。`
        });
      }
      continue;
    }

    const markdown = /\.md$/i.test(rawPath);
    const note = decoder.decode(await vault.read(rawPath));
    if (note && hasPersonalReading(note)) {
      violations.push({kind:"private-reading",path:rawPath,message:`公共笔记包含个人阅读记录（${rawPath}），请将记录移回私人笔记。`});
    }
    if (rawPath.startsWith(".team/")) continue;

    // 2. Reject obvious temporary/build junk & oversized binaries outside shared plugin dirs
    if (!isConfigPath(rawPath, configDir)) {
      if (JUNK_SEGMENT_PATTERN.test(rawPath) || JUNK_EXTENSION_PATTERN.test(rawPath)) {
        violations.push({
          kind: "junk-file",
          path: rawPath,
          message: `检测到临时或构建产物文件（${rawPath}），已拦截推送。请将其移出公共知识库或删除。`
        });
        continue;
      }

      if (!isAssetPath(rawPath) && isImageAttachmentPath(rawPath)) {
        violations.push({
          kind: "raw-image",
          path: rawPath,
          message: `检测到直接放入普通目录的图片文件（${rawPath}），禁止直接提交进 Git。请通过 MCP import_attachment 或 Obsidian 粘贴导入到 assets/。`
        });
        continue;
      }

      if (!rawPath.toLowerCase().endsWith(".md") && info.size > MAX_PUBLIC_GIT_BINARY_BYTES) {
        const mb = (info.size / (1024 * 1024)).toFixed(1);
        violations.push({
          kind: "oversized-binary",
          path: rawPath,
          message: `非 Markdown 文件过大（${rawPath}，${mb} MB > 2 MB），禁止直接提交进 Git，请通过附件机制管理。`
        });
        continue;
      }
    }

    // 3. Scan text files for leaked credentials & cross-zone private links
    if (TEXT_SCAN_EXTENSIONS.test(rawPath) && (markdown || info.size <= MAX_TEXT_SCAN_BYTES) && !isConfigPath(rawPath, configDir)) {
      const text = note;
      if (info.size > MAX_TEXT_SCAN_BYTES) continue;
      if (CONFIG_BUNDLE_PATTERN.test(text) || secrets.some((secret) => text.includes(secret))) {
        violations.push({
          kind: "leaked-secret",
          path: rawPath,
          message: `检测到疑似凭据或配置字符串泄露（${rawPath}），已硬拦截推送。请移除敏感内容后再同步。`
        });
        continue;
      }
      if (rawPath.toLowerCase().endsWith(".md") && containsPrivateMarkdownLink(text, rawPath)) {
        violations.push({
          kind: "private-link",
          path: rawPath,
          message: `公共笔记引用了“${PRIVATE_FOLDER}/”路径（${rawPath}），其他成员将无法访问。请通过 Obsidian 移动发布或改用 MCP publish_private_note。`
        });
      }
    }
  }

  return violations;
}

export function formatSyncGuardError(violations: readonly SyncGuardViolation[]): string {
  const preview = violations.slice(0, 5).map((v, index) => `${index + 1}. ${v.message}`).join("\n");
  const extra = violations.length > 5 ? `\n… 另有 ${violations.length - 5} 项拦截问题` : "";
  return `同步前安全护栏已拦截本次提交：\n${preview}${extra}`;
}
