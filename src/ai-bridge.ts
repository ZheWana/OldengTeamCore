import { parseReply, VISUAL_TYPES, WIDGET_LIMIT, type AiReply } from "./ai-reply";
import type { PromptEvent } from "./ai-events";
import { isReaderBook } from "./standalone-pdf";
import { Platform, TFile, type App, type CachedMetadata } from "obsidian";
import type { AuthorDisplayService } from "./author-display";
import { PRIVATE_FOLDER, UNCLAIMED_AUTHOR } from "./constants";
import { copyToArrayBuffer, sha256Hex } from "./crypto";
import { currentAuthorName, documentAuthors, isAuthorableFilePath, newNoteText, withDocumentAuthors, type FileAuthorService } from "./file-authors";
import type { PluginLogger } from "./logger";
import type { LocalChangeSnapshot, SyncSnapshot, TeamCoreSettings } from "./types";
import { assetPathForHash, isAssetPath, isConfigPath, isImageAttachmentPath, isManagedPath, isPrivatePath, normalizeVaultPath } from "./vault";
import { aiBridgeStatePath, ensureAiBridgeShim, ensureProjectMcpConfig } from "./ai-workspace";
import { NOTE_EDIT_INTENT, VISUAL_GUIDANCE } from "./agents-guide";
import { BridgeError, PromptQueue, conflict, nonnegative, noteSection, replaceSelection, type BookPrompt, type PromptSelection } from "./ai-events";
import type { LocalChangeItem } from "./types";
import type { GitRepository } from "./git";
import {
  buildClipperContext,
  CLIPPER_PREFERRED_PORT,
  handleClipperSave,
  MAX_CLIPPER_BODY_BYTES,
  type ClipperSavePayload
} from "./clipper-bridge";

const SUPPORTED_PROTOCOLS = new Set(["2024-11-05", "2025-03-26", "2025-06-18"]);
const SERVER_INFO = { name: "oldeng-team-core", version: "2.0.0" };
const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024;
const MAX_IMPORT_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MCP_SHRINK_GUARD_MIN_CHARS = 500;
export const MCP_SHRINK_GUARD_MIN_RATIO = 0.3;
export const MCP_MUTATION_BURST_LIMIT = 15;
export const MCP_MUTATION_BURST_WINDOW_MS = 60_000;

const mutationTimestampsByContext = new WeakMap<AiBridgeContext, number[]>();

function assertWithinMutationBurstBudget(ctx: AiBridgeContext): void {
  const now = Date.now();
  const prev = mutationTimestampsByContext.get(ctx) ?? [];
  const recent = prev.filter((ts) => now - ts < MCP_MUTATION_BURST_WINDOW_MS);
  if (recent.length >= MCP_MUTATION_BURST_LIMIT) {
    mutationTimestampsByContext.set(ctx, recent);
    throw new Error(
      `触发 AI 写入防暴走熔断：60 秒内写/删/改操作已达上限（${MCP_MUTATION_BURST_LIMIT} 次）。请暂停并向用户确认后再继续。`
    );
  }
  recent.push(now);
  mutationTimestampsByContext.set(ctx, recent);
}

function assertNoUnintendedTruncation(
  previous: string,
  file: TFile,
  nextContent: string,
  allowLargeShrink: boolean
): void {
  if (allowLargeShrink) return;
  if (previous.length < MCP_SHRINK_GUARD_MIN_CHARS) return;
  if (nextContent.length < previous.length * MCP_SHRINK_GUARD_MIN_RATIO) {
    const pct = Math.round((1 - nextContent.length / previous.length) * 100);
    throw new Error(
      `防截断护栏已拦截覆写（${file.path}）：原文档 ${previous.length} 字符，新内容仅 ${nextContent.length} 字符（骤减 ${pct}%）。请确认未省略原文；如确需大幅删减，请显式传入 allow_large_shrink: true。`
    );
  }
}

