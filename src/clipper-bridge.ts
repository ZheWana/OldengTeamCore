import { Notice, TFile, TFolder, type App } from "obsidian";
import { currentAuthorName, newNoteText } from './file-authors';
import { PRIVATE_FOLDER } from "./constants";
import { sha256Hex } from "./crypto";
import { extractNoteSections, insertInboxItemsIntoMarkdown, isKanbanMarkdown, resolveInboxTargetPath } from "./inbox-pull";
import type { TeamCoreSettings } from "./types";
import { isPrivatePath, normalizeVaultPath } from "./vault";

export const CLIPPER_PREFERRED_PORT = 27124;
export const CLIPPER_PAIRING_PREFIX = "tcclip1.";
export const MAX_CLIPPER_BODY_BYTES = 48 * 1024 * 1024;
const MAX_CLIPPER_IMAGE_BYTES = 16 * 1024 * 1024;

export interface ClipperImageInput {
  placeholder: string;
  base64: string;
  mime?: string;
  filename?: string;
}

export interface ClipperSavePayload {
  bookMeta?: {
    title: string;
    authors?: string[];
    categories?: string[];
    coverUrl?: string;
    publisher?: string;
    isbn?: string;
    rating?: number;
    sourceUrl: string;
  };
  title?: string;
  url?: string;
  siteName?: string;
  author?: string;
  publishedAt?: string;
  scope?: "private" | "public";
  folder?: string;
  tags?: string[];
  markdown?: string;
  images?: ClipperImageInput[];
  addToKanban?: boolean;
  linkTargetNotePath?: string;
  linkTargetSection?: string;
  openInObsidian?: boolean;
}

export interface ClipperLinkTargetOption {
  path: string;
  label: string;
  isKanban: boolean;
  sections: string[];
}

export interface ClipperContextResponse {
  vaultName: string;
  username: string;
  displayName: string;
  privateFolder: string;
  defaultPrivateFolder: string;
  inboxTargetNotePath: string;
  inboxTargetSection: string;
  inboxIsKanban: boolean;
  publicFolders: string[];
  privateFolders: string[];
  linkTargets: ClipperLinkTargetOption[];
}

export interface ClipperSaveResponse {
  ok: true;
  path: string;
  scope: "private" | "public";
  importedImages: number;
  failedImages: number;
  addedToKanban: boolean;
}

export interface ClipperBridgeDeps {
  refreshInboxRoute?: () => Promise<void>;
  app: App;
  getSettings: () => TeamCoreSettings;
  getDisplayName: (username: string) => string;
  onPublicAssetImported?: (assetPath: string) => void;
}

export function generateClipperToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function encodeClipperPairingCode(port: number, token: string, vaultName: string): string {
  const json = JSON.stringify({ port, token, vault: vaultName });
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const b64 = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  return `${CLIPPER_PAIRING_PREFIX}${b64}`;
}

export function sanitizeClipFilename(rawTitle: string): string {
  const cleaned = rawTitle
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+|\.+$/g, "");
  const limited = cleaned.slice(0, 80).trim();
  return limited || `网页剪藏-${new Date().toISOString().slice(0, 10)}`;
}

