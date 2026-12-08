import { requestUrl, TFile, type App } from "obsidian";
import { PRIVATE_FOLDER } from "./constants";
import type { TeamCoreSettings } from "./types";
import { isPrivatePath, normalizeVaultPath } from "./vault";

export const DEFAULT_INBOX_NOTE_PATH = `${PRIVATE_FOLDER}/灵感收件箱.md`;
const KANBAN_SETTINGS_MARKER = "%% kanban:settings";

export interface RemoteInboxItem {
  id: string;
  text: string;
  tags?: string[];
  source?: string;
  kind?: "inbox" | "feedback";
  sender?: string;
  createdAt?: string;
}

export interface InboxPullResult {
  pulled: number;
  feedbackPulled: number;
  notePath: string;
}

export function isFeedbackInboxItem(item: Pick<RemoteInboxItem, "kind" | "source">): boolean {
  return item.kind === "feedback" || item.source === "qq-feedback" || item.source === "api-feedback";
}

export interface InboxNoteScanResult {
  isKanban: boolean;
  sections: string[];
}

export function resolveInboxTargetPath(rawPath?: string): string {
  const normalized = normalizeVaultPath(rawPath ?? "");
  if (!normalized) return DEFAULT_INBOX_NOTE_PATH;
  const withExt = normalized.toLowerCase().endsWith(".md") ? normalized : `${normalized}.md`;
  if (!isPrivatePath(withExt)) return DEFAULT_INBOX_NOTE_PATH;
  return withExt;
}

export function isKanbanMarkdown(content: string): boolean {
  const normalized = content.replace(/\r\n?/g, "\n");
  const fmMatch = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (!fmMatch) return false;
  return /^\s*kanban-plugin\s*:/m.test(fmMatch[1]);
}

function stripFrontmatterAndSettings(content: string): string {
  let body = content.replace(/\r\n?/g, "\n");
  body = body.replace(/^---\n[\s\S]*?\n---(?:\n|$)/, "");
  const settingsIdx = body.indexOf(KANBAN_SETTINGS_MARKER);
  if (settingsIdx >= 0) body = body.slice(0, settingsIdx);
  return body;
}

export function extractNoteSections(content: string): InboxNoteScanResult {
  const isKanban = isKanbanMarkdown(content);
  const body = stripFrontmatterAndSettings(content);
  const sections: string[] = [];
  const seen = new Set<string>();
  let inFence = false;

  for (const line of body.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = isKanban ? /^##\s+(.+?)\s*$/.exec(line) : /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const title = match[1].trim();
    if (title && !seen.has(title)) {
      seen.add(title);
      sections.push(title);
    }
  }
  return { isKanban, sections };
}

export function deriveInboxApiBaseUrl(gitUrl: string): string | undefined {
  const trimmed = gitUrl.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    return `${parsed.origin}/team-core-inbox/api`;
  } catch {
    return undefined;
  }
}

function encodeBasicAuth(username: string, password: string): string {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `Basic ${btoa(binary)}`;
}

/**
 * Verifies against the companion server's `/api/whoami` endpoint that the
 * configured Git account is a team administrator before destructive remote
 * operations (`initializeEmptyRemote`, `clearRemoteData`).
 *
 * When a custom self-hosted Git remote does not expose the companion API
 * (404 / non-JSON / unreachable), falls through cleanly so the Git server's
 * `pre-receive` hook remains the authoritative gate.
 */