export interface AiBridgeContext {
  sequence?: number;
  saveSequence?(sequence: number): Promise<void>;
  app: App;
  getSettings: () => TeamCoreSettings;
  getSnapshot: () => SyncSnapshot;
  getAuthorService: () => FileAuthorService;
  getAuthorDisplay: () => AuthorDisplayService;
  getLocalChangeSnapshot: () => Promise<LocalChangeSnapshot>;
  triggerSync: (target: "public" | "private" | "both") => Promise<SyncSnapshot | "confirmation_required">;
  events?: PromptQueue;
  history?: () => Pick<GitRepository, "log" | "readRevision">;
  discard?: (item: LocalChangeItem) => Promise<string>;
  publishDraft?: (file:TFile,target:string,authors:string[]) => Promise<void>;
  reply?: (event: PromptEvent, reply: AiReply) => Promise<void>;
  preview?: (path: string, before: string, after: string, summary: string, event?: PromptEvent) => Promise<boolean>;
  checkEditor?: (path: string, body: string) => void;
  refreshAuthorDisplays: () => void;
  onAttachmentImported?: (path: string) => void;
  refreshInboxRoute?: () => Promise<void>;
  logger?: PluginLogger;
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface AiBridgeRuntimeInfo {
  running: boolean;
  port?: number;
  endpoint?: string;
  stateFile?: string;
}

interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const offset = { type: "integer", minimum: 0, default: 0 };
const pathArg = { type: "string", description: "Vault-relative Markdown path" };
const expected_sha256 = { type: "string", pattern: "^[a-fA-F0-9]{64}$", description: "SHA-256 of the full note. A mismatch returns conflict." };
const sections = {
  start_line: { type: "integer", minimum: 1, description: "1-based inclusive" },
  end_line: { type: "integer", minimum: 1, description: "1-based inclusive" },
  heading: { type: "string", description: "First exact ATX heading, including subsections. Alternative to line numbers. Hash always covers full note." }
};
export const MCP_SERVER_INSTRUCTIONS = [
  "与 Obsidian 实时协作流程：先调用 poll_obsidian_events 领取并签收积压请求；队列空时调用 watch_obsidian_events 在后台运行返回的命令，唤醒后再调用 poll_obsidian_events 处理新请求并继续挂起监听。遇插件短暂重载脚本会自动重连；收到 bridge_stopped 断连通知时无需换频道，待恢复后重新 poll + watch。",
  `意图边界：${NOTE_EDIT_INTENT}。`,
  "阅读器 book_prompt：依据 book.quote 和可选的本机框选截图 book.imagePath 解答，统一使用 reply_to_event 回复；path 是书卡、库内 PDF / EPUB 或本机临时标识，不要改写源文件。",
  "编辑安全：修改现有笔记时传入读取返回的整篇 expected_sha256，遇到 conflict 先重读；撤回单篇本地修改用 discard_local_change；严禁绕过插件直接执行 git 提交、回滚或清理命令。"
].join("\n");

const definitions: McpToolDefinition[] = [
  { name: "poll_obsidian_events", description: "Immediately collect queued Obsidian prompts and mark them read by default. Call this on startup and after each watch wakeup; consumed events remain replayable in the last 50.",
    inputSchema: { type: "object", properties: { unread_only: { type: "boolean", default: true }, mark_consumed: { type: "boolean", default: true } }, additionalProperties: false } },
  { name: "watch_obsidian_events", description: "Return a one-shot background shell command to wait for the next Obsidian prompt when the queue is empty. Run it outside MCP, then call poll_obsidian_events on wakeup. Auto-reconnects across brief plugin reloads.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "reply_to_event", description: `Answer questions, explain, summarize, discuss, or render generative UI inline without modifying the note. Always use this for book_prompt (book.quote and optional local crop book.imagePath). Prefer this over proposing edits unless the user explicitly asks to edit the note. ${VISUAL_GUIDANCE} Use --bg, --fg and --accent for theme colors.`,
    inputSchema: {
      type: "object",
      properties: {
        event_id: { type: "integer", minimum: 1 },
        message: { type: "string", minLength: 1 },
        visual_type: { type: "string", enum: VISUAL_TYPES, description: VISUAL_GUIDANCE },
        widget_html: { type: "string", minLength: 1, maxLength: WIDGET_LIMIT, description: "Offline HTML/SVG/Canvas, at most 200 KiB UTF-8. Inline scripts and styles only; use data: images. The sandbox blocks external resources including CDNs." },
        widget_title: { type: "string", maxLength: 160 }
      },
      required: ["event_id", "message", "visual_type"], additionalProperties: false
    } },
  { name: "propose_note_edit", description: "Preview a Diff replacement for the event selection or entire note in Obsidian; only explicit user acceptance saves it. Use only when the user explicitly requests editing, rewriting, or appending note content. Pass expected_sha256 from the full note read to avoid overwriting concurrent edits.",
    inputSchema: { type: "object", properties: { event_id: { type: "integer", minimum: 1 }, path: pathArg, replacement: { type: "string" }, summary: { type: "string" }, expected_sha256 }, required: ["replacement"], anyOf: [{ required: ["path"] }, { required: ["event_id"] }], additionalProperties: false } },
  { name: "discard_local_change", description: "Discard a single pending Markdown change in Obsidian, restoring the HEAD baseline or removing an uncommitted new file.",
    inputSchema: { type: "object", properties: { path: pathArg }, required: ["path"], additionalProperties: false } },
  { name: "get_note_history", description: "Read local Git commits for one public note.",
    inputSchema: { type: "object", properties: { path: pathArg, limit: { type: "integer", minimum: 1, maximum: 200 } }, required: ["path"], additionalProperties: false } },
  { name: "read_note_revision", description: "Read a public Markdown note at a full Git commit OID without checkout.",
    inputSchema: { type: "object", properties: { path: pathArg, oid: { type: "string", pattern: "^[0-9a-f]{40}$" } }, required: ["path", "oid"], additionalProperties: false } },
  {
    name: "get_vault_overview",
    description: "Get Team Core sync state, pending changes count, conflicts, current user, member name mappings, private sync status, and AI Bridge permissions.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "list_local_changes",
    description: "List pending local public and private workspace changes tracked by Team Core.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "get_note_info",
    description: "Inspect a note using Obsidian metadataCache: authors, frontmatter, tags, headings outline, outgoing links, and incoming backlinks.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Vault-relative path to the Markdown note." }
      },
      required: ["path"],
      additionalProperties: false
    }
  },
  {
    name: "read_note",
    description: "Read the full Markdown content and metadata (authors, tags, frontmatter, headings, links) of a public team note.",
    inputSchema: {
      type: "object",
      properties: {
        ...sections, path: { type: "string", description: "Public Markdown note path (outside private/assets/config folders)." }
      },
      required: ["path"],
      additionalProperties: false
    }
  },
  {
    name: "write_note",
    description: "Create, overwrite, or append to a public team Markdown note through Team Core's path guardrails, optionally setting authors.",
    inputSchema: {
      type: "object",
      properties: {
        expected_sha256, path: { type: "string", description: "Target public Markdown path (outside private/assets/config folders)." },
        content: { type: "string", description: "Markdown content to write or append." },
        mode: { type: "string", enum: ["overwrite", "append", "create_only"], description: "Write mode (default: 'overwrite')." },
        authors: { type: "array", items: { type: "string" }, description: "Optional explicit authors to assign." },
        allow_large_shrink: { type: "boolean", description: "Required when intentionally shrinking an existing note (>=500 chars) by more than 70%." }
      },
      required: ["path", "content"],
      additionalProperties: false
    }
  },
  {
    name: "search_notes",
    description: "Search notes by path, body, tag, author or unresolved links. Author matches public notes only. Body snippets: first 3 matching lines per note, trimmed to 160 characters each.",
    inputSchema: {
      type: "object",
      properties: {
        offset, query: { type: "string", description: "Optional case-insensitive substring match against path or basename." },
        content_query: { type: "string", description: "Optional case-insensitive full-text search against Markdown body; returns matching line snippets." },
        tag: { type: "string", description: "Optional tag filter (with or without leading '#')." },
        author: { type: "string", description: "Optional author display name or raw Git username filter (public notes)." },
        only_unresolved_links: { type: "boolean", description: "When true, return only notes containing unresolved/broken links." },
        scope: { type: "string", enum: ["public", "private", "all"], description: "Note scope (default: 'public'). Private requires permission." },
        limit: { type: "integer", minimum: 1, maximum: 200 }
      },
      additionalProperties: false
    }
  },
  {
    name: "list_folders",
    description: "List existing vault folders and note counts so AI can organize notes without creating duplicate folders.",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["public", "private", "all"], description: "Folder scope (default: 'public'). Private requires permission." },
        prefix: { type: "string", description: "Optional folder prefix filter." },
        max_depth: { type: "integer", minimum: 1, maximum: 10, description: "Optional max folder depth." }
      },
      additionalProperties: false
    }
  },
  {
    name: "move_note",
    description: "Safely move or rename a Markdown note via Obsidian fileManager.renameFile so all wikilinks stay intact.",
    inputSchema: {
      type: "object",
      properties: {
        allow_unpublish: { type: "boolean", description: "Required for public to private moves." },
        source_path: { type: "string", description: "Existing Markdown note path." },
        target_path: { type: "string", description: "Destination Markdown note path." }
      },
      required: ["source_path", "target_path"],
      additionalProperties: false
    }
  },
  {
    name: "trash_note",
    description: "Delete according to the vault setting: system trash, .trash, or permanent deletion. Returns destination and recoverable.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Markdown note path to move to trash." }
      },
      required: ["path"],
      additionalProperties: false
    }
  },
  {
    name: "list_unclaimed_notes",
    description: `List public Markdown notes currently attributed to '${UNCLAIMED_AUTHOR}' (untouched initial bulk-import notes).`,
    inputSchema: {
      type: "object",
      properties: {
        offset, folder: { type: "string", description: "Optional folder prefix filter." },
        limit: { type: "integer", minimum: 1, maximum: 500 }
      },
      additionalProperties: false
    }
  },
  {
    name: "set_note_authors",
    description: "Set the authors list in the YAML frontmatter of public notes.",
    inputSchema: {
      type: "object",
      properties: {
        paths: { type: "array", items: { type: "string" }, minItems: 1, description: "Public Markdown note paths." },
        authors: { type: "array", items: { type: "string" }, minItems: 1, description: "Author display names or usernames." }
      },
      required: ["paths", "authors"],
      additionalProperties: false
    }
  },
  {
    name: "clear_note_authors",
    description: "Clear authors in public note frontmatter or retire obsolete entries for deleted notes.",
    inputSchema: {
      type: "object",
      properties: {
        paths: { type: "array", items: { type: "string" }, minItems: 1 }
      },
      required: ["paths"],
      additionalProperties: false
    }
  },
  {
    name: "trigger_sync",
    description: "Trigger Team Core's guarded synchronization (public team vault, private notes, or both).",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", enum: ["public", "private", "both"], description: "Sync target (default: 'public')." }
      },
      additionalProperties: false
    }
  },
  {
    name: "list_private_notes",
    description: `List Markdown notes inside '${PRIVATE_FOLDER}/' sorted by recent modification time (requires private-notes permission).`,
    inputSchema: {
      type: "object",
      properties: {
        offset, folder: { type: "string", description: `Optional subfolder inside '${PRIVATE_FOLDER}/'.` },
        query: { type: "string", description: "Optional case-insensitive path/title filter." },
        limit: { type: "integer", minimum: 1, maximum: 200 }
      },
      additionalProperties: false
    }
  },
  {
    name: "read_private_note",
    description: `Read the full Markdown content and metadata of a private note inside '${PRIVATE_FOLDER}/' (requires private-notes permission).`,
    inputSchema: {
      type: "object",
      properties: {
        ...sections, path: { type: "string", description: `Path inside '${PRIVATE_FOLDER}/' (prefix optional).` }
      },
      required: ["path"],
      additionalProperties: false
    }
  },
  {
    name: "write_private_note",
    description: `Create, overwrite, or append to a Markdown note inside '${PRIVATE_FOLDER}/' (requires write and private-notes permissions).`,
    inputSchema: {
      type: "object",
      properties: {
        expected_sha256, path: { type: "string", description: `Target Markdown path inside '${PRIVATE_FOLDER}/' (prefix optional).` },
        content: { type: "string", description: "Markdown content to write or append." },
        mode: { type: "string", enum: ["overwrite", "append", "create_only"], description: "Write mode (default: 'overwrite')." },
        allow_large_shrink: { type: "boolean", description: "Required when intentionally shrinking an existing note (>=500 chars) by more than 70%." }
      },
      required: ["path", "content"],
      additionalProperties: false
    }
  },
  {
    name: "import_attachment",
    description: "Import a local image or binary attachment (via source_file_path or base64_data + filename) into Team Core's content-addressed assets/ storage and return the canonical ![[assets/tc-sha256-...]] embed link.",
    inputSchema: {
      type: "object",
      properties: {
        source_file_path: { type: "string", description: "Absolute local file path on desktop to import (e.g. a generated PNG/SVG/PDF)." },
        base64_data: { type: "string", description: "Base64-encoded file bytes (alternative to source_file_path)." },
        filename: { type: "string", description: "Original filename with extension (required when using base64_data, e.g. diagram.png)." },
        scope: { type: "string", enum: ["public", "private"], description: "Attachment scope (default: 'public'). Private requires private-notes permission." }
      },
      additionalProperties: false
    }
  },
  {
    name: "publish_private_note",
    description: `Move a private Markdown draft from '${PRIVATE_FOLDER}/' into the public team knowledge base and optionally set authors (requires write and private-notes permissions).`,
    inputSchema: {
      type: "object",
      properties: {
        source_path: { type: "string", description: `Source note inside '${PRIVATE_FOLDER}/'.` },
        target_path: { type: "string", description: "Destination public Markdown path (outside private/assets/config folders)." },
        authors: { type: "array", items: { type: "string" }, description: "Optional explicit authors to assign after publishing." }
      },
      required: ["source_path", "target_path"],
      additionalProperties: false
    }
  }
];

export const AI_BRIDGE_TOOLS = definitions.map(tool => {
  const readOnlyHint = /^(read_|list_|get_|search_|watch_)/.test(tool.name);
  return { ...tool, annotations: {
    readOnlyHint, destructiveHint: !readOnlyHint && !["poll_obsidian_events", "reply_to_event", "import_attachment"].includes(tool.name),
    idempotentHint: readOnlyHint || ["set_note_authors", "clear_note_authors", "import_attachment"].includes(tool.name)
  } };
});