function extensionFromMimeOrName(mime?: string, filename?: string): string {
  const m = (mime ?? "").toLowerCase().split(";")[0].trim();
  if (m === "image/png") return "png";
  if (m === "image/jpeg" || m === "image/jpg") return "jpg";
  if (m === "image/gif") return "gif";
  if (m === "image/webp") return "webp";
  if (m === "image/svg+xml") return "svg";
  if (m === "image/avif") return "avif";
  if (m === "image/bmp") return "bmp";
  const extMatch = /\.([a-z0-9]{2,5})(?:[?#].*)?$/i.exec(filename ?? "");
  if (extMatch) {
    const ext = extMatch[1].toLowerCase();
    if (["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "bmp"].includes(ext)) {
      return ext === "jpeg" ? "jpg" : ext;
    }
  }
  return "png";
}

function decodeBase64ToBytes(raw: string): Uint8Array {
  const cleaned = raw.replace(/^data:[^;]+;base64,/i, "").replace(/\s+/g, "");
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function ensureFolderExists(app: App, folderPath: string): Promise<void> {
  const normalized = normalizeVaultPath(folderPath);
  if (!normalized) return;
  const parts = normalized.split("/");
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
  const candidate = value as { path?: unknown; basename?: unknown; stat?: unknown };
  return typeof candidate.path === "string" && typeof candidate.basename === "string" && typeof candidate.stat === "object";
}

function collectVaultFolders(app: App): { publicFolders: string[]; privateFolders: string[] } {
  const publicSet = new Set<string>();
  const privateSet = new Set<string>([PRIVATE_FOLDER, `${PRIVATE_FOLDER}/剪藏`]);
  const configDir = normalizeVaultPath(app.vault.configDir);

  const visit = (folder: TFolder) => {
    for (const child of folder.children) {
      if (!(child instanceof TFolder)) continue;
      const p = normalizeVaultPath(child.path);
      if (!p || p.startsWith(".") || p === "assets" || p === configDir || p.startsWith(`${configDir}/`) || p === ".trash") {
        continue;
      }
      if (isPrivatePath(p)) {
        if (p !== `${PRIVATE_FOLDER}/assets` && !p.startsWith(`${PRIVATE_FOLDER}/assets/`)) {
          privateSet.add(p);
        }
      } else {
        publicSet.add(p);
      }
      visit(child);
    }
  };

  const root = app.vault.getRoot?.();
  if (root) {
    visit(root);
  } else {
    for (const file of app.vault.getMarkdownFiles()) {
      const p = normalizeVaultPath(file.path);
      const slash = p.lastIndexOf("/");
      if (slash <= 0) continue;
      const dir = p.slice(0, slash);
      if (isPrivatePath(dir)) privateSet.add(dir);
      else if (!dir.startsWith(".") && dir !== "assets") publicSet.add(dir);
    }
  }

  return {
    publicFolders: [...publicSet].sort((a, b) => a.localeCompare(b, "zh-CN")),
    privateFolders: [...privateSet].sort((a, b) => a.localeCompare(b, "zh-CN"))
  };
}

export async function buildClipperContext(deps: ClipperBridgeDeps): Promise<ClipperContextResponse> {
  await deps.refreshInboxRoute?.();
  const settings = deps.getSettings();
  const { publicFolders, privateFolders } = collectVaultFolders(deps.app);
  const inboxTargetNotePath = resolveInboxTargetPath(settings.inboxTargetNotePath);
  let inboxIsKanban = false;
  const inboxFile = deps.app.vault.getAbstractFileByPath(inboxTargetNotePath);
  if (isVaultFile(inboxFile)) {
    const content = await deps.app.vault.read(inboxFile).catch(() => "");
    inboxIsKanban = isKanbanMarkdown(content);
  }

  // Collect universal link targets (Kanban boards first, then private notes, then public notes)
  const linkTargets: ClipperLinkTargetOption[] = [];
  const allMd = deps.app.vault.getMarkdownFiles();
  const configDir = normalizeVaultPath(deps.app.vault.configDir);
  for (const file of allMd) {
    const p = normalizeVaultPath(file.path);
    if (!p || p.startsWith(".") || p.startsWith(`${configDir}/`) || p.startsWith("assets/") || p.startsWith(`${PRIVATE_FOLDER}/assets/`)) {
      continue;
    }
    const content = await deps.app.vault.cachedRead?.(file).catch(() => "")
      ?? await deps.app.vault.read(file).catch(() => "");
    const scan = extractNoteSections(content);
    const isPrivate = isPrivatePath(p);
    // Always include Kanban boards, private notes, and inbox target; cap total list cleanly
    if (scan.isKanban || isPrivate || p === inboxTargetNotePath || linkTargets.length < 160) {
      linkTargets.push({
        path: p,
        label: p.replace(/\.md$/i, ""),
        isKanban: scan.isKanban,
        sections: scan.sections.slice(0, 30)
      });
    }
  }
  linkTargets.sort((a, b) => {
    if (a.path === inboxTargetNotePath) return -1;
    if (b.path === inboxTargetNotePath) return 1;
    if (a.isKanban !== b.isKanban) return a.isKanban ? -1 : 1;
    const aPriv = isPrivatePath(a.path);
    const bPriv = isPrivatePath(b.path);
    if (aPriv !== bPriv) return aPriv ? -1 : 1;
    return a.path.localeCompare(b.path, "zh-CN");
  });

  const username = settings.gitUsername.trim();
  return {
    vaultName: deps.app.vault.getName?.() ?? "Obsidian",
    username,
    displayName: username ? deps.getDisplayName(username) : "",
    privateFolder: PRIVATE_FOLDER,
    defaultPrivateFolder: `${PRIVATE_FOLDER}/剪藏`,
    inboxTargetNotePath,
    inboxTargetSection: (settings.inboxTargetSection ?? "").trim(),
    inboxIsKanban,
    publicFolders,
    privateFolders,
    linkTargets
  };
}

function escapeYamlString(value: string): string {
  return JSON.stringify(value);
}

function formatLocalIsoTimestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export async function handleClipperSave(
  deps: ClipperBridgeDeps,
  payload: ClipperSavePayload
): Promise<ClipperSaveResponse> {
  if (payload.addToKanban && !payload.linkTargetNotePath?.trim()) await deps.refreshInboxRoute?.();
  const settings = deps.getSettings();
  const scope: "private" | "public" = payload.scope === "public" ? "public" : "private";
  const book = payload.bookMeta;
  if (book && (typeof book.title !== "string" || !book.title.trim() ||
    typeof book.sourceUrl !== "string" || !/^https?:\/\/book\.douban\.com\/subject\/\d+\/?(?:[?#].*)?$/i.test(book.sourceUrl))) {
    throw new Error("请在豆瓣图书详情页确认书名");
  }
  const requestedLinkTarget = normalizeVaultPath(payload.linkTargetNotePath ?? "");
  const targetNotePath = requestedLinkTarget
    ? (requestedLinkTarget.toLowerCase().endsWith(".md") ? requestedLinkTarget : `${requestedLinkTarget}.md`)
    : resolveInboxTargetPath(settings.inboxTargetNotePath);
  const addLink = payload.addToKanban || requestedLinkTarget;
  if (book && scope === "private" && addLink && (!isPrivatePath(targetNotePath) || targetNotePath.split("/").includes(".."))) {
    throw new Error("私人书籍卡只能关联私人看板或笔记，请更换关联目标");
  }
  const rawFolder = book ? "书库" : normalizeVaultPath(payload.folder ?? "");
  let targetFolder: string;
  if (scope === "private") {
    if (!rawFolder) targetFolder = `${PRIVATE_FOLDER}/剪藏`;
    else targetFolder = isPrivatePath(rawFolder) ? rawFolder : `${PRIVATE_FOLDER}/${rawFolder}`;
  } else {
    if (!rawFolder || isPrivatePath(rawFolder) || rawFolder.startsWith(".") || rawFolder === "assets") {
      throw new Error("请选择有效的公共专题目录（不能为隐藏目录、assets/ 或私人笔记/）");
    }
    targetFolder = rawFolder;
  }

  const rawTitle = book ? book.title.trim().replace(/^《(.+)》$/, "$1").trim() : (payload.title ?? "").trim();
  const baseName = book ? `《${sanitizeClipFilename(rawTitle.replace(/[#^[\]]/g, " "))}》` : sanitizeClipFilename(rawTitle);
  await ensureFolderExists(deps.app, targetFolder);

  let notePath = `${targetFolder}/${baseName}.md`;
  let suffix = 2;
  while (deps.app.vault.getAbstractFileByPath(notePath) || await deps.app.vault.adapter.exists(notePath)) {
    if (book) throw new Error(`同名书籍卡已存在：${notePath}，未覆盖原书卡及电子书绑定`);
    notePath = `${targetFolder}/${baseName}-${suffix}.md`;
    suffix += 1;
  }

  let body = (payload.markdown ?? "").replace(/\r\n?/g, "\n").trim();
  const assetDir = scope === "private" ? `${PRIVATE_FOLDER}/assets` : "assets";
  let importedImages = 0;
  let failedImages = 0;
  let cover: string | undefined;

  if (Array.isArray(payload.images) && payload.images.length > 0) {
    await ensureFolderExists(deps.app, assetDir);
    for (const img of payload.images) {
      if (!img?.placeholder || !img?.base64) continue;
      if (book && (img.placeholder !== "book-cover" || cover)) continue;
      try {
        const bytes = decodeBase64ToBytes(img.base64);
        if (!bytes.byteLength || bytes.byteLength > MAX_CLIPPER_IMAGE_BYTES) {
          failedImages += 1;
          continue;
        }
        const hash = await sha256Hex(bytes);
        const ext = extensionFromMimeOrName(img.mime, img.filename);
        const assetPath = `${assetDir}/tc-sha256-${hash}.${ext}`;
        if (!(await deps.app.vault.adapter.exists(assetPath))) {
          const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
          await deps.app.vault.adapter.writeBinary(assetPath, buf);
        }
        if (scope === "public") {
          deps.onPublicAssetImported?.(assetPath);
        }
        if (book) {
          cover = `[[${assetPath}]]`;
          importedImages += 1;
          continue;
        }
        const escapedPlaceholder = img.placeholder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        body = body.replace(new RegExp(`!\\[\\[${escapedPlaceholder}\\]\\]`, "g"), `![[${assetPath}]]`);
        importedImages += 1;
      } catch {
        failedImages += 1;
      }
    }
  }

  const cleanTags = [...new Set(
    (Array.isArray(payload.tags) ? payload.tags : [])
      .map((t) => String(t).trim().replace(/^#/, ""))
      .filter(Boolean)
  )];
  if (!cleanTags.includes("剪藏")) cleanTags.push("剪藏");

  const fmLines = ["---"];
  if (book) {
    if ((book.coverUrl || failedImages) && !cover) throw new Error("封面本地化失败，未创建书籍卡，请重试");
    const list = (values?: string[]) => [...new Set((Array.isArray(values) ? values : [])
      .filter((s): s is string => typeof s === "string").map(s => s.trim()).filter(Boolean))];
    fmLines.push("type: book", `title: ${escapeYamlString(rawTitle)}`, `author: ${JSON.stringify(list(book.authors))}`,
      `category: ${JSON.stringify(list(book.categories))}`, 'status: "想读"', `source_url: ${escapeYamlString(book.sourceUrl)}`,
      `recommended_by: ${escapeYamlString(settings.gitUsername.trim())}`);
    if (cover) fmLines.push(`cover: ${escapeYamlString(cover)}`);
    if (typeof book.isbn === "string" && book.isbn.trim()) fmLines.push(`isbn: ${escapeYamlString(book.isbn.trim())}`);
    if (typeof book.rating === "number" && book.rating > 0 && book.rating <= 10) fmLines.push(`rating: ${book.rating}`);
    if (typeof book.publisher === "string" && book.publisher.trim()) fmLines.push(`publisher: ${escapeYamlString(book.publisher.trim())}`);
  } else {
    if (payload.url?.trim()) fmLines.push(`source: ${escapeYamlString(payload.url.trim())}`);
    if (payload.siteName?.trim()) fmLines.push(`site: ${escapeYamlString(payload.siteName.trim())}`);
    if (payload.author?.trim()) fmLines.push(`clip_author: ${escapeYamlString(payload.author.trim())}`);
    if (payload.publishedAt?.trim()) fmLines.push(`published_at: ${escapeYamlString(payload.publishedAt.trim())}`);
    fmLines.push(`clipped_at: ${escapeYamlString(formatLocalIsoTimestamp())}`);
  }
  fmLines.push("tags:");
  for (const tag of cleanTags) fmLines.push(`  - ${escapeYamlString(tag)}`);
  fmLines.push("---", "");

  const headingTitle = rawTitle || baseName;
  const topLines = body.split("\n").slice(0, 12);
  const hasMatchingH1 = /^#\s+/.test(body) || topLines.some((line) => {
    const m = /^#\s+(.+)$/.exec(line.trim());
    return Boolean(m && m[1].trim().toLowerCase() === headingTitle.trim().toLowerCase());
  });
  const fullMarkdown = book || hasMatchingH1
    ? `${fmLines.join("\n")}${body}\n`
    : `${fmLines.join("\n")}# ${headingTitle}\n\n${body}\n`;

  const createdFile = await deps.app.vault.create(notePath,newNoteText(notePath,fullMarkdown,currentAuthorName(settings)));

  let addedToKanban = false;
  if (addLink) {
    const targetSection = payload.linkTargetSection !== undefined
      ? payload.linkTargetSection.trim()
      : (settings.inboxTargetSection ?? "").trim();
    const linkTarget = notePath.replace(/\.md$/i, "");
    const itemText = `[[${linkTarget}|${headingTitle}]]`;
    const inboxItem = {
      id: `clip-${Date.now()}`,
      text: itemText,
      tags: cleanTags.slice(0, 6),
      source: "clipper",
      createdAt: new Date().toISOString()
    };
    const targetFile = deps.app.vault.getAbstractFileByPath(targetNotePath);
    if (isVaultFile(targetFile)) {
      await deps.app.vault.process(targetFile, current => {
        if (targetFile.path !== targetNotePath) throw new Error("剪藏目标已移动，未添加链接");
        return insertInboxItemsIntoMarkdown(current, [inboxItem], targetSection);
      });
      addedToKanban = true;
    }
  }

  if (payload.openInObsidian !== false && isVaultFile(createdFile)) {
    const leaf = deps.app.workspace?.getLeaf?.(false);
    if (leaf) await leaf.openFile(createdFile).catch(() => {});
  }

  try {
    const imgSummary = importedImages > 0 ? `（含 ${importedImages} 张本地图）` : "";
    new Notice(`已剪藏到 ${notePath}${imgSummary}`);
  } catch {
    // Notice may be mocked/absent in headless unit tests.
  }

  return {
    ok: true,
    path: notePath,
    scope,
    importedImages,
    failedImages,
    addedToKanban
  };
}
