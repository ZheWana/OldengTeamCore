import { getFrontMatterInfo, parseYaml, type App, type TFile } from "obsidian";
import { newNoteText } from './file-authors';
import { assetPathForHash, isManagedPath, isPrivatePath, PRIVATE_CLIPS } from "./vault";
import { sha256Hex } from "./crypto";
import { parseBookCard } from "./book-index";

export const colors = ["yellow", "green", "blue", "pink"] as const;
type Color = typeof colors[number];
type Scope = "private" | "public";
export interface AnnotationBook { path: string; title: string; ebook: string }
export type BookRef = Pick<AnnotationBook, "path" | "title">;
export type PdfRect = [number, number, number, number];
export type PdfLocation = { kind: "pdf-text"; page: number; rects: PdfRect[] } | { kind: "pdf-rect"; page: number; rect: PdfRect };
export interface EpubLocation { kind?: undefined; spine: number; start: number; end: number }
type Location = EpubLocation | PdfLocation;
export type Excerpt = Location & { chapter: string; quote: string };
export type Annotation = Excerpt & { id: string; color: Color; created: string; thought: string; clip?: string };
export interface Source { path: string; author: string; scope: Scope }
export type Note = Annotation & Source;
export interface Collection { sources: Source[]; notes: Note[] }
type Block = Annotation & { from: number; marker: number; body: number; to: number; after: number };
const finish = "<!-- team-core-end -->";

function validRect(value: unknown): value is PdfRect {
  if (!Array.isArray(value) || value.length !== 4 || !value.every(Number.isFinite)) return false;
  const [x,y,w,h] = value as PdfRect;
  return x >= 0 && y >= 0 && w > 0 && h > 0 && x+w <= 1 && y+h <= 1;
}

function location(loc: Partial<Location>): Location | undefined {
  if (loc.kind === undefined) {
    const {spine,start,end} = loc as Partial<EpubLocation>;
    if (typeof spine === "number" && typeof start === "number" && typeof end === "number" &&
      [spine,start,end].every(Number.isSafeInteger) && spine >= 0 && start >= 0 && end > start) return {spine,start,end};
  } else {
    const {page} = loc;
    if (!page || !Number.isSafeInteger(page) || page < 1) return;
    if (loc.kind === "pdf-rect" && validRect(loc.rect)) return {kind:loc.kind,page,rect:loc.rect};
    if (loc.kind === "pdf-text" && Array.isArray(loc.rects) && loc.rects.length && loc.rects.every(validRect)) return {kind:loc.kind,page,rects:loc.rects};
  }
  return;
}

export function pdfRects(note: PdfLocation): PdfRect[] { return note.kind === "pdf-text" ? note.rects : [note.rect]; }

export function groupNotes(notes: Note[], author: string, team: boolean, thoughtsOnly: boolean, pdf: boolean): Map<number,Note[]> {
  const groups = new Map<number,Note[]>();
  const visible = notes.filter(n=>Boolean(n.kind)===pdf && ((author && n.author===author) || (team && n.scope==="public")) && (!thoughtsOnly || n.thought.trim()));
  for (const note of visible.sort(compareNotes)) {
    const index = note.kind ? note.page : note.spine;
    const group = groups.get(index);
    if (group) group.push(note);
    else groups.set(index,[note]);
  }
  return groups;
}

// Group by source position, never by quote alone: repeated sentences on one page
// must not share a thread. PDF coordinates may differ slightly across devices.
export function threadKey(note: Note): string {
  if (!note.kind) return `${note.spine}:${note.start}:${note.end}`;
  const [x,y] = pdfRects(note)[0];
  return `${note.kind}:${note.page}:${Math.round(x*100)}:${Math.round(y*100)}:${note.quote}`;
}

export function peerThreads(notes: Note[], author: string): Map<string,Note[]> {
  const threads = new Map<string,Note[]>();
  for (const note of notes) {
    if (note.scope!=="public" || (author && note.author===author) || !note.thought.trim()) continue;
    const key = threadKey(note);
    const thread = threads.get(key);
    if (thread) thread.push(note);
    else threads.set(key,[note]);
  }
  return threads;
}