function assertNoTraversal(rawPath: string): void {
  const segments = rawPath.replace(/\\/g, "/").split("/");
  if (segments.some((segment) => segment === "..")) {
    throw new Error(`路径不允许包含上级目录跳转（..）：${rawPath}`);
  }
}

export function resolvePrivateMarkdownPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) throw new Error("私人笔记路径不能为空");
  assertNoTraversal(trimmed);
  let normalized = normalizeVaultPath(trimmed);
  if (!isPrivatePath(normalized)) {
    normalized = normalizeVaultPath(`${PRIVATE_FOLDER}/${normalized}`);
  }
  if (!isPrivatePath(normalized) || normalized === PRIVATE_FOLDER) {
    throw new Error(`路径必须位于“${PRIVATE_FOLDER}/”目录内：${rawPath}`);
  }
  if (!normalized.toLowerCase().endsWith(".md")) {
    normalized = `${normalized}.md`;
  }
  return normalized;
}

export function resolvePublicMarkdownPath(rawPath: string, configDir: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) throw new Error("公共笔记路径不能为空");
  assertNoTraversal(trimmed);
  let normalized = normalizeVaultPath(trimmed);
  if (!normalized.toLowerCase().endsWith(".md")) {
    normalized = `${normalized}.md`;
  }
  if (isPrivatePath(normalized) || isAssetPath(normalized) || isConfigPath(normalized, configDir) || !isManagedPath(normalized, configDir)) {
    throw new Error(`目标路径不是受控公共笔记路径：${rawPath}`);
  }
  return normalized;
}

function extractTags(cache: CachedMetadata | null | undefined): string[] {
  if (!cache) return [];
  const tags = new Set<string>();
  for (const item of cache.tags ?? []) {
    if (item.tag) tags.add(item.tag.startsWith("#") ? item.tag : `#${item.tag}`);
  }
  const frontmatterTags = cache.frontmatter?.tags as unknown;
  if (typeof frontmatterTags === "string") {
    for (const part of frontmatterTags.split(/[\s,]+/)) {
      const clean = part.trim();
      if (clean) tags.add(clean.startsWith("#") ? clean : `#${clean}`);
    }
  } else if (Array.isArray(frontmatterTags)) {
    for (const item of frontmatterTags) {
      if (typeof item === "string" && item.trim()) {
        const clean = item.trim();
        tags.add(clean.startsWith("#") ? clean : `#${clean}`);
      }
    }
  }
  return [...tags].sort();
}

function requireWritePermission(settings: TeamCoreSettings): void {
  if (!settings.aiBridgeAllowWrite) {
    throw new BridgeError("permission_denied", "当前已限制为只读模式。请在 Obsidian 的 Oldeng Team Core 设置中开启「允许 AI 执行写操作与同步」。");
  }
}

function requirePrivatePermission(settings: TeamCoreSettings): void {
  if (!settings.aiBridgeAllowPrivateNotes) {
    throw new BridgeError("permission_denied", `当前未授权 AI 访问“${PRIVATE_FOLDER}/”。请在 Obsidian 的 Oldeng Team Core 设置中开启「允许 AI 管理私人笔记」。`);
  }
}

async function validatePublicNoteImageLinks(app: App, markdown: string): Promise<void> {
  // Ignore fenced code blocks so code examples never trigger false positives.
  const withoutCodeFences = markdown.replace(/```[\s\S]*?```/g, "").replace(/~~~[\s\S]*?~~~/g, "");
  const targets: string[] = [];

  for (const match of withoutCodeFences.matchAll(/!\[\[([^\]]+)\]\]/g)) {
    const raw = (match[1] ?? "").split("|")[0].split("#")[0].trim();
    if (raw) targets.push(raw);
  }
  for (const match of withoutCodeFences.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)) {
    let raw = (match[1] ?? "").trim();
    if (raw.startsWith("<") && raw.includes(">")) {
      raw = raw.slice(1, raw.indexOf(">")).trim();
    } else {
      raw = raw.replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, "").trim();
    }
    if (raw) targets.push(raw);
  }

  for (const target of targets) {
    if (/^(https?:|data:)/i.test(target)) continue;
    const isAbsoluteOrFileUri = /^file:/i.test(target) || /^[A-Za-z]:[/\\]/.test(target) || target.startsWith("/");
    if (isAbsoluteOrFileUri) {
      throw new Error(
        `禁止在公共笔记中引用本机绝对路径图片（${target}）。请先调用 MCP 工具 import_attachment 导入图片，再把返回的 ![[assets/tc-sha256-...]] 链接写入文章。`
      );
    }
    if (!isImageAttachmentPath(target)) continue;
    const normalized = normalizeVaultPath(target.replace(/^\.\//, ""));
    if (!normalized.startsWith("assets/tc-sha256-")) {
      throw new Error(
        `公共笔记中的本地图片必须走内容寻址附件通道（不允许直接引用 ${target}）。请先调用 MCP 工具 import_attachment 导入该图片，再使用返回的 ![[assets/tc-sha256-...]] 链接。`
      );
    }
    if (!(await app.vault.adapter.exists(normalized))) {
      throw new Error(
        `引用的附件不存在于本地 ${normalized}。请先调用 MCP 工具 import_attachment 导入该图片后再写入笔记。`
      );
    }
  }
}

function decodeBase64ToBytes(raw: string): Uint8Array {
  const cleaned = raw.replace(/^data:[^;]+;base64,/i, "").replace(/\s+/g, "");
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function readDesktopLocalFile(absolutePath: string): Promise<Uint8Array> {
  const runtime = window as Window & { require?: (name: string) => unknown };
  if (!Platform.isDesktop || typeof runtime.require !== "function") {
    throw new Error("当前环境不支持读取本机绝对路径文件，请改传 base64_data + filename。");
  }
  const fsModule = runtime.require("fs") as {
    promises?: {
      stat(p: string): Promise<{ isFile(): boolean; size: number }>;
      readFile(p: string): Promise<Uint8Array>;
    };
  };
  if (!fsModule?.promises) throw new Error("无法访问本机文件系统模块");
  const info = await fsModule.promises.stat(absolutePath);
  if (!info.isFile()) throw new Error(`源路径不是文件：${absolutePath}`);
  if (info.size > MAX_IMPORT_ATTACHMENT_BYTES) {
    throw new Error(`附件过大（${(info.size / (1024 * 1024)).toFixed(1)} MB > 20 MB）`);
  }
  const data = await fsModule.promises.readFile(absolutePath);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function extractExtension(filename: string): string {
  const base = filename.replace(/\\/g, "/").split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, "") : "";
  if (!ext || ext.length > 12) throw new Error(`无法识别有效的附件扩展名：${filename}`);
  return ext;
}

async function ensureParentFolder(app: App, filePath: string): Promise<void> {
  const slash = filePath.lastIndexOf("/");
  if (slash <= 0) return;
  const folder = filePath.slice(0, slash);
  const parts = folder.split("/");
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (!(await app.vault.adapter.exists(current))) {
      await app.vault.createFolder(current).catch(async () => {
        if (!(await app.vault.adapter.exists(current))) await app.vault.adapter.mkdir(current);
      });
    }
  }
}

function isVaultFile(value: unknown): value is TFile {
  if (!value || typeof value !== "object") return false;
  if (typeof TFile === "function" && value instanceof TFile) return true;
  const candidate = value as { path?: unknown; stat?: unknown; basename?: unknown };
  return typeof candidate.path === "string" && typeof candidate.basename === "string" && typeof candidate.stat === "object" && candidate.stat !== null;
}

function listBacklinks(app: App, targetPath: string): string[] {
  const resolved = app.metadataCache.resolvedLinks ?? {};
  const backlinks: string[] = [];
  for (const [sourcePath, targets] of Object.entries(resolved)) {
    if (targets && Object.prototype.hasOwnProperty.call(targets, targetPath)) {
      backlinks.push(sourcePath);
    }
  }
  return backlinks.sort();
}

function page(total: number, start: number, limit: number) {
  const more = start + limit < total;
  return { total_matched: total, truncated: more, next_offset: more ? start + limit : null };
}

const digest = (text: string) => sha256Hex(new TextEncoder().encode(text));

async function checkHash(body: string, expected: unknown): Promise<void> {
  if (expected !== undefined && (typeof expected !== "string" || expected.toLowerCase() !== await digest(body))) conflict();
}

function checkedPath(ctx: AiBridgeContext, raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) throw new BridgeError("invalid_arguments", "缺少必需参数：path");
  assertNoTraversal(raw);
  if (!isPrivatePath(normalizeVaultPath(raw.trim()))) return resolvePublicMarkdownPath(raw, ctx.app.vault.configDir);
  requirePrivatePermission(ctx.getSettings());
  return resolvePrivateMarkdownPath(raw);
}