export async function assertRemoteAdminPermission(
  settings: Pick<TeamCoreSettings, "gitUrl" | "gitUsername" | "gitPassword">,
  actionLabel: string,
  requestImpl?: typeof requestUrl
): Promise<void> {
  const baseUrl = deriveInboxApiBaseUrl(settings.gitUrl);
  const username = settings.gitUsername.trim();
  const password = settings.gitPassword;
  if (!baseUrl || !username || !password) return;

  const doRequest = requestImpl ?? requestUrl;
  let res: { status: number; text: string };
  try {
    res = await doRequest({
      url: `${baseUrl}/whoami`,
      method: "GET",
      headers: { Authorization: encodeBasicAuth(username, password), Accept: "application/json" },
      throw: false
    });
  } catch {
    return;
  }

  if (res.status === 401 || res.status === 403) {
    throw new Error(`无权执行「${actionLabel}」：账号密码无效或没有管理员权限（HTTP ${res.status}）`);
  }
  if (res.status < 200 || res.status >= 300) {
    return;
  }
  let parsed: { username?: unknown; isAdmin?: unknown };
  try {
    parsed = JSON.parse(res.text) as { username?: unknown; isAdmin?: unknown };
  } catch {
    return;
  }
  if (parsed.isAdmin === false) {
    const account = typeof parsed.username === "string" && parsed.username.trim() ? parsed.username.trim() : username;
    throw new Error(`仅管理员可执行「${actionLabel}」（当前账号：${account}），请联系管理员操作`);
  }
}