function compareNotes(a: Location, b: Location): number {
  if (a.kind && b.kind) {
    const [x,y] = pdfRects(a)[0], [u,v] = pdfRects(b)[0];
    return a.page-b.page || y-v || x-u;
  }
  if (!a.kind && !b.kind) return a.spine-b.spine || a.start-b.start;
  return a.kind ? 1 : -1;
}

/** Bound edits by source offsets. New records have a closing delimiter so that
 * handwritten paragraphs after a record are never swallowed by later edits. */
export function parseAnnotations(text: string): Block[] {
  const lines = text.split("\n");
  const offsets: number[] = [0];
  for (const line of lines) offsets.push(offsets[offsets.length - 1] + line.length + 1);
  const result: Block[] = [];
  let chapter = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (/^##\s/.test(line)) chapter = line.slice(2).trim();
    const match = /^<!--\s*team-core-loc:\s*(\{.*\})\s*-->$/.exec(line);
    if (!match) continue;
    let loc: Partial<Annotation>;
    try { loc = JSON.parse(match[1]) as Partial<Annotation>; } catch { continue; }
    const { id, color, created } = loc;
    const anchor = location(loc);
    if (typeof id !== "string" || !id.trim() || !anchor) continue;
    let first = i;
    while (first > 0 && /^\s*>/.test(lines[first-1])) first--;
    const quote = lines.slice(first, i).map(s => s.replace(/^\s*> ?/, "").replace(/\r$/, "")).join("\n");
    if (!quote.trim()) continue;
    let stop = i + 1;
    while (stop < lines.length && !/^(?:#{1,6}\s|>|<!--\s*team-core-(?:end|loc:))/.test(lines[stop].trim())) stop++;
    const closed = lines[stop]?.trim() === finish;
    if (!closed) {
      // Legacy blocks have no terminator: only claim the adjacent comment paragraph.
      const blank = lines.slice(i + 1, stop).findIndex(s => !s.trim());
      if (blank >= 0) stop = i + 1 + blank;
    }
    const at = (n: number) => Math.min(offsets[n], text.length);
    const clip = anchor.kind === "pdf-rect" ? /^!\[\[((?:私人笔记\/读书批注\/assets\/|assets\/tc-sha256-)[a-f0-9]{64}\.png)\]\]$/.exec(lines[i+1]?.trim() ?? "")?.[1] : undefined;
    const body = at(i+(clip ? 2 : 1)), to = at(stop), after = closed ? at(stop+1) : to;
    const thought = text.slice(body, to).trim().replace(/\r\n/g, "\n").replace(/^\\(?=[ \t]*(?:[>#\\]|<!--))/gm, "");
    const from = first && /^##\s/.test(lines[first-1]) ? at(first-1) : at(first);
    result.push({ id, ...anchor, ...(clip ? {clip} : {}), chapter:anchor.kind ? `第 ${anchor.page} 页` : chapter, quote, thought, from, marker:at(i), body, to, after,
      color: color && colors.includes(color) ? color : "yellow", created: typeof created === "string" ? created : "" });
  }
  return result;
}

function comment(thought: string, nl: string): string {
  const value = thought.trim().replace(/^(?=[ \t]*(?:[>#\\]|<!--))/gm, "\\").replace(/\r?\n/g, nl);
  return value ? value + nl : "";
}

export function appendAnnotation(text: string, note: Annotation): string {
  const anchor = location(note);
  if (!anchor || !note.quote.trim()) throw new Error("请选择有效的正文或区域");
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const {id, color, created} = note;
  const quote = note.quote.split(/\r?\n/).map(line => `> ${line}`).join(nl);
  const title = anchor.kind ? `第 ${anchor.page} 页` : note.chapter.replace(/[\r\n]+/g, " ") || `第 ${anchor.spine+1} 章`;
  return text + (text.endsWith("\n") ? nl : nl+nl) + `## ${title}${nl}${quote}${nl}` +
    `<!-- team-core-loc: ${JSON.stringify({id, ...anchor, color, created})} -->${nl}` + (note.clip ? `![[${note.clip}]]${nl}` : "") + comment(note.thought, nl) + finish + nl;
}

export function changeAnnotation(text: string, original: Annotation, thought: string | null): string {
  const matches = parseAnnotations(text).filter(n => n.id === original.id);
  const block = matches[0];
  if (matches.length !== 1 || block.thought !== original.thought || block.quote !== original.quote) throw new Error("批注已发生变化，请刷新后重试");
  if (thought === null) {
    const sharedHeading = /^\s*>/.test(text.slice(block.after));
    const from = sharedHeading && text.startsWith("##",block.from) ? text.indexOf("\n",block.from)+1 : block.from;
    return text.slice(0, from) + text.slice(block.after);
  }
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const prefix = text.slice(0, block.body);
  return prefix + (prefix.endsWith("\n") ? "" : nl) + comment(thought, nl) + finish + nl + text.slice(block.after);
}

export function annotationPath(title: string, author: string, scope: Scope): string {
  const folder = scope === "private" ? "私人笔记/读书批注" : "书库/批注";
  const clean = (s: string) => s.trim().replace(/[\\/:*?"<>|#^[\]\r\n]/g, "_").replace(/[. ]+$/, "_");
  if (!author.trim()) throw new Error("请先配置 Git 用户名");
  return `${folder}/《${clean(title)}》- ${clean(author)}.md`;
}

export function annotationDraft(notes: Note[], author: string): string {
  if (!author.trim()) throw new Error("请先配置 Git 用户名");
  const mine = notes.filter(n => n.author === author).sort(compareNotes);
  if (!mine.length) throw new Error("这本书还没有你的批注");
  const blocks: string[] = [];
  let group = "";
  for (const note of mine) {
    const key = note.kind ? `page:${note.page}` : `chapter:${note.spine}`;
    if (group !== key) {
      group = key;
      blocks.push(`## ${note.kind ? `第 ${note.page} 页` : note.chapter || `第 ${note.spine+1} 章`}`);
    }
    blocks.push(note.quote.split(/\r?\n/).map(line => `> ${line}`).join("\n"));
    if (note.thought.trim()) blocks.push(note.thought.trim());
  }
  return blocks.join("\n\n") + "\n";
}

function metadata(text: string): Record<string, unknown> | undefined {
  try {
    const info = getFrontMatterInfo(text);
    if (info.exists) return parseYaml(info.frontmatter) as Record<string, unknown>;
  } catch { /* Ignore malformed user-edited frontmatter. */ }
  return;
}

export class BookAnnotations {
  constructor(private app: App, private username: () => string, private staged: () => Promise<void> = async()=>{}, private noteAuthor = username) {}
  get author(): string { return this.username().trim(); }

  private cardPath(path: string, fm?: Record<string, unknown>): string | undefined {
    if (fm?.type !== "book-annotation" || typeof fm.book !== "string") return;
    const target = fm.book.trim().replace(/^\[\[(.*)\]\]$/, "$1").split(/[|#]/)[0].trim();
    if (!target) return;
    return this.app.metadataCache.getFirstLinkpathDest(target, path)?.path ?? `${target.replace(/\.md$/i, "")}.md`;
  }

  book(path: string): AnnotationBook | undefined {
    const {vault, metadataCache: cache} = this.app;
    const file = vault.getFileByPath(path);
    if (!file || (!isManagedPath(path, vault.configDir) && !path.startsWith("私人笔记/书库/"))) return;
    const card = parseBookCard(path, cache.getFileCache(file)?.frontmatter, (target, source) => cache.getFirstLinkpathDest(target, source)?.path);
    if (card?.ebook) return {path, title: card.title, ebook: card.ebook};
    return;
  }

  atCursor(file: TFile, text: string, offset: number) {
    const path = this.cardPath(file.path, metadata(text));
    const book = path && this.book(path);
    const note = parseAnnotations(text).find(n => offset >= n.from && (offset < n.after || (offset === n.after && offset === text.length)));
    if (!book || !note) throw new Error("请将光标放在有关联电子书的批注段落内");
    if (Boolean(note.kind) !== /\.pdf$/i.test(book.ebook)) throw new Error("批注与当前电子书格式不匹配");
    return {book, note};
  }

  private source(book: BookRef, file: TFile, fm?: Record<string, unknown>): Source | undefined {
    if (this.cardPath(file.path, fm) !== book.path) return;
    const scope = isPrivatePath(file.path) ? "private" : "public";
    if (scope === "public" && (isPrivatePath(book.path) || !isManagedPath(file.path, this.app.vault.configDir))) return;
    const author = typeof fm?.author === "string" ? fm.author.trim() : "";
    if (scope === "private" && (!author || author !== this.author)) return;
    return {path: file.path, author, scope};
  }

  // Obsidian may leave links untouched when automatic link updates are off.
  // Capture ownership before the rename, when even short links still resolve.
  privateReferences(book:BookRef):TFile[] {
    const {vault,metadataCache}=this.app;
    return vault.getMarkdownFiles().filter(file=>isPrivatePath(file.path) &&
      this.source(book,file,metadataCache.getFileCache(file)?.frontmatter)?.scope==="private");
  }

  async retargetPrivate(files:TFile[],from:string,to:string):Promise<void> {
    // A stale full path can still resolve by basename. Compare the actual
    // link, otherwise a later same-name book can silently steal this note.
    const oldTarget=(value:unknown)=>typeof value==="string" &&
      value.trim().replace(/^\[\[(.*)\]\]$/,"$1").split(/[|#]/)[0].trim().replace(/\.md$/i,"")===from.replace(/\.md$/i,"");
    for (const file of files) {
      if (!isPrivatePath(file.path)) continue;
      const current=metadata(await this.app.vault.read(file));
      if (!oldTarget(current?.book) && this.cardPath(file.path,current)!==from) continue;
      await this.app.fileManager.processFrontMatter(file,(fm:Record<string,unknown>)=>{
        if (fm.type!=="book-annotation" || fm.author!==this.author || !isPrivatePath(file.path)) return;
        if (oldTarget(fm.book) || this.cardPath(file.path,fm)===from) {
          const suffix=typeof fm.book==="string" ? /([|#].*?)\]\]$/.exec(fm.book.trim())?.[1]??"" : "";
          fm.book=`[[${to.replace(/\.md$/i,"")}${suffix}]]`;
        }
      });
    }
  }

  async collect(book: BookRef): Promise<Collection> {
    const { vault, metadataCache } = this.app;
    const sources: Source[] = [], notes: Note[] = [];
    const expected = new Set(this.author ? [annotationPath(book.title,this.author,"public"), annotationPath(book.title,this.author,"private")] : []);
    for (const file of vault.getMarkdownFiles()) {
      if (!expected.has(file.path) && !this.source(book, file, metadataCache.getFileCache(file)?.frontmatter)) continue;
      const text = await vault.cachedRead(file);
      const source = this.source(book, file, metadata(text));
      if (!source) continue;
      sources.push(source);
      for (const entry of parseAnnotations(text)) notes.push({...entry, ...source});
    }
    notes.sort(compareNotes);
    return {sources, notes};
  }

  private verify(book: AnnotationBook, file: TFile, source: Source, text: string): void {
    const actual = this.source(book, file, metadata(text));
    if (!this.author || this.book(book.path)?.ebook !== book.ebook || actual?.author !== this.author || source.author !== this.author ||
      actual.path !== source.path || actual.scope !== source.scope) throw new Error("书籍或批注归属已变更，无法操作");
  }

  private async prepare(path: string): Promise<void> {
    const {vault} = this.app;
    const dir = path.slice(0,path.lastIndexOf("/"));
    if (!vault.getFolderByPath(dir)) await vault.createFolder(dir);
    if (vault.getAbstractFileByPath(path) || await vault.adapter.exists(path)) throw new Error("目标已有同名文件，请先处理冲突");
  }

  async add(book: AnnotationBook, excerpt: Excerpt, color: Color, thought = "", image?: Blob, expectedShared?:boolean): Promise<void> {
    const author = this.author;
    const path = annotationPath(book.title, author, "private");
    const mine = (await this.collect(book)).sources.filter(source => source.author === author);
    const source = mine.find(n => n.scope === "public") ?? mine[0];
    if (expectedShared!==undefined && expectedShared!==(source?.scope==="public")) throw new Error("批注的共享范围已变更，请重新打开编辑器确认");
    const note: Annotation = {...excerpt, id: crypto.randomUUID(), created: new Date().toISOString(), color, thought};
    if (source?.scope === "public" && thought.includes("私人笔记/")) throw new Error("公共批注不能引用私人笔记");
    if (image && excerpt.kind === "pdf-rect") {
      const bytes = await image.arrayBuffer();
      const hash = await sha256Hex(bytes);
      const {vault} = this.app;
      if (source) {
        const file = vault.getFileByPath(source.path);
        if (!file) throw new Error("批注已移动");
        this.verify(book,file,source,await vault.read(file));
      }
      note.clip = source?.scope === "public" ? assetPathForHash(hash,"png") : `${PRIVATE_CLIPS}${hash}.png`;
      if (!await vault.adapter.exists(note.clip)) {
        await this.prepare(note.clip);
        await vault.createBinary(note.clip,bytes);
      } else if (await sha256Hex(await vault.adapter.readBinary(note.clip)) !== hash) throw new Error("截图内容校验失败");
    }
    if (source) {
      await this.mutate(book, source, text => appendAnnotation(text, note));
      return;
    }
    await this.prepare(path);
    if (this.author !== author || this.book(book.path)?.ebook !== book.ebook) throw new Error("书籍或用户已变更");
    const link = `[[${book.path.replace(/\.md$/i, "")}]]`;
    const header = `---\ntype: book-annotation\nbook: ${JSON.stringify(link)}\nauthor: ${JSON.stringify(author)}\n---\n`;
    await this.app.vault.create(path, newNoteText(path,appendAnnotation(header, note),this.noteAuthor()));
  }

  private async mutate(book: AnnotationBook, source: Source, fn: (text: string) => string): Promise<void> {
    const file = this.app.vault.getFileByPath(source.path);
    if (!file) throw new Error("批注已移动");
    await this.app.vault.process(file, text => { this.verify(book,file,source,text); return fn(text); });
  }

  edit(book: AnnotationBook, note: Note, thought: string | null): Promise<void> {
    if (note.scope === "public" && thought?.includes("私人笔记/")) return Promise.reject(new Error("公共批注不能引用私人笔记"));
    return this.mutate(book, note, text => changeAnnotation(text, note, thought));
  }

  ownSource(book: BookRef): Source | undefined {
    const author = this.author;
    if (!author) return;
    const { vault, metadataCache } = this.app;
    for (const scope of ["public", "private"] as const) {
      const file = vault.getFileByPath(annotationPath(book.title, author, scope));
      if (!file) continue;
      const src = this.source(book, file, metadataCache.getFileCache(file)?.frontmatter);
      if (src && src.author === author) return src;
    }
    for (const file of vault.getMarkdownFiles()) {
      const src = this.source(book, file, metadataCache.getFileCache(file)?.frontmatter);
      if (src && src.author === author) return src;
    }
    return;
  }

  annotationInfo(file: TFile): { bookPath: string; source: Source } | undefined {
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    const bookPath = this.cardPath(file.path, fm);
    if (!bookPath) return;
    const scope = isPrivatePath(file.path) ? "private" : "public";
    if (scope === "public" && !isManagedPath(file.path, this.app.vault.configDir)) return;
    const author = typeof fm?.author === "string" ? fm.author.trim() : "";
    return { bookPath, source: { path: file.path, author, scope } };
  }

  async toggle(book: AnnotationBook, source: Source): Promise<void> {
    if (isPrivatePath(book.path)) throw new Error("请先将书卡共享到公共书架");
    const destination = annotationPath(book.title, this.author, source.scope === "public" ? "private" : "public");
    const file = this.app.vault.getFileByPath(source.path);
    if (!file || !this.author || source.author !== this.author) throw new Error("只能移动自己的批注");
    await this.prepare(destination);
    const text = await this.app.vault.read(file);
    this.verify(book, file, source, text);
    if (source.scope === "private" && text.replace(/^!\[\[私人笔记\/读书批注\/assets\/[a-f0-9]{64}\.png\]\]\s*$/gm,"").includes("私人笔记/")) throw new Error("请先移除批注中的其他私人链接");
    await this.app.fileManager.renameFile(file, destination);
    await this.staged();
    if (file.path !== destination) throw new Error("批注迁移失败，请检查附件");
  }
}
