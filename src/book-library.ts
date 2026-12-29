import { createSHA256 } from "hash-wasm";
import { readMinutes } from "./reader-tools";
import { annotationDraft, BookAnnotations, type AnnotationBook, type Source } from "./book-annotations";
import { BookLookup } from "./book-lookup";
import { Notice, type App, type TFile, type Vault } from "obsidian";
import { newNoteText } from './file-authors';
import { bookAsset, parseBookCard, webUrl, type BookStatus, type BookCard } from "./book-index";
import { RecentBooks } from "./recent-books";
import { safeBookTitle } from "./book-title";
import { isReaderBook, pdfLink } from "./standalone-pdf";
import { EpubBook } from "./epub-reader";
import { validatePdf } from "./pdf-reader";
import { removeBook } from "./book-removal";
import { requestConfirmation } from "./confirm";
import { pastedImageTargetPath, createVaultAdapter, isImageAttachmentPath, isManagedPath, isPrivatePath, normalizeVaultPath, VAULT_TRANSFER_CHUNK_SIZE } from "./vault";
import type { ReadingState } from "./reading-state";
import { readingDocument, readingKeys } from "./reading-markdown";
import type { ExternalBook } from "./external-pdf";
import type { DownloadProgress } from "./attachment-transfer-machine";

export interface BookInput {
  title: string;
  author: string;
  category: string;
  sourceUrl?: string;
  isbn?: string;
  rating?: string;
  publisher?: string;
  pubdate?: string;
  pages?: string;
  summary?: string;
  shared?: boolean;
  status?: BookStatus;
  ebook?: File;
  cover?: File;
}