function checkedReaderPath(ctx: AiBridgeContext, path: string): string {
  // A temporary reader exposes only a per-view identifier, never a disk path.
  if (/^external-(pdf|epub):[a-f0-9-]{36}\.\1$/.test(path)) return path;
  if (!/\.(pdf|epub)$/i.test(path)) return checkedPath(ctx, path);
  if (!isReaderBook(path, ctx.app.vault.configDir)) throw new BridgeError("invalid_path", "无效的电子书路径");
  if (isPrivatePath(path)) requirePrivatePermission(ctx.getSettings());
  return path;
}

function checkWrite(ctx: AiBridgeContext, path: string) {
  const settings = ctx.getSettings();
  if (!settings.aiBridgeEnabled) throw new BridgeError("permission_denied", "AI 服务已关闭");
  requireWritePermission(settings);
  if (isPrivatePath(path)) requirePrivatePermission(settings);
}

async function saveExisting(ctx: AiBridgeContext, file: TFile, path: string, before: string, after: string) {
  await ctx.app.vault.process(file, current => {
    checkWrite(ctx, path);
    if (file.path !== path || current !== before || ctx.app.vault.getAbstractFileByPath(path) !== file) conflict();
    ctx.checkEditor?.(path, before);
    return after;
  });
}

async function writeMarkdown(ctx: AiBridgeContext, targetPath: string, content: string, args: Record<string, unknown>, explicitAuthors?: string[]) {
  const attributed = (text:string, previous?:string) => {
    if (!isAuthorableFilePath(targetPath)) return text;
    if (previous === undefined && !explicitAuthors?.length) return newNoteText(targetPath,text,currentAuthorName(ctx.getSettings()));
    const names = explicitAuthors?.length ? explicitAuthors : previous ? documentAuthors(previous) : undefined;
    return names ? withDocumentAuthors(text,names) : text;
  };
  const file = ctx.app.vault.getAbstractFileByPath(targetPath);
  if (!isVaultFile(file)) {
    if (args.expected_sha256 !== undefined) conflict();
    await ensureParentFolder(ctx.app, targetPath);
    checkWrite(ctx, targetPath);
    await ctx.app.vault.create(targetPath, attributed(content));
    return "created";
  }
  const before = await ctx.app.vault.read(file);
  await checkHash(before, args.expected_sha256);
  if (args.mode === "create_only") throw new BridgeError("conflict", `笔记已存在（mode=create_only）：${targetPath}`);
  const append = args.mode === "append";
  if (!append && !isPrivatePath(targetPath)) assertNoUnintendedTruncation(before, file, content, args.allow_large_shrink === true);
  await saveExisting(ctx, file, targetPath, before, attributed(append ? before + content : content,before));
  return append ? "appended" : "updated";
}

async function propose(ctx: AiBridgeContext, args: Record<string, unknown>) {
  requireWritePermission(ctx.getSettings());
  const event = args.event_id === undefined ? undefined : ctx.events?.get(nonnegative(args.event_id));
  if (args.event_id !== undefined && !event) throw new BridgeError("not_found", "事件已过期或不可访问");
  if (event?.type === "book_prompt") throw new BridgeError("invalid_arguments", "请使用 reply_to_event 回复阅读器提问，不要修改书卡");
  const path = checkedPath(ctx, args.path ?? event?.path);
  if (event && event.path !== path) conflict("事件与笔记路径不符");
  if (typeof args.replacement !== "string") throw new BridgeError("invalid_arguments", "缺少 replacement");
  if (!ctx.preview) throw new BridgeError("unavailable", "无法打开预览");
  const file = ctx.app.vault.getAbstractFileByPath(path);
  if (!isVaultFile(file)) throw new BridgeError("not_found", "未找到笔记");
  const before = await ctx.app.vault.read(file);
  await checkHash(before, args.expected_sha256);
  const after = event?.selection ? replaceSelection(before, event.selection, args.replacement) : args.replacement;
  if (!isPrivatePath(path)) {
    assertWithinMutationBurstBudget(ctx);
    await validatePublicNoteImageLinks(ctx.app, after);
  }
  checkWrite(ctx, path);
  ctx.checkEditor?.(path, before);
  if (!await ctx.preview(path, before, after, typeof args.summary === "string" ? args.summary : "", event)) return { path, accepted: false, pending_sync: false };
  if (event && ctx.events?.get(event.id) !== event) conflict("事件已失效");
  await saveExisting(ctx, file, path, before, after);
  return { path, accepted: true, pending_sync: true };
}

