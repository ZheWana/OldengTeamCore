import { getFrontMatterInfo, parseYaml, type App, type TFile } from "obsidian";
import { isImageAttachmentPath, isManagedPath, isPrivatePath, isTrashPath, normalizeVaultPath } from "./vault";
import { progressPercent, type ReadingState } from "./reading-state";

export const BOOK_STATUSES = ["想读", "在读", "已读"] as const;
export type BookStatus = typeof BOOK_STATUSES[number];

export interface BookCard {
  path: string;
  title: string;
  authors: string[];
  categories: string[];
  status?: BookStatus;
  cover?: string;
  ebook?: string;
  sourceUrl?: string;
  recommendedBy?: string;
  rating?: number;
  publicAnnotations: number;
  privateAnnotations: number;
  articles: number;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function list(value: unknown): string[] {
  return [...new Set((Array.isArray(value) ? value : [value]).map(text).filter(Boolean))];
}

export function webUrl(value: unknown): string | undefined {
  const url = text(value);
  if (!/^https?:\/\//i.test(url)) return;
  try { return new URL(url).href; } catch { return; }
}

export function linkPath(value: string): string {
  const target = value.replace(/^!?\[\[(.*)\]\]$/, "$1").split(/[|#]/, 1)[0].trim();
  try { return decodeURIComponent(target); } catch { return target; }
}

type ResolveLink = (target: string, source: string) => string | undefined;

export function bookAsset(value: unknown, source: string, kind: "cover" | "ebook", resolve?: ResolveLink): string | undefined {
  const raw = text(value);
  const url = kind === "cover" ? webUrl(raw) : undefined;
  if (url) return url;
  const target = linkPath(raw).replace(/\\/g, "/");
  if (!target || target.includes(":") || target.startsWith("//")) return;
  const local = /^\.\.?\//.test(target) ? source.slice(0, source.lastIndexOf("/") + 1) + target : target;
  const path = normalizeVaultPath(resolve?.(target, source) ?? local);
  if (!path || path.startsWith(".") || isTrashPath(path) || (!isPrivatePath(source) && isPrivatePath(path))) return;
  const valid = kind === "ebook" ? /\.(pdf|epub)$/i.test(path) : isImageAttachmentPath(path);
  return valid ? path : undefined;
}

export function parseBookCard(path: string, frontmatter: unknown, resolve?: ResolveLink): BookCard | undefined {
  if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter)) return;
  const fm = frontmatter as Record<string, unknown>;
  if (text(fm.type) !== "book") return;
  const filename = path.split("/").pop()?.replace(/\.md$/i, "") ?? "";
  const rating = typeof fm.rating === "number" ? fm.rating : Number(text(fm.rating));
  return {
    path,
    title: text(fm.title) || filename.replace(/^《(.+)》$/, "$1"),
    authors: list(fm.author), categories: list(fm.category),
    status: BOOK_STATUSES.find((status) => status === text(fm.status)),
    cover: bookAsset(fm.cover, path, "cover", resolve),
    ebook: bookAsset(fm.ebook, path, "ebook", resolve),
    sourceUrl: webUrl(fm.source_url),
    ...(rating > 0 && rating <= 10 ? {rating} : {}),
    recommendedBy: text(fm.recommended_by) || text(fm.creator) || undefined,
    publicAnnotations: 0, privateAnnotations: 0, articles: 0
  };
}

export function linkedBookProgress(card: BookCard | undefined, reading: Pick<ReadingState, "get">) {
  if (!card?.ebook) return;
  const percent = progressPercent(reading.get(card.ebook));
  return percent === undefined ? undefined : { percent, label: `📖 ${percent}%` };
}

/** An ebook property is a binding, not a request to read a potentially large file.
 * Use the same content snapshot for the property and body, even before indexing. */
export function metadataOnlyEbook(content: string, path: string, resolve: ResolveLink, references: (text: string) => string[]): string | undefined {
  if (!content.includes("ebook")) return;
  const info = getFrontMatterInfo(content);
  if (!info.exists) return;
  let fm: unknown;
  try { fm = parseYaml(info.frontmatter) as unknown; } catch { return; }
  const ebook = parseBookCard(path, fm, resolve)?.ebook;
  return ebook && !references(content.slice(info.contentStart)).includes(ebook) ? ebook : undefined;
}

/** A cache-only snapshot. Resolve each source once, not once per book. */
export function buildBookIndex(app: Pick<App, "vault" | "metadataCache">): BookCard[] {
  const { vault, metadataCache: cache } = app;
  const resolve: ResolveLink = (target, source) => cache.getFirstLinkpathDest(target, source)?.path;
  const cards = new Map<string, BookCard>();
  const notes: { file: TFile; annotation: boolean; links: string[] }[] = [];
  for (const file of vault.getMarkdownFiles()) {
    if (!isPrivatePath(file.path) && !isManagedPath(file.path, vault.configDir)) continue;
    const fm = cache.getFileCache(file)?.frontmatter;
    if (fm?.type === "reading-ledger" || file.path === "私人笔记/阅读记录.md") continue;
    const card = parseBookCard(file.path, fm, resolve);
    if (card) cards.set(file.path, card);
    else notes.push({ file, annotation: text(fm?.type) === "book-annotation", links: list(fm?.book) });
  }
  for (const { file, annotation, links } of notes) {
    const privateNote = isPrivatePath(file.path);
    const targets = new Set<string>();
    for (const link of links) {
      const target = linkPath(link);
      if (!target) continue;
      const path = resolve(target, file.path) ?? target.replace(/\.md$/i, "") + ".md";
      targets.add(path);
    }
    // A backlink counts once per public article, even with repeated inline
    // references or an explicit book property pointing to the same card.
    if (!annotation) for (const path of Object.keys(cache.resolvedLinks[file.path] ?? {})) targets.add(path);
    for (const path of targets) {
      const card = cards.get(path);
      if (!card) continue;
      if (!annotation && privateNote !== isPrivatePath(path)) continue;
      if (!annotation) card.articles++;
      else if (privateNote) card.privateAnnotations++;
      else card.publicAnnotations++;
    }
  }
  return [...cards.values()].sort((a, b) => a.title.localeCompare(b.title, "zh-CN"));
}