function formatTimestamp(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatShortTimestamp(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function normalizeTags(tags?: string[]): string[] {
  return (tags ?? [])
    .map((t) => t.trim().replace(/^#/, ""))
    .filter(Boolean)
    .map((t) => `#${t}`);
}

export function formatInboxItemsMarkdown(items: readonly RemoteInboxItem[]): string {
  return items.map((item) => {
    const time = formatTimestamp(item.createdAt);
    const feedback = isFeedbackInboxItem(item);
    const sender = item.sender?.trim();
    const source = item.source?.trim() ? ` · ${item.source.trim()}` : "";
    const header = feedback
      ? `> [!tip] 反馈${sender ? ` · ${sender}` : ""}${time ? ` · ${time}` : ""}`
      : `> [!note] ${time || "灵感"}${source}`;
    const bodyLines = item.text
      .replace(/\r\n?/g, "\n")
      .trim()
      .split("\n")
      .map((line) => (line.length ? `> ${line}` : ">"));
    const cleanTags = normalizeTags(item.tags);
    if (cleanTags.length) {
      bodyLines.push(`> ${cleanTags.join(" ")}`);
    }
    return `${header}\n${bodyLines.join("\n")}`;
  }).join("\n\n");
}

export function formatKanbanItemsMarkdown(items: readonly RemoteInboxItem[]): string {
  return items.map((item) => {
    const lines = item.text
      .replace(/\r\n?/g, "\n")
      .trim()
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const content = lines.join("<br>");
    const feedback = isFeedbackInboxItem(item);
    const sender = item.sender?.trim();
    const prefix = feedback ? (sender ? `【反馈 · ${sender}】` : "【反馈】") : "";
    const cleanTags = normalizeTags(item.tags);
    const metaParts: string[] = [];
    const time = formatShortTimestamp(item.createdAt);
    if (time) metaParts.push(time);
    if (item.source?.trim()) metaParts.push(item.source.trim());
    const parts = [`${prefix}${content}`];
    if (cleanTags.length) parts.push(cleanTags.join(" "));
    if (metaParts.length) parts.push(`· ${metaParts.join(" · ")}`);
    return `- [ ] ${parts.join(" ")}`;
  }).join("\n");
}

function insertIntoKanban(existing: string, items: readonly RemoteInboxItem[], targetSection: string): string {
  const normalized = existing.replace(/\r\n?/g, "\n");
  const cards = formatKanbanItemsMarkdown(items);
  const settingsIdx = normalized.indexOf(KANBAN_SETTINGS_MARKER);
  const body = settingsIdx >= 0 ? normalized.slice(0, settingsIdx) : normalized;
  const suffix = settingsIdx >= 0 ? normalized.slice(settingsIdx) : "";

  const lines = body.split("\n");
  const requested = targetSection.trim();
  let headingLineIdx = -1;
  let firstColumnIdx = -1;
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^##\s+(.+?)\s*$/.exec(lines[i]);
    if (!match) continue;
    if (firstColumnIdx < 0) firstColumnIdx = i;
    if (requested && match[1].trim() === requested) {
      headingLineIdx = i;
      break;
    }
  }

  if (headingLineIdx < 0 && !requested && firstColumnIdx >= 0) {
    headingLineIdx = firstColumnIdx;
  }

  let nextBody: string;
  if (headingLineIdx >= 0) {
    let sectionEnd = lines.length;
    inFence = false;
    for (let i = headingLineIdx + 1; i < lines.length; i++) {
      if (/^\s*(```|~~~)/.test(lines[i])) {
        inFence = !inFence;
        continue;
      }
      if (!inFence && /^##\s+/.test(lines[i])) {
        sectionEnd = i;
        break;
      }
    }
    let insertAt = sectionEnd;
    while (insertAt > headingLineIdx + 1 && lines[insertAt - 1].trim() === "") {
      insertAt -= 1;
    }
    const before = lines.slice(0, insertAt);
    const after = lines.slice(sectionEnd);
    const needsLeadBlank = insertAt === headingLineIdx + 1;
    const inserted = needsLeadBlank ? ["", ...cards.split("\n"), "", ""] : [...cards.split("\n"), "", ""];
    nextBody = [...before, ...inserted, ...after].join("\n");
  } else {
    const colName = requested || "灵感";
    const trimmedBody = body.replace(/\s+$/, "");
    nextBody = `${trimmedBody}\n\n## ${colName}\n\n${cards}\n\n\n`;
  }

  if (suffix) {
    const cleanBody = nextBody.replace(/\n*$/, "\n\n\n");
    return `${cleanBody}${suffix}`;
  }
  return nextBody.endsWith("\n") ? nextBody : `${nextBody}\n`;
}

function insertIntoNormalNote(existing: string, items: readonly RemoteInboxItem[], targetSection: string): string {
  const normalized = existing.replace(/\r\n?/g, "\n");
  const block = formatInboxItemsMarkdown(items);
  const requested = targetSection.trim();

  if (requested) {
    const lines = normalized.split("\n");
    let headingIdx = -1;
    let headingLevel = 0;
    let inFence = false;

    for (let i = 0; i < lines.length; i++) {
      if (/^\s*(```|~~~)/.test(lines[i])) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const match = /^(#{1,6})\s+(.+?)\s*$/.exec(lines[i]);
      if (match && match[2].trim() === requested) {
        headingIdx = i;
        headingLevel = match[1].length;
        break;
      }
    }

    if (headingIdx >= 0) {
      let sectionEnd = lines.length;
      inFence = false;
      for (let i = headingIdx + 1; i < lines.length; i++) {
        if (/^\s*(```|~~~)/.test(lines[i])) {
          inFence = !inFence;
          continue;
        }
        if (inFence) continue;
        const match = /^(#{1,6})\s+/.exec(lines[i]);
        if (match && match[1].length <= headingLevel) {
          sectionEnd = i;
          break;
        }
      }
      let insertAt = sectionEnd;
      while (insertAt > headingIdx + 1 && lines[insertAt - 1].trim() === "") {
        insertAt -= 1;
      }
      const before = lines.slice(0, insertAt);
      const after = lines.slice(sectionEnd);
      const middle = ["", ...block.split("\n")];
      if (after.length) middle.push("");
      const result = [...before, ...middle, ...after].join("\n");
      return result.endsWith("\n") ? result : `${result}\n`;
    }
  }

  const prefix = normalized.endsWith("\n\n") ? "" : normalized.endsWith("\n") ? "\n" : normalized.length ? "\n\n" : "";
  return `${normalized}${prefix}${block}\n`;
}

export function insertInboxItemsIntoMarkdown(
  existing: string,
  items: readonly RemoteInboxItem[],
  targetSection = "",
  feedbackSection = ""
): string {
  if (!items.length) return existing;
  const resolvedFeedbackSection = feedbackSection.trim();
  const resolvedTargetSection = targetSection.trim();
  const apply = (content: string, batch: readonly RemoteInboxItem[], section: string) =>
    isKanbanMarkdown(content) ? insertIntoKanban(content, batch, section) : insertIntoNormalNote(content, batch, section);

  if (!resolvedFeedbackSection || resolvedFeedbackSection === resolvedTargetSection) {
    return apply(existing, items, resolvedTargetSection);
  }
  const normalItems = items.filter((item) => !isFeedbackInboxItem(item));
  const feedbackItems = items.filter((item) => isFeedbackInboxItem(item));
  let updated = existing;
  if (normalItems.length) updated = apply(updated, normalItems, resolvedTargetSection);
  if (feedbackItems.length) updated = apply(updated, feedbackItems, resolvedFeedbackSection);
  return updated;
}

function isVaultFile(value: unknown): value is TFile {
  if (!value || typeof value !== "object") return false;
  if (typeof TFile === "function" && value instanceof TFile) return true;
  const candidate = value as { path?: unknown; basename?: unknown; stat?: unknown };
  return typeof candidate.path === "string" && typeof candidate.basename === "string" && typeof candidate.stat === "object";
}

export async function pullRemoteInboxToPrivateNote(
  app: App,
  settings: Pick<TeamCoreSettings, "gitUrl" | "gitUsername" | "gitPassword"> & Partial<Pick<TeamCoreSettings, "inboxTargetNotePath" | "inboxTargetSection" | "inboxFeedbackSection">>,
  options: { notePath?: string; targetSection?: string; feedbackSection?: string; requestImpl?: typeof requestUrl } = {}
): Promise<InboxPullResult> {
  const notePath = resolveInboxTargetPath(options.notePath ?? settings.inboxTargetNotePath);
  const targetSection = (options.targetSection ?? settings.inboxTargetSection ?? "").trim();
  const feedbackSection = (options.feedbackSection ?? settings.inboxFeedbackSection ?? "").trim();
  const baseUrl = deriveInboxApiBaseUrl(settings.gitUrl);
  const username = settings.gitUsername.trim();
  const password = settings.gitPassword;
  if (!baseUrl || !username || !password) {
    throw new Error("请先配置 Git 远端 URL、个人 username 和团队密码");
  }

  const doRequest = options.requestImpl ?? requestUrl;
  const auth = encodeBasicAuth(username, password);
  const res = await doRequest({
    url: `${baseUrl}/inbox`,
    method: "GET",
    headers: { Authorization: auth, Accept: "application/json" },
    throw: false
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`拉取灵感失败（HTTP ${res.status}）`);
  }

  let parsed: { items?: unknown };
  try {
    parsed = JSON.parse(res.text) as { items?: unknown };
  } catch {
    throw new Error("灵感服务器返回了无效的 JSON");
  }

  const items: RemoteInboxItem[] = Array.isArray(parsed.items)
    ? parsed.items.filter((entry): entry is RemoteInboxItem => {
      if (!entry || typeof entry !== "object") return false;
      const item = entry as Partial<RemoteInboxItem>;
      return typeof item.id === "string" && item.id.length > 0 && typeof item.text === "string" && item.text.trim().length > 0;
    })
    : [];

  if (!items.length) {
    return { pulled: 0, feedbackPulled: 0, notePath };
  }

  const feedbackPulled = items.filter((item) => isFeedbackInboxItem(item)).length;
  const folder = notePath.includes("/") ? notePath.slice(0, notePath.lastIndexOf("/")) : "";
  if (folder && !(await app.vault.adapter.exists(folder))) {
    await app.vault.createFolder(folder).catch(async () => {
      if (!(await app.vault.adapter.exists(folder))) await app.vault.adapter.mkdir(folder);
    });
  }

  const existing = app.vault.getAbstractFileByPath(notePath);
  if (isVaultFile(existing)) {
    const current = await app.vault.read(existing);
    const updated = insertInboxItemsIntoMarkdown(current, items, targetSection, feedbackSection);
    await app.vault.modify(existing, updated);
  } else {
    const base = targetSection ? `# 灵感收件箱\n\n## ${targetSection}\n` : "# 灵感收件箱\n";
    const created = insertInboxItemsIntoMarkdown(base, items, targetSection, feedbackSection);
    await app.vault.create(notePath, created);
  }

  await doRequest({
    url: `${baseUrl}/inbox/ack`,
    method: "POST",
    headers: {
      Authorization: auth,
      "Content-Type": "application/json",
      Accept: "application/json"
    },
    body: JSON.stringify({ ids: items.map((item) => item.id) }),
    throw: false
  });

  return { pulled: items.length, feedbackPulled, notePath };
}