export async function callAiBridgeTool(ctx: AiBridgeContext, name: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const settings = ctx.getSettings();
  const display = ctx.getAuthorDisplay();

  switch (name) {
    case "poll_obsidian_events": {
      const events = ctx.events?.poll(args.unread_only !== false, args.mark_consumed !== false) ?? [];
      return { events, count: events.length };
    }
    case "watch_obsidian_events": {
      const adapter = ctx.app.vault.adapter as { getBasePath?: () => string };
      const base = adapter.getBasePath?.() ?? ".";
      const script = `${base}/${aiBridgeStatePath(ctx.app.vault.configDir).replace(/ai-bridge\.json$/, "watch-events.mjs")}`;
      if (/["`$\r\n]/.test(script)) throw new BridgeError("invalid_path", "请在知识库目录手动启动 watch-events.mjs");
      return { command: `node "${script}" --timeout 0` };
    }
    case "reply_to_event": {
      const reply = parseReply(args);
      const event = ctx.events?.get(nonnegative(args.event_id));
      if (!event) throw new BridgeError("not_found", "事件已取消、过期或不可访问");
      if (event.type === "book_prompt") checkedReaderPath(ctx, event.path);
      else checkedPath(ctx, event.path);
      if (!ctx.reply) throw new BridgeError("unavailable", "行内回复不可用");
      await ctx.reply(event, reply);
      return { event_id: event.id, displayed: true };
    }
    case "propose_note_edit": return propose(ctx, args);
    case "discard_local_change": {
      requireWritePermission(settings);
      const path = checkedPath(ctx, args.path);
      if (!ctx.discard) throw new BridgeError("unavailable", "无法撤回");
      if (!isPrivatePath(path) && ctx.getSnapshot().state === "conflict") conflict("请先处理冲突");
      const changes = await ctx.getLocalChangeSnapshot();
      const item = (isPrivatePath(path) ? changes.privateChanges : changes.publicChanges).find(c => c.path === path);
      if (!item) throw new BridgeError("not_found", "没有此笔记的待撤回变更");
      checkWrite(ctx, path);
      assertWithinMutationBurstBudget(ctx);
      return { path, action: await ctx.discard(item) };
    }
    case "get_note_history":
    case "read_note_revision": {
      const path = resolvePublicMarkdownPath(typeof args.path === "string" ? args.path : "", ctx.app.vault.configDir);
      if (!ctx.history) throw new BridgeError("unavailable", "历史不可用");
      if (name === "get_note_history") return { path, commits: await ctx.history().log(path, Math.min(200, Math.max(1, nonnegative(args.limit, 20)))) };
      if (typeof args.oid !== "string" || !/^[a-f0-9]{40}$/.test(args.oid)) throw new BridgeError("invalid_arguments", "请提供完整提交 OID");
      const content = await ctx.history().readRevision(args.oid, path);
      if (content === undefined) throw new BridgeError("not_found", "未找到该历史版本");
      return { path, oid: args.oid, content, sha256: await digest(content) };
    }
    case "get_vault_overview": {
      const snapshot = ctx.getSnapshot();
      const visible = settings.aiBridgeAllowPrivateNotes ? snapshot : snapshot.areas?.public ?? snapshot;
      const changes = await ctx.getLocalChangeSnapshot().catch(() => ({
        publicChanges: [],
        privateChanges: [],
        privateSyncEnabled: settings.privateSyncEnabled
      }));
      const allMarkdown = ctx.app.vault.getMarkdownFiles();
      const privateCount = allMarkdown.filter((file) => isPrivatePath(file.path)).length;
      return {
        sync_state: visible.state,
        last_sync_at: snapshot.lastSyncAt ?? null,
        last_error: visible.lastError ?? null,
        pending_files: snapshot.pendingFiles,
        local_change_areas: (snapshot.localChangeAreas ?? []).filter(area => area === "public" || settings.aiBridgeAllowPrivateNotes),
        current_user: settings.gitUsername || null,
        current_user_display: settings.gitUsername ? display.display(settings.gitUsername) : null,
        public_notes_count: allMarkdown.length - privateCount,
        private_notes_count: settings.aiBridgeAllowPrivateNotes ? privateCount : null,
        pending_public_changes: changes.publicChanges.length,
        pending_private_changes: settings.aiBridgeAllowPrivateNotes ? changes.privateChanges.length : null,
        private_sync_enabled: settings.privateSyncEnabled,
        author_display_mappings: settings.authorDisplayMappings,
        permissions: {
          allow_write: settings.aiBridgeAllowWrite,
          allow_private_notes: settings.aiBridgeAllowPrivateNotes
        }
      };
    }

    case "list_local_changes": {
      const changes = await ctx.getLocalChangeSnapshot();
      return {
        public_changes: changes.publicChanges,
        private_sync_enabled: changes.privateSyncEnabled,
        private_changes: settings.aiBridgeAllowPrivateNotes ? changes.privateChanges : []
      };
    }

    case "get_note_info": {
      const rawPath = typeof args.path === "string" ? args.path.trim() : "";
      if (!rawPath) throw new Error("缺少必需参数：path");
      assertNoTraversal(rawPath);
      const normalized = checkedPath(ctx, rawPath);
      const file = ctx.app.vault.getAbstractFileByPath(normalized);
      if (!isVaultFile(file)) throw new Error(`未找到笔记：${normalized}`);
      const cache = ctx.app.metadataCache.getFileCache(file);
      const authors = isPrivatePath(normalized)
        ? []
        : await ctx.getAuthorService().getAuthors(normalized).catch(() => []);
      const resolvedTargets = Object.keys(ctx.app.metadataCache.resolvedLinks?.[normalized] ?? {}).sort();
      const unresolvedTargets = Object.keys(ctx.app.metadataCache.unresolvedLinks?.[normalized] ?? {}).sort();
      const backlinks = listBacklinks(ctx.app, normalized).filter((source) =>
        settings.aiBridgeAllowPrivateNotes || !isPrivatePath(source)
      );
      return {
        path: file.path,
        basename: file.basename,
        sha256: await digest(await ctx.app.vault.read(file)),
        is_private: isPrivatePath(file.path),
        size: file.stat.size,
        mtime: file.stat.mtime,
        authors,
        tags: extractTags(cache),
        frontmatter: cache?.frontmatter ?? null,
        headings: (cache?.headings ?? []).map((h) => ({ level: h.level, heading: h.heading })),
        outgoing_links: resolvedTargets,
        unresolved_links: unresolvedTargets,
        backlinks
      };
    }

    case "read_note": {
      const rawPath = typeof args.path === "string" ? args.path.trim() : "";
      if (!rawPath) throw new Error("缺少必需参数：path");
      assertNoTraversal(rawPath);
      const normalized = normalizeVaultPath(rawPath);
      if (isPrivatePath(normalized)) {
        throw new Error(`该路径属于“${PRIVATE_FOLDER}/”，请使用 read_private_note 读取私人笔记。`);
      }
      const targetPath = resolvePublicMarkdownPath(normalized, ctx.app.vault.configDir);
      const file = ctx.app.vault.getAbstractFileByPath(targetPath);
      if (!isVaultFile(file)) throw new Error(`未找到公共笔记：${targetPath}`);
      const content = await ctx.app.vault.read(file);
      const cache = ctx.app.metadataCache.getFileCache(file);
      const authors = await ctx.getAuthorService().getAuthors(targetPath).catch(() => []);
      return {
        path: file.path,
        basename: file.basename,
        size: file.stat.size,
        mtime: file.stat.mtime,
        authors,
        tags: extractTags(cache),
        frontmatter: cache?.frontmatter ?? null,
        headings: (cache?.headings ?? []).map((h) => ({ level: h.level, heading: h.heading })),
        sha256: await digest(content), ...noteSection(content, args)
      };
    }

    case "write_note": {
      requireWritePermission(settings);
      assertWithinMutationBurstBudget(ctx);
      const rawPath = typeof args.path === "string" ? args.path : "";
      const content = typeof args.content === "string" ? args.content : undefined;
      if (content === undefined) throw new Error("缺少必需参数：content");
      const targetPath = resolvePublicMarkdownPath(rawPath, ctx.app.vault.configDir);
      await validatePublicNoteImageLinks(ctx.app, content);
      const explicitAuthors = isAuthorableFilePath(targetPath) && Array.isArray(args.authors)
        ? args.authors.filter((a): a is string => typeof a === "string" && a.trim().length > 0)
        : [];
      const action = await writeMarkdown(ctx, targetPath, content, args, explicitAuthors);
      if (explicitAuthors.length) {
        await ctx.getAuthorService().setAuthors([targetPath], explicitAuthors);
        ctx.refreshAuthorDisplays();
      }
      return {
        path: targetPath,
        action,
        pending_sync: true,
        ...(explicitAuthors.length ? { authors: explicitAuthors.map((a) => display.display(a)) } : {})
      };
    }

    case "search_notes": {
      const scope = args.scope === "private" || args.scope === "all" ? args.scope : "public";
      if (scope !== "public") requirePrivatePermission(settings);
      const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
      const contentQuery = typeof args.content_query === "string" ? args.content_query.trim().toLowerCase() : "";
      const tagFilter = typeof args.tag === "string" && args.tag.trim()
        ? (args.tag.trim().startsWith("#") ? args.tag.trim().toLowerCase() : `#${args.tag.trim().toLowerCase()}`)
        : "";
      const authorFilter = typeof args.author === "string" ? args.author.trim().toLowerCase() : "";
      const onlyUnresolved = args.only_unresolved_links === true;
      const limit = typeof args.limit === "number" && Number.isFinite(args.limit)
        ? Math.max(1, Math.min(200, Math.floor(args.limit)))
        : 50;

      const candidates = ctx.app.vault.getMarkdownFiles().filter((file) => {
        const priv = isPrivatePath(file.path);
        if (scope === "public") return !priv;
        if (scope === "private") return priv;
        return true;
      });

      const authorIndex = authorFilter
        ? await ctx.getAuthorService().getAuthorsByPaths(candidates.filter((f) => !isPrivatePath(f.path)).map((f) => f.path)).catch(() => new Map<string, string[]>())
        : undefined;

      const start = nonnegative(args.offset);
      let total = 0;
      const results: Array<{
        path: string;
        basename: string;
        is_private: boolean;
        mtime: number;
        tags: string[];
        unresolved_links?: string[];
        authors?: string[];
        matches?: Array<{ line: number; snippet: string }>;
      }> = [];

      for (const file of candidates.sort((a, b) => a.path.localeCompare(b.path))) {
        if (query && !file.path.toLowerCase().includes(query) && !file.basename.toLowerCase().includes(query)) continue;
        const cache = ctx.app.metadataCache.getFileCache(file);
        const tags = extractTags(cache);
        if (tagFilter && !tags.some((t) => t.toLowerCase() === tagFilter)) continue;
        const unresolved = Object.keys(ctx.app.metadataCache.unresolvedLinks?.[file.path] ?? {});
        if (onlyUnresolved && unresolved.length === 0) continue;
        let displayAuthors: string[] | undefined;
        if (authorFilter) {
          if (isPrivatePath(file.path)) continue;
          const resolved = authorIndex?.get(file.path) ?? [];
          displayAuthors = resolved;
          const matched = resolved.some((a) => a.toLowerCase().includes(authorFilter));
          if (!matched) continue;
        }
        let matches: Array<{ line: number; snippet: string }> | undefined;
        if (contentQuery) {
          const text = typeof ctx.app.vault.cachedRead === "function"
            ? await ctx.app.vault.cachedRead(file)
            : await ctx.app.vault.read(file);
          const lines = text.split(/\r?\n/);
          const found: Array<{ line: number; snippet: string }> = [];
          for (let i = 0; i < lines.length; i++) {
            if (lines[i].toLowerCase().includes(contentQuery)) {
              found.push({ line: i + 1, snippet: lines[i].trim().slice(0, 160) });
              if (found.length >= 3) break;
            }
          }
          if (!found.length) continue;
          matches = found;
        }
        if (total++ < start || results.length >= limit) continue;
        results.push({
          path: file.path,
          basename: file.basename,
          is_private: isPrivatePath(file.path),
          mtime: file.stat.mtime,
          tags,
          ...(unresolved.length ? { unresolved_links: unresolved } : {}),
          ...(displayAuthors ? { authors: displayAuthors } : {}),
          ...(matches ? { matches } : {})
        });
      }

      return { ...page(total, start, limit), total_returned: results.length, notes: results };
    }

    case "list_folders": {
      const scope = args.scope === "private" || args.scope === "all" ? args.scope : "public";
      if (scope !== "public") requirePrivatePermission(settings);
      const rawPrefix = typeof args.prefix === "string" ? args.prefix.trim() : "";
      if (rawPrefix) assertNoTraversal(rawPrefix);
      const prefix = rawPrefix ? normalizeVaultPath(rawPrefix) : "";
      const maxDepth = typeof args.max_depth === "number" && Number.isFinite(args.max_depth)
        ? Math.max(1, Math.min(10, Math.floor(args.max_depth)))
        : undefined;

      const counts = new Map<string, number>();
      for (const file of ctx.app.vault.getMarkdownFiles()) {
        const priv = isPrivatePath(file.path);
        if (scope === "public" && priv) continue;
        if (scope === "private" && !priv) continue;
        const slash = file.path.lastIndexOf("/");
        if (slash <= 0) continue;
        const parts = file.path.slice(0, slash).split("/");
        let current = "";
        for (let depth = 1; depth <= parts.length; depth++) {
          current = current ? `${current}/${parts[depth - 1]}` : parts[depth - 1];
          if (maxDepth && depth > maxDepth) break;
          if (prefix && current !== prefix && !current.startsWith(`${prefix}/`)) continue;
          counts.set(current, (counts.get(current) ?? 0) + (depth === parts.length ? 1 : 0));
        }
      }
      const folders = [...counts.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([path, direct_notes]) => ({ path, direct_notes }));
      return { total_folders: folders.length, folders };
    }

    case "move_note": {
      requireWritePermission(settings);
      assertWithinMutationBurstBudget(ctx);
      const rawSource = typeof args.source_path === "string" ? args.source_path.trim() : "";
      const rawTarget = typeof args.target_path === "string" ? args.target_path.trim() : "";
      if (!rawSource || !rawTarget) throw new Error("source_path 和 target_path 均为必填参数");
      assertNoTraversal(rawSource);
      assertNoTraversal(rawTarget);
      const sourceNorm = normalizeVaultPath(rawSource);
      const targetNorm = normalizeVaultPath(rawTarget);
      const sourceIsPrivate = isPrivatePath(sourceNorm);
      const targetIsPrivate = isPrivatePath(targetNorm);
      if (sourceIsPrivate || targetIsPrivate) requirePrivatePermission(settings);
      if (!sourceIsPrivate && targetIsPrivate && args.allow_unpublish !== true) throw new BridgeError("confirmation_required", "公共笔记移入私人目录需显式传入 allow_unpublish: true");
      if (sourceIsPrivate && !targetIsPrivate) {
        throw new Error("将私人草稿发布到公共知识库请使用 publish_private_note 工具。");
      }
      const sourcePath = sourceIsPrivate
        ? resolvePrivateMarkdownPath(sourceNorm)
        : resolvePublicMarkdownPath(sourceNorm, ctx.app.vault.configDir);
      const targetPath = targetIsPrivate
        ? resolvePrivateMarkdownPath(targetNorm)
        : resolvePublicMarkdownPath(targetNorm, ctx.app.vault.configDir);
      if (sourcePath === targetPath) throw new Error("源路径与目标路径相同");
      const sourceFile = ctx.app.vault.getAbstractFileByPath(sourcePath);
      if (!isVaultFile(sourceFile)) throw new Error(`未找到待移动的笔记：${sourcePath}`);
      if (ctx.app.vault.getAbstractFileByPath(targetPath)) {
        throw new Error(`目标路径已存在文件：${targetPath}`);
      }
      await ensureParentFolder(ctx.app, targetPath);
      const affected_backlinks = listBacklinks(ctx.app, sourcePath).length;
      await ctx.app.fileManager.renameFile(sourceFile, targetPath);
      return { moved_from: sourcePath, moved_to: targetPath, affected_backlinks };
    }

    case "trash_note": {
      requireWritePermission(settings);
      assertWithinMutationBurstBudget(ctx);
      const rawPath = typeof args.path === "string" ? args.path.trim() : "";
      if (!rawPath) throw new Error("缺少必需参数：path");
      assertNoTraversal(rawPath);
      const normalized = normalizeVaultPath(rawPath);
      const isPriv = isPrivatePath(normalized);
      if (isPriv) requirePrivatePermission(settings);
      const targetPath = isPriv
        ? resolvePrivateMarkdownPath(normalized)
        : resolvePublicMarkdownPath(normalized, ctx.app.vault.configDir);
      const file = ctx.app.vault.getAbstractFileByPath(targetPath);
      if (!isVaultFile(file)) throw new Error(`未找到笔记：${targetPath}`);
      const vault = ctx.app.vault as typeof ctx.app.vault & { getConfig?: (key: string) => unknown };
      const mode = vault.getConfig?.("trashOption");
      let destination: "system" | ".trash" | "permanent";
      if (mode === "system" || mode === "local") {
        if (mode === "system" && await vault.adapter.trashSystem(targetPath)) destination = "system";
        else { await vault.adapter.trashLocal(targetPath); destination = ".trash"; }
      } else if (mode === "none") {
        await ctx.app.fileManager.trashFile(file);
        destination = "permanent";
      } else throw new BridgeError("unavailable", "无法确定回收站设置，未删除笔记");
      return { trashed_path: targetPath, destination, recoverable: destination === "system" || destination === ".trash" };
    }

    case "list_unclaimed_notes": {
      const folder = typeof args.folder === "string" ? normalizeVaultPath(args.folder) : "";
      const limit = typeof args.limit === "number" && Number.isFinite(args.limit)
        ? Math.max(1, Math.min(500, Math.floor(args.limit)))
        : 100;
      const publicFiles = ctx.app.vault.getMarkdownFiles().filter((file) => {
        if (isPrivatePath(file.path)) return false;
        if (folder && file.path !== folder && !file.path.startsWith(`${folder}/`)) return false;
        return true;
      });
      const index = await ctx.getAuthorService().getAuthorsByPaths(publicFiles.map((file) => file.path));
      const unclaimed = publicFiles
        .filter((file) => {
          const authors = index.get(file.path) ?? [];
          return authors.length === 1 && authors[0] === UNCLAIMED_AUTHOR;
        })
        .sort((a, b) => a.path.localeCompare(b.path));
      const start = nonnegative(args.offset);
      return {
        ...page(unclaimed.length, start, limit), total_unclaimed: unclaimed.length,
        notes: unclaimed.slice(start, start + limit).map((file) => ({
          path: file.path,
          basename: file.basename,
          mtime: file.stat.mtime
        }))
      };
    }

    case "set_note_authors": {
      requireWritePermission(settings);
      assertWithinMutationBurstBudget(ctx);
      const rawPaths = Array.isArray(args.paths) ? args.paths.filter((p): p is string => typeof p === "string") : [];
      const rawAuthors = Array.isArray(args.authors) ? args.authors.filter((a): a is string => typeof a === "string" && a.trim().length > 0) : [];
      if (!rawPaths.length || !rawAuthors.length) throw new Error("paths 和 authors 均为必填非空数组");
      const normalizedPaths = rawPaths.map((p) => resolvePublicMarkdownPath(p, ctx.app.vault.configDir));
      await ctx.getAuthorService().setAuthors(normalizedPaths, rawAuthors);
      ctx.refreshAuthorDisplays();
      return {
        updated_paths: normalizedPaths,
        authors: rawAuthors.map((a) => display.display(a))
      };
    }

    case "clear_note_authors": {
      requireWritePermission(settings);
      assertWithinMutationBurstBudget(ctx);
      const rawPaths = Array.isArray(args.paths) ? args.paths.filter((p): p is string => typeof p === "string") : [];
      if (!rawPaths.length) throw new Error("paths 必须为非空数组");
      const normalizedPaths = rawPaths.map((p) => resolvePublicMarkdownPath(p, ctx.app.vault.configDir));
      await ctx.getAuthorService().clearAuthors(normalizedPaths);
      ctx.refreshAuthorDisplays();
      return { cleared_paths: normalizedPaths };
    }

    case "trigger_sync": {
      requireWritePermission(settings);
      const target = args.target === undefined ? "public" : args.target;
      if (target !== "public" && target !== "private" && target !== "both") throw new BridgeError("invalid_arguments", "同步目标无效");
      if (target === "private" || target === "both") {
        requirePrivatePermission(settings);
        if (!settings.privateSyncEnabled) {
          throw new Error("未启用私人笔记多端同步，无法执行私人同步。");
        }
      }
      const checkSync = (snapshot: SyncSnapshot, area: "public" | "private", completed = false) => {
        if (snapshot.state === "syncing") throw new BridgeError("busy", "已有同步进行中，请检查 Obsidian");
        const state = snapshot.areas?.[area]?.state ?? snapshot.state;
        if (completed && (state === "error" || state === "offline")) throw new BridgeError("sync_failed", "同步未成功，请检查 Obsidian 的同步状态");
        if (state === "conflict") conflict("同步存在冲突，请在 Obsidian 中解决");
        return state;
      };
      const area = target === "private" ? "private" : "public";
      checkSync(ctx.getSnapshot(), area);
      const snapshot = await ctx.triggerSync(target);
      if (snapshot === "confirmation_required") throw new BridgeError("confirmation_required", "请在 Obsidian 中手动同步并确认变更");
      const state = checkSync(snapshot, area, true);
      if (target === "both") checkSync(snapshot, "private", true);
      return { synced: target, state: target === "both" ? snapshot.state : state };
    }

    case "list_private_notes": {
      requirePrivatePermission(settings);
      const rawFolder = typeof args.folder === "string" ? args.folder.trim() : "";
      let folderPrefix = PRIVATE_FOLDER;
      if (rawFolder) {
        assertNoTraversal(rawFolder);
        const norm = normalizeVaultPath(rawFolder);
        folderPrefix = isPrivatePath(norm) ? norm : normalizeVaultPath(`${PRIVATE_FOLDER}/${norm}`);
      }
      const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
      const limit = typeof args.limit === "number" && Number.isFinite(args.limit)
        ? Math.max(1, Math.min(200, Math.floor(args.limit)))
        : 100;
      const files = ctx.app.vault.getMarkdownFiles()
        .filter((file) => {
          if (!isPrivatePath(file.path)) return false;
          if (file.path !== folderPrefix && !file.path.startsWith(`${folderPrefix}/`)) return false;
          if (query && !file.path.toLowerCase().includes(query) && !file.basename.toLowerCase().includes(query)) return false;
          return true;
        })
        .sort((a, b) => b.stat.mtime - a.stat.mtime || a.path.localeCompare(b.path));

      const start = nonnegative(args.offset);
      return {
        ...page(files.length, start, limit), total_private_notes: files.length,
        notes: files.slice(start, start + limit).map((file) => ({
          path: file.path,
          basename: file.basename,
          size: file.stat.size,
          mtime: file.stat.mtime,
          tags: extractTags(ctx.app.metadataCache.getFileCache(file))
        }))
      };
    }

    case "read_private_note": {
      requirePrivatePermission(settings);
      const rawPath = typeof args.path === "string" ? args.path : "";
      const targetPath = resolvePrivateMarkdownPath(rawPath);
      const file = ctx.app.vault.getAbstractFileByPath(targetPath);
      if (!isVaultFile(file)) throw new Error(`未找到私人笔记：${targetPath}`);
      const content = await ctx.app.vault.read(file);
      const cache = ctx.app.metadataCache.getFileCache(file);
      return {
        path: file.path,
        basename: file.basename,
        size: file.stat.size,
        mtime: file.stat.mtime,
        tags: extractTags(cache),
        frontmatter: cache?.frontmatter ?? null,
        sha256: await digest(content), ...noteSection(content, args)
      };
    }

    case "write_private_note": {
      requireWritePermission(settings);
      requirePrivatePermission(settings);
      const rawPath = typeof args.path === "string" ? args.path : "";
      const content = typeof args.content === "string" ? args.content : undefined;
      if (content === undefined) throw new Error("缺少必需参数：content");
      const targetPath = resolvePrivateMarkdownPath(rawPath);
      return { path: targetPath, action: await writeMarkdown(ctx, targetPath, content, args), pending_sync: true };
    }

    case "import_attachment": {
      requireWritePermission(settings);
      const scope = args.scope === "private" ? "private" : "public";
      if (scope === "private") requirePrivatePermission(settings);
      else assertWithinMutationBurstBudget(ctx);

      const sourceFilePath = typeof args.source_file_path === "string" ? args.source_file_path.trim() : "";
      const base64Data = typeof args.base64_data === "string" ? args.base64_data.trim() : "";
      const rawFilename = typeof args.filename === "string" ? args.filename.trim() : "";
      if (!sourceFilePath && !base64Data) {
        throw new Error("必须提供 source_file_path 或 base64_data 其中之一");
      }

      let bytes: Uint8Array;
      let extSource: string;
      if (sourceFilePath) {
        bytes = await readDesktopLocalFile(sourceFilePath);
        extSource = rawFilename || sourceFilePath;
      } else {
        if (!rawFilename) throw new Error("使用 base64_data 时必须提供包含扩展名的 filename");
        bytes = decodeBase64ToBytes(base64Data);
        if (bytes.byteLength > MAX_IMPORT_ATTACHMENT_BYTES) {
          throw new Error(`附件过大（${(bytes.byteLength / (1024 * 1024)).toFixed(1)} MB > 20 MB）`);
        }
        extSource = rawFilename;
      }
      if (bytes.byteLength === 0) throw new Error("附件内容为空");

      const ext = extractExtension(extSource);
      const hash = await sha256Hex(bytes);
      const sharedPath = assetPathForHash(hash, ext);
      const targetPath = scope === "private" ? `${PRIVATE_FOLDER}/${sharedPath}` : sharedPath;
      const folder = targetPath.slice(0, targetPath.lastIndexOf("/"));
      if (folder && !(await ctx.app.vault.adapter.exists(folder))) {
        await ctx.app.vault.adapter.mkdir(folder);
      }
      const alreadyExists = await ctx.app.vault.adapter.exists(targetPath);
      if (!alreadyExists) {
        await ctx.app.vault.adapter.writeBinary(targetPath, copyToArrayBuffer(bytes));
      }
      ctx.onAttachmentImported?.(targetPath);
      return {
        path: targetPath,
        scope,
        sha256: hash,
        size: bytes.byteLength,
        deduplicated: alreadyExists,
        wikilink: `![[${targetPath}]]`,
        markdown_link: `![](${targetPath})`
      };
    }

    case "publish_private_note": {
      requireWritePermission(settings);
      requirePrivatePermission(settings);
      const sourcePath = resolvePrivateMarkdownPath(typeof args.source_path === "string" ? args.source_path : "");
      const targetPath = resolvePublicMarkdownPath(typeof args.target_path === "string" ? args.target_path : "", ctx.app.vault.configDir);
      const sourceFile = ctx.app.vault.getAbstractFileByPath(sourcePath);
      if (!isVaultFile(sourceFile)) throw new Error(`未找到待发布的私人草稿：${sourcePath}`);
      if (ctx.app.vault.getAbstractFileByPath(targetPath)) {
        throw new Error(`目标公共路径已存在文件：${targetPath}`);
      }
      await ensureParentFolder(ctx.app, targetPath);
      const explicitAuthors = isAuthorableFilePath(targetPath) && Array.isArray(args.authors)
        ? args.authors.filter((a): a is string => typeof a === "string" && a.trim().length > 0)
        : [];
      if (ctx.publishDraft) await ctx.publishDraft(sourceFile,targetPath,explicitAuthors);
      else {
        await ctx.app.fileManager.renameFile(sourceFile, targetPath);
        const moved = ctx.app.vault.getAbstractFileByPath(targetPath);
        if (!isVaultFile(moved)) conflict();
        if (explicitAuthors.length) await ctx.getAuthorService().setAuthors([targetPath],explicitAuthors);
        else await ctx.app.vault.process(moved,text=>{
          if (moved.path !== targetPath) conflict();
          return newNoteText(targetPath,text,currentAuthorName(settings));
        });
      }
      ctx.refreshAuthorDisplays();
      const published = ctx.app.vault.getAbstractFileByPath(targetPath);
      const names = explicitAuthors.length ? explicitAuthors : isVaultFile(published) && isAuthorableFilePath(targetPath)
        ? documentAuthors(await ctx.app.vault.read(published)) ?? [] : [];
      return {
        published_from: sourcePath,
        published_to: targetPath,
        authors: names.map((a) => display.display(a))
      };
    }

    default:
      throw new Error(`未知工具：${name}`);
  }
}

export async function handleAiMcpRequest(ctx: AiBridgeContext, msg: JsonRpcRequest): Promise<JsonRpcResponse | null> {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
    return {
      jsonrpc: "2.0",
      id: msg?.id ?? null,
      error: { code: -32600, message: "Invalid Request" }
    };
  }

  const hasId = "id" in msg;
  const id = msg.id ?? null;
  if (!hasId) return null;

  switch (msg.method) {
    case "initialize": {
      const requested = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "";
      const protocolVersion = SUPPORTED_PROTOCOLS.has(requested) ? requested : "2025-03-26";
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
          instructions: MCP_SERVER_INSTRUCTIONS
        }
      };
    }

    case "ping":
      return { jsonrpc: "2.0", id, result: {} };

    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: AI_BRIDGE_TOOLS } };

    case "tools/call": {
      const toolName = typeof msg.params?.name === "string" ? msg.params.name : "";
      const toolArgs = (msg.params?.arguments && typeof msg.params.arguments === "object" && !Array.isArray(msg.params.arguments))
        ? msg.params.arguments as Record<string, unknown>
        : {};
      try {
        const result = await callAiBridgeTool(ctx, toolName, toolArgs);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
          }
        };
      } catch (error) {
        const error_code = error instanceof BridgeError ? error.code : "tool_error";
        const failure = { error_code, status: error_code, message: error instanceof Error ? error.message : String(error) };
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            error_code, structuredContent: failure,
            content: [{ type: "text", text: JSON.stringify(failure) }]
          }
        };
      }
    }

    default:
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${msg.method ?? ""}` }
      };
  }
}

interface NodeIncomingMessage {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  on(event: "data", listener: (chunk: Uint8Array) => void): void;
  on(event: "end", listener: () => void): void;
  on(event: "error", listener: (err: Error) => void): void;
}

interface NodeServerResponse {
  write(body: string): boolean;
  on(event: "close", listener: () => void): void;
  writeHead(status: number, headers?: Record<string, string>): void;
  end(body?: string): void;
}

interface NodeHttpServer {
  listen(port: number, host: string, callback?: () => void): void;
  address(): { port: number; address: string } | string | null;
  close(callback?: () => void): void;
  on(event: "error", listener: (err: Error) => void): void;
}

interface NodeHttpModule {
  createServer(handler: (req: NodeIncomingMessage, res: NodeServerResponse) => void): NodeHttpServer;
}

function desktopHttp(): NodeHttpModule | undefined {
  const runtime = window as Window & { require?: (name: string) => unknown };
  if (!Platform.isDesktop || typeof runtime.require !== "function") return undefined;
  try {
    return runtime.require("http") as NodeHttpModule;
  } catch {
    return undefined;
  }
}

function generateToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function readHttpBody(req: NodeIncomingMessage, maxBytes = MAX_HTTP_BODY_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      resolve(new TextDecoder("utf-8").decode(merged));
    });
    req.on("error", reject);
  });
}

export class LocalAiBridgeServer {
  private server: NodeHttpServer | undefined;
  private port: number | undefined;
  private token = "";
  private epoch = "";
  private seqPersist: Promise<void> = Promise.resolve();

  private readonly streams = new Set<NodeServerResponse>();
  readonly events: PromptQueue;

  constructor(private readonly ctx: AiBridgeContext) {
    this.events = ctx.events = new PromptQueue(
      () => ctx.getSettings().aiBridgeAllowPrivateNotes,
      seq => this.persistSequence(seq)
    );
    this.events.seedSequence(ctx.sequence ?? 0);
  }

  private persistSequence(sequence: number): void {
    this.seqPersist = this.seqPersist.then(async () => {
      const value = Math.max(sequence, this.events.currentSequence());
      await this.ctx.saveSequence?.(value);
    }).catch(() => {});
  }

  enqueue(path: string, prompt: string, selection: PromptSelection | null, book?: BookPrompt, localOnly = false) {
    if (!this.server || !this.ctx.getSettings().aiBridgeEnabled) throw new Error("请先启用本地 AI MCP 服务");
    return this.events.push(book ? checkedReaderPath(this.ctx, path) : checkedPath(this.ctx, path), prompt, selection, book, localOnly);
  }

  checkBookAccess(path: string, edit = false): void {
    if (!this.server || !this.ctx.getSettings().aiBridgeEnabled) throw new Error("请先启用本地 AI MCP 服务");
    if (!edit) { checkedReaderPath(this.ctx, path); return; }
    checkedPath(this.ctx, path);
    requireWritePermission(this.ctx.getSettings());
  }

  getRuntimeInfo(): AiBridgeRuntimeInfo {
    const stateFile = aiBridgeStatePath(this.ctx.app.vault.configDir);
    if (!this.server || !this.port) return { running: false, stateFile };
    return {
      running: true,
      port: this.port,
      endpoint: `http://127.0.0.1:${this.port}/mcp`,
      stateFile
    };
  }

  async start(): Promise<AiBridgeRuntimeInfo> {
    this.events.purgeDenied();
    if (this.server && this.port) return this.getRuntimeInfo();
    const http = desktopHttp();
    if (!http) return { running: false };

    this.token = generateToken();
    this.epoch = generateToken().slice(0, 16);
    const candidatePorts = [
      ...Array.from({ length: 10 }, (_, idx) => CLIPPER_PREFERRED_PORT + idx),
      0
    ];
    let boundServer: NodeHttpServer | undefined;
    let lastError: unknown;
    for (const candidatePort of candidatePorts) {
      const attempt = http.createServer((req, res) => {
        void this.handleHttpRequest(req, res);
      });
      try {
        await new Promise<void>((resolve, reject) => {
          attempt.on("error", reject);
          attempt.listen(candidatePort, "127.0.0.1", () => resolve());
        });
        boundServer = attempt;
        break;
      } catch (error) {
        lastError = error;
        try {
          attempt.close();
        } catch {
          // Ignore close error on failed bind.
        }
      }
    }
    if (!boundServer) {
      throw lastError instanceof Error ? lastError : new Error("无法分配本机回环监听端口");
    }
    const server = boundServer;

    const addr = server.address();
    const port = addr && typeof addr === "object" ? addr.port : 0;
    if (!port) {
      server.close();
      throw new Error("无法分配本机回环监听端口");
    }

    this.server = server;
    this.port = port;

    await ensureAiBridgeShim(this.ctx.app);
    await ensureProjectMcpConfig(this.ctx.app).catch(() => {});
    const stateFile = aiBridgeStatePath(this.ctx.app.vault.configDir);
    await this.ctx.app.vault.adapter.write(stateFile, JSON.stringify({
      port,
      token: this.token,
      epoch: this.epoch,
      lastEventId: this.events.currentSequence(),
      startedAt: new Date().toISOString()
    }, null, 2));

    this.ctx.logger?.debug("本地 AI MCP 服务已启动", { port });
    return this.getRuntimeInfo();
  }

  async stop(): Promise<void> {
    const server = this.server;
    const epoch = this.epoch;
    this.server = undefined;
    this.port = undefined;
    this.token = "";
    this.epoch = "";
    const notice = `event: bridge_stopped\ndata: ${JSON.stringify({
      type: "bridge_stopped",
      reason: "reload_or_shutdown",
      epoch,
      message: "Obsidian 插件正在重载或关闭"
    })}\n\n`;
    for (const stream of this.streams) {
      try { stream.write(notice); } catch { /* stream closing */ }
      try { stream.end(); } catch { /* stream closing */ }
    }
    this.events.clear();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (this.events.currentSequence() > 0) this.persistSequence(this.events.currentSequence());
    await this.seqPersist;
    const stateFile = aiBridgeStatePath(this.ctx.app.vault.configDir);
    if (await this.ctx.app.vault.adapter.exists(stateFile).catch(() => false)) {
      await this.ctx.app.vault.adapter.remove(stateFile).catch(() => {});
    }
  }

  private isBrowserExtensionOrigin(origin?: string): boolean {
    if (!origin) return false;
    return /^(?:chrome-extension|extension|moz-extension):\/\/[a-z0-9_-]+$/i.test(origin.trim());
  }

  private isAuthorizedClipper(req: NodeIncomingMessage, authHeader?: string, origin?: string): boolean {
    if (this.isBrowserExtensionOrigin(origin)) return true;
    const clipperHeader = Array.isArray(req.headers["x-team-core-clipper"])
      ? req.headers["x-team-core-clipper"][0]
      : req.headers["x-team-core-clipper"];
    // Chrome MV3 extensions with host_permissions may omit Origin on loopback fetch;
    // web pages can NEVER send a custom header without the browser attaching Origin.
    if (!origin && clipperHeader === "1") return true;
    if (!authHeader) return false;
    if (authHeader === `Bearer ${this.token}`) return true;
    const clipperToken = this.ctx.getSettings().clipperToken?.trim();
    return Boolean(clipperToken && authHeader === `Bearer ${clipperToken}`);
  }

  private async handleHttpRequest(req: NodeIncomingMessage, res: NodeServerResponse): Promise<void> {
    const urlPath = (req.url || "").split("?")[0];
    const isClipRoute = urlPath.startsWith("/clip/");
    const originHeader = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin;
    const allowedOrigin = this.isBrowserExtensionOrigin(originHeader) ? originHeader!.trim() : "";
    const corsHeaders: Record<string, string> = isClipRoute && allowedOrigin
      ? {
          "Access-Control-Allow-Origin": allowedOrigin,
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Team-Core-Clipper",
          "Vary": "Origin"
        }
      : {};

    if (req.method === "OPTIONS" && isClipRoute) {
      res.writeHead(allowedOrigin ? 204 : 403, corsHeaders);
      res.end();
      return;
    }

    if (req.method === "GET" && urlPath === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, server: SERVER_INFO }));
      return;
    }

    const authHeader = Array.isArray(req.headers.authorization)
      ? req.headers.authorization[0]
      : req.headers.authorization;

    if (isClipRoute) {
      if (!this.isAuthorizedClipper(req, authHeader, originHeader)) {
        res.writeHead(401, { "Content-Type": "application/json", ...corsHeaders });
        res.end(JSON.stringify({ error: "Unauthorized: 仅允许已安装的浏览器剪藏扩展或授权令牌访问" }));
        return;
      }
      const clipperDeps = {
        app: this.ctx.app,
        getSettings: this.ctx.getSettings,
        refreshInboxRoute: this.ctx.refreshInboxRoute,
        getDisplayName: (username: string) => this.ctx.getAuthorDisplay().display(username),
        onPublicAssetImported: this.ctx.onAttachmentImported
      };
      try {
        if (req.method === "GET" && urlPath === "/clip/context") {
          const context = await buildClipperContext(clipperDeps);
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...corsHeaders });
          res.end(JSON.stringify(context));
          return;
        }
        if (req.method === "POST" && urlPath === "/clip/save") {
          const raw = await readHttpBody(req, MAX_CLIPPER_BODY_BYTES);
          const payload = JSON.parse(raw) as ClipperSavePayload;
          const saved = await handleClipperSave(clipperDeps, payload);
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...corsHeaders });
          res.end(JSON.stringify(saved));
          return;
        }
        res.writeHead(404, { "Content-Type": "application/json", ...corsHeaders });
        res.end(JSON.stringify({ error: "Not Found" }));
      } catch (error) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...corsHeaders });
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
      return;
    }

    if (!this.token || authHeader !== `Bearer ${this.token}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    if (req.method === "GET" && urlPath === "/events/stream") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
      res.write(": ready\n\n");
      this.streams.add(res);
      const timer = window.setInterval(() => res.write(": heartbeat\n\n"), 15_000);
      const off = this.events.watch(event => res.end(`data: ${JSON.stringify(event)}\n\n`));
      res.on("close", () => {
        window.clearInterval(timer);
        this.streams.delete(res);
        off();
      });
      return;
    }
    if (req.method !== "POST" || urlPath !== "/mcp") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not Found" }));
      return;
    }

    try {
      const raw = await readHttpBody(req);
      const parsed = JSON.parse(raw) as unknown;
      const reply = await handleAiMcpRequest(this.ctx, parsed as JsonRpcRequest);
      if (!reply) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply));
    } catch (error) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: error instanceof Error ? error.message : String(error) }
      }));
    }
  }
}
