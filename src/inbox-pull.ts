import { requestUrl, TFile, type App } from "obsidian";
import { PRIVATE_FOLDER } from "./constants";
import type { TeamCoreSettings } from "./types";

export const DEFAULT_INBOX_NOTE_PATH = `${PRIVATE_FOLDER}/灵感收件箱.md`;

export interface RemoteInboxItem {
  id: string;
  text: string;
  tags?: string[];
  source?: string;
  createdAt?: string;
}

export interface InboxPullResult {
  pulled: number;
  notePath: string;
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

function formatTimestamp(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatInboxItemsMarkdown(items: readonly RemoteInboxItem[]): string {
  return items.map((item) => {
    const time = formatTimestamp(item.createdAt);
    const source = item.source?.trim() ? ` · ${item.source.trim()}` : "";
    const header = `> [!note] ${time || "灵感"}${source}`;
    const bodyLines = item.text
      .replace(/\r\n?/g, "\n")
      .trim()
      .split("\n")
      .map((line) => (line.length ? `> ${line}` : ">"));
    const cleanTags = (item.tags ?? [])
      .map((t) => t.trim().replace(/^#/, ""))
      .filter(Boolean)
      .map((t) => `#${t}`);
    if (cleanTags.length) {
      bodyLines.push(`> ${cleanTags.join(" ")}`);
    }
    return `${header}\n${bodyLines.join("\n")}`;
  }).join("\n\n");
}

function isVaultFile(value: unknown): value is TFile {
  if (!value || typeof value !== "object") return false;
  if (typeof TFile === "function" && value instanceof TFile) return true;
  const candidate = value as { path?: unknown; basename?: unknown; stat?: unknown };
  return typeof candidate.path === "string" && typeof candidate.basename === "string" && typeof candidate.stat === "object";
}

export async function pullRemoteInboxToPrivateNote(
  app: App,
  settings: Pick<TeamCoreSettings, "gitUrl" | "gitUsername" | "gitPassword">,
  options: { notePath?: string; requestImpl?: typeof requestUrl } = {}
): Promise<InboxPullResult> {
  const notePath = options.notePath ?? DEFAULT_INBOX_NOTE_PATH;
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
    return { pulled: 0, notePath };
  }

  const block = formatInboxItemsMarkdown(items);
  const folder = notePath.includes("/") ? notePath.slice(0, notePath.lastIndexOf("/")) : "";
  if (folder && !(await app.vault.adapter.exists(folder))) {
    await app.vault.createFolder(folder).catch(async () => {
      if (!(await app.vault.adapter.exists(folder))) await app.vault.adapter.mkdir(folder);
    });
  }

  const existing = app.vault.getAbstractFileByPath(notePath);
  if (isVaultFile(existing)) {
    const current = await app.vault.read(existing);
    const prefix = current.endsWith("\n\n") ? "" : current.endsWith("\n") ? "\n" : current.length ? "\n\n" : "";
    await app.vault.append(existing, `${prefix}${block}\n`);
  } else {
    await app.vault.create(notePath, `# 灵感收件箱\n\n${block}\n`);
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

  return { pulled: items.length, notePath };
}