function notePath(vault: Vault, folder: string, name: string, personal: boolean): string {
  const parts = [...(folder.trim() ? folder.trim().replace(/\\/g, "/").split("/") : []), name.trim()];
  if (parts.some((part) => !part || part.startsWith(".") || /[\\/:*?"<>|#^[\]\r\n]|[. ]$/.test(part))) {
    throw new Error("请使用有效的笔记标题与相对目录，不能含有特殊字符或隐藏目录");
  }
  const path = normalizeVaultPath(`${parts.join("/")}.md`);
  if (personal ? !path.startsWith("私人笔记/书库/") : !isManagedPath(path, vault.configDir) || /^(assets|私人笔记)\//i.test(path)) throw new Error(personal ? "请选择私人书库目录" : "请选择公共笔记目录");
  if (vault.getAbstractFileByPath(path)) throw new Error(`笔记已存在：${path}`);
  return path;
}

async function createNote(vault: Vault, path: string, properties: Record<string, string | string[] | number>, author:string, body = ""): Promise<TFile> {
  const parent = path.slice(0, path.lastIndexOf("/") + 1).replace(/\/$/, "");
  if (parent && !vault.getFolderByPath(parent)) await vault.createFolder(parent);
  const yaml = Object.entries(properties).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join("\n");
  return vault.create(path, newNoteText(path,`---\n${yaml}\n---\n${body}`,author));
}

export async function validateFile(file: File, kind: "cover" | "ebook"): Promise<void> {
  if (!file.size) throw new Error("请选择非空文件");
  if (kind === "cover" && !isImageAttachmentPath(file.name)) throw new Error("请选择封面图片");
  if (kind !== "ebook") return;
  if (!/\.(epub|pdf)$/i.test(file.name)) throw new Error("请选择 EPUB 或 PDF 文件");
  const pdf = /\.pdf$/i.test(file.name);
  const header = new Uint8Array(await file.slice(0, 5).arrayBuffer());
  if (!String.fromCharCode(...header).startsWith(pdf ? "%PDF-" : "PK\x03\x04")) {
    throw new Error(`文件不是有效的 ${pdf ? "PDF" : "EPUB"}，请检查文件是否损坏或扩展名是否正确`);
  }
  if (pdf) return validatePdf(file);
  try {
    await EpubBook.open({size:file.size,read:async(start,length)=>new Uint8Array(await file.slice(start,start+length).arrayBuffer())});
  } catch(error) {
    throw new Error(`不是有效的 EPUB：${error instanceof Error ? error.message : "缺少电子书目录"}`);
  }
}

/** Stage outside the public assets tree. A partial file must never enter sync. */
async function importAsset(vault: Vault, file: File | ExternalBook, card: string): Promise<string> {
  const storage = createVaultAdapter(vault.adapter);
  const temp = `${vault.configDir}/plugins/team-core/.imports/${crypto.randomUUID()}.part`;
  const hasher = await createSHA256();
  hasher.init();
  try {
    for (let offset = 0; offset < file.size; offset += VAULT_TRANSFER_CHUNK_SIZE) {
      const chunk = "slice" in file ? await file.slice(offset, offset + VAULT_TRANSFER_CHUNK_SIZE).arrayBuffer()
        : (await file.read(offset, Math.min(file.size-offset,VAULT_TRANSFER_CHUNK_SIZE))).buffer as ArrayBuffer;
      hasher.update(new Uint8Array(chunk));
      if (offset === 0) {
        await storage.write(temp, chunk);
        // A mobile provider can acknowledge a new file before storing its bytes.
        // Replay only the first chunk, and only to our private staging file.
        if ((await storage.stat(temp))?.size !== chunk.byteLength) await storage.write(temp, chunk);
      } else await storage.append(temp, chunk);
    }
    if ("checkUnchanged" in file) await file.checkUnchanged();
    const size = (await storage.stat(temp))?.size;
    if (size !== file.size) throw new Error(`附件写入不完整，请重试（${size ?? "未知"}/${file.size} 字节）`);
    const hash = hasher.digest("hex");
    const path = pastedImageTargetPath(hash, "name" in file ? file.name.split(".").pop() ?? "" : file.format,card);
    const existing = await storage.stat(path);
    if (existing) {
      if (existing.type !== "file" || existing.size !== file.size) throw new Error(`哈希附件路径已被占用：${path}`);
      // Check the existing object without loading a second book into memory.
      const response = await window.fetch(vault.adapter.getResourcePath(path), { cache: "no-store" });
      if (!response.ok || !response.body) throw new Error(`无法校验已有附件：${path}`);
      const reader = response.body.getReader();
      hasher.init();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        hasher.update(value);
      }
      if (hasher.digest("hex") !== hash) throw new Error(`已有附件内容不一致：${path}`);
    } else {
      await storage.mkdir(path.slice(0,path.lastIndexOf("/")));
      await storage.rename(temp, path);
    }
    return path;
  } finally {
    if (await storage.exists(temp)) await storage.remove(temp);
  }
}

export class BookLibrary {
  readonly recent:RecentBooks;
  readonly lookup = new BookLookup();
  readonly annotations: BookAnnotations;
  private readonly moveListeners = new Set<(from: AnnotationBook, to: AnnotationBook) => void>();
  private readonly bindingListeners = new Set<(card:string,previous:string,next:string)=>Promise<void>>();

  onBindingChange(listener:(card:string,previous:string,next:string)=>Promise<void>):()=>void {
    this.bindingListeners.add(listener);
    return ()=>this.bindingListeners.delete(listener);
  }

  onBookMove(listener: (from: AnnotationBook, to: AnnotationBook) => void): () => void {
    this.moveListeners.add(listener);
    return () => this.moveListeners.delete(listener);
  }
  constructor(private readonly app: App, private readonly username: () => string,
    readonly ensureAsset: (path: string, signal?: AbortSignal, cover?: boolean, onProgress?: DownloadProgress) => Promise<void>, private staged: () => Promise<void>, readonly reading: ReadingState,
    readonly manageAsset?: (path: string) => void, private readonly noteAuthor = username) {
    this.annotations = new BookAnnotations(app, username, staged, noteAuthor);
    this.recent=new RecentBooks(app.vault.adapter);
  }

  async remove(book:BookCard,cleanup:boolean,closeReaders:()=>Promise<void>):Promise<void> {
    this.card(book.path);
    await removeBook(this.app,book,cleanup,async()=>{
      await closeReaders();
      if (book.ebook) this.recent.invalidate(book.ebook);
    });
  }

  findBookCard(path: string): AnnotationBook | undefined {
    const { vault, metadataCache } = this.app;
    for (const file of vault.getMarkdownFiles()) {
      if (metadataCache.getFileCache(file)?.frontmatter?.type !== "book") continue;
      const book = this.annotations.book(file.path);
      if (book?.ebook === path) return book;
    }
    return;
  }

  async collectBook(path: string): Promise<AnnotationBook> {
    const { vault } = this.app;
    const file = vault.getFileByPath(path);
    if (!file || !isReaderBook(path, vault.configDir)) throw new Error("未找到原电子书，请重新打开");
    const existing = this.findBookCard(path);
    if (existing) return existing;
    const title = safeBookTitle(file.basename);
    const card = await this.create({ title, author: "", category: "", shared: !isPrivatePath(path) }, file);
    return { path: card.path, title, ebook: path };
  }

  async collectExternalBook(name:string,source:ExternalBook):Promise<AnnotationBook> {
    await source.checkUnchanged();
    const base = safeBookTitle(name.replace(/\.(epub|pdf)$/i,"").replace(/^《(.+)》$/,"$1"));
    const ebook = await importAsset(this.app.vault,source,"私人笔记/书库/");
    const existing = this.findBookCard(ebook);
    if (existing) return existing;
    let title=base;
    for (let n=2;this.app.vault.getAbstractFileByPath(`私人笔记/书库/《${title}》.md`);n++) {
      title=safeBookTitle(`${n} · ${base}`);
    }
    const card = await this.create({title,author:"",category:"",shared:false},{path:ebook});
    return {path:card.path,title,ebook};
  }

  async create(input: BookInput, existingBook?: Pick<TFile,"path">): Promise<TFile> {
    const raw = input.title.trim().replace(/^《(.+)》$/, "$1").trim();
    if (!raw) throw new Error("请输入书名");
    const title=safeBookTitle(raw);
    const path = notePath(this.app.vault, input.shared ? "书库" : "私人笔记/书库", `《${title}》`, !input.shared);
    if (input.ebook) await validateFile(input.ebook, "ebook");
    if (input.cover) await validateFile(input.cover, "cover");
    const fm: Record<string, string | string[] | number> = { type: "book", title };
    for (const key of ["publisher","pubdate","pages","summary"] as const) {
      const value = input[key]?.trim();
      if (value) fm[key] = value;
    }
    if (input.rating?.trim()) {
      const rating = Number(input.rating);
      if (!(rating > 0 && rating <= 10)) throw new Error("豆瓣评分应在 0 到 10 之间");
      fm.rating = rating;
    }
    for (const key of ["author", "category"] as const) {
      const values = input[key].split(/[,，、]/).map((v) => v.trim()).filter(Boolean);
      if (values.length) fm[key] = values.length === 1 ? values[0] : values;
    }
    if (input.status) fm.status = input.status;
    if (input.isbn?.trim()) fm.isbn = input.isbn.trim();
    if (input.sourceUrl?.trim()) {
      const url = webUrl(input.sourceUrl);
      if (!url) throw new Error("请输入有效的网页链接");
      fm.source_url = url;
    }
    const recommendedBy = this.username().trim();
    if (recommendedBy) fm.recommended_by = recommendedBy;
    // Quoted wiki links also participate in the normal attachment audit and migration.
    if (input.cover) fm.cover = `[[${await importAsset(this.app.vault, input.cover,path)}]]`;
    if (input.ebook) fm.ebook = `[[${await importAsset(this.app.vault, input.ebook,path)}]]`;
    if (existingBook) {
      const ebook = existingBook.path;
      if (input.ebook || !isReaderBook(ebook, this.app.vault.configDir) || (isPrivatePath(ebook) && input.shared)) throw new Error("无法关联此电子书");
      fm.ebook = pdfLink(ebook);
    }
    return createNote(this.app.vault, path, fm, this.noteAuthor());
  }

  async bind(path: string, file: File, expected: string | undefined): Promise<void> {
    await validateFile(file, "ebook");
    const note = this.card(path);
    if (expected && isPrivatePath(path)) await this.reading.markdown?.migrate(expected,path);
    const asset = await importAsset(this.app.vault, file,path);
    if (this.card(path) !== note) throw new Error("书籍卡已移动，请重试");
    await this.app.fileManager.processFrontMatter(note, (fm: Record<string, unknown>) => {
      const current = bookAsset(fm.ebook, path, "ebook", (target) => this.app.metadataCache.getFirstLinkpathDest(target, path)?.path);
      if (fm.type !== "book" || current !== expected || (fm.ebook && !current)) throw new Error("书籍卡已变更，请检查电子书属性");
      fm.ebook = `[[${asset}]]`;
      if (expected !== asset && isPrivatePath(path)) {
        if (readingKeys.some(key=>key in fm)) throw new Error("旧阅读记录尚未迁移，请先核对书卡");
      }
    });
    if (expected && expected!==asset) {
      this.recent.invalidate(expected);
      await Promise.all([...this.bindingListeners].map(listener=>listener(path,expected,asset)));
    }
  }

  async createArticle(bookPath: string, title: string, folder: string, draft = false): Promise<TFile> {
    const card = this.card(bookPath);
    const path = notePath(this.app.vault, folder, title.trim().replace(/\.md$/i, ""),isPrivatePath(bookPath));
    let body = "";
    if (draft) {
      const book = parseBookCard(bookPath, this.app.metadataCache.getFileCache(card)?.frontmatter);
      if (!book) throw new Error("书籍卡已变更，请重试");
      body = annotationDraft((await this.annotations.collect(book)).notes, this.annotations.author);
      if (this.card(bookPath) !== card) throw new Error("书籍卡已变更，请重试");
      if (!isPrivatePath(path) && body.includes("私人笔记/")) throw new Error("草稿含私人链接，请先移除私人引用");
    }
    return createNote(this.app.vault, path, { book: `[[${card.path.replace(/\.md$/i, "")}]]` }, this.noteAuthor(), body);
  }

  async move(path: string): Promise<string> {
    const file = this.card(path);
    const {vault,metadataCache} = this.app;
    const share = isPrivatePath(path);
    const dir = share ? "书库" : "私人笔记/书库";
    const conflict=`${share?"公共":"私人"}书架已有同名书籍，请先重命名后再移动`;
    const target=`${dir}/${file.basename}.md`;
    const title=parseBookCard(path,metadataCache.getFileCache(file)?.frontmatter)?.title;
    if (vault.getAbstractFileByPath(target) || vault.getMarkdownFiles().some(other=>{
      if (other===file || isPrivatePath(other.path)===share) return false;
      const book=parseBookCard(other.path,metadataCache.getFileCache(other)?.frontmatter);
      return book && book.title===title;
    })) throw new Error(conflict);
    const dest = notePath(vault,dir,file.basename,!share);
    const original = this.annotations.book(path);
    if (original) await this.reading.markdown?.migrate(original.ebook,path);
    const privateNotes=original ? this.annotations.privateReferences(original) : [];
    if (share) {
      const content = await vault.read(file);
      if (content.replace(/^(?:cover|ebook):\s*["']?\[\[私人笔记\/assets\/tc-sha256-[a-f0-9]{64}\.\w+\]\]["']?\s*$/gm, "").includes("私人笔记/")) throw new Error("请先移除书卡中的其他私人链接");
    } else if (Object.entries(metadataCache.resolvedLinks).some(([src,links])=>!isPrivatePath(src) && src!==path && links[path])) {
      throw new Error("公共笔记仍引用此书卡，请先撤回共读批注或解除公共引用，以免写入私人路径");
    }
    if (!vault.getFolderByPath(dir)) await vault.createFolder(dir);
    if (file.path!==path) throw new Error("书卡已移动，请重试");
    if (await vault.adapter.exists(dest)) throw new Error(conflict);
    await this.app.fileManager.renameFile(file,dest);
    await this.staged();
    if (file.path!==dest) throw new Error("书卡迁移失败，请检查附件");
    if (original) {
      const before = original.ebook;
      const after = share ? before.replace(/^私人笔记\/assets\//,"assets/") : before.replace(/^assets\//,"私人笔记/assets/");
      const moved = { ...original, path: dest, ebook: after };
      this.recent.invalidate(before);
      this.recent.invalidate(after);
      for (const listener of this.moveListeners) listener(original, moved);
      if (!this.reading.markdown && before!==after) await this.reading.relocate(before,after,await vault.adapter.exists(before));
      await this.annotations.retargetPrivate(privateNotes,path,dest);
    }
    return dest;
  }

  async toggleAnnotationWithConfirm(book: AnnotationBook, source: Source): Promise<AnnotationBook | undefined> {
    const share = source.scope === "private";
    const bookPrivate = share && isPrivatePath(book.path);
    if (!await requestConfirmation(this.app, {
      title: bookPrivate ? "一起共享书籍卡与批注" : share ? "共享批注到团队共读" : "撤回批注为私密",
      message: bookPrivate
        ? `《${book.title}》目前还在私人书架，共享批注将同时把书籍卡（及绑定的电子书和封面）一起共享到公共书架，是否继续？`
        : share
          ? `公开《${book.title}》的个人批注与框选截图到公共书库？`
          : `将《${book.title}》的批注移回私人目录？已同步的历史副本无法收回。`,
      confirmText: bookPrivate ? "一起共享" : share ? "共享" : "撤回"
    })) return;
    let targetBook = book;
    if (bookPrivate) {
      const dest = await this.move(book.path);
      targetBook = this.annotations.book(dest) ?? {
        path: dest,
        title: book.title,
        ebook: book.ebook.replace(/^私人笔记\/assets\//, "assets/")
      };
    }
    await this.annotations.toggle(targetBook, source);
    new Notice(bookPrivate ? "已将书籍卡与批注一起共享到团队共读" : share ? "已共享批注到团队共读" : "已撤回为私密批注");
    return targetBook;
  }

  readingMinutes(path: string, standalone?:string): number {
    if (!path && standalone) return this.reading.markdown?.minutes(standalone) ?? 0;
    const file = path && this.app.vault.getFileByPath(path);
    if (!file) return 0;
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    const ebook = parseBookCard(path,fm,(target,source)=>this.app.metadataCache.getFirstLinkpathDest(target,source)?.path)?.ebook;
    return Math.max(isPrivatePath(path) ? readMinutes(fm?.reading_minutes) : 0, ebook ? this.reading.markdown?.minutes(ebook) ?? 0 : 0);
  }

  async addReadingMinutes(path: string, ebook: string, minutes: number): Promise<number> {
    if (!this.reading.markdown || !isReaderBook(ebook,this.app.vault.configDir)) throw new Error("无效的库内电子书");
    if (path) {
      const file = this.card(path);
      const card = parseBookCard(path,this.app.metadataCache.getFileCache(file)?.frontmatter,(target,source)=>this.app.metadataCache.getFirstLinkpathDest(target,source)?.path);
      if (card?.ebook !== ebook) {
        const current = readingDocument(await this.app.vault.read(file));
        if (file.path !== path || parseBookCard(path,current?.fm)?.ebook !== ebook) throw new Error("电子书绑定已变更");
      }
    }
    await this.reading.markdown.save(ebook,path,undefined,minutes);
    return this.reading.markdown.minutes(ebook);
  }

  private card(path: string): TFile {
    const file = this.app.vault.getFileByPath(path);
    if (!file || (!path.startsWith("私人笔记/书库/") && !isManagedPath(path, this.app.vault.configDir)) || this.app.metadataCache.getFileCache(file)?.frontmatter?.type !== "book") {
      throw new Error("书籍卡不存在或已变更");
    }
    return file;
  }
}
