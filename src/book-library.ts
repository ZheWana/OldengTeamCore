import { createSHA256 } from "hash-wasm";
import { annotationDraft, BookAnnotations, type AnnotationBook, type Source } from "./book-annotations";
import { BookLookup } from "./book-lookup";
import { Notice, type App, type TFile, type Vault } from "obsidian";
import { bookAsset, parseBookCard, webUrl, type BookStatus } from "./book-index";
import { requestConfirmation } from "./confirm";
import { pastedImageTargetPath, createVaultAdapter, isImageAttachmentPath, isManagedPath, isPrivatePath, normalizeVaultPath, VAULT_TRANSFER_CHUNK_SIZE } from "./vault";
import type { ReadingState } from "./reading-state";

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

async function createNote(vault: Vault, path: string, properties: Record<string, string | string[] | number>, body = ""): Promise<TFile> {
  const parent = path.slice(0, path.lastIndexOf("/") + 1).replace(/\/$/, "");
  if (parent && !vault.getFolderByPath(parent)) await vault.createFolder(parent);
  const yaml = Object.entries(properties).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join("\n");
  return vault.create(path, `---\n${yaml}\n---\n${body}`);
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
}

/** Stage outside the public assets tree. A partial file must never enter sync. */
async function importAsset(vault: Vault, file: File, card: string): Promise<string> {
  const storage = createVaultAdapter(vault.adapter);
  const temp = `${vault.configDir}/plugins/team-core/.imports/${crypto.randomUUID()}.part`;
  const hasher = await createSHA256();
  hasher.init();
  try {
    for (let offset = 0; offset < file.size; offset += VAULT_TRANSFER_CHUNK_SIZE) {
      const chunk = await file.slice(offset, offset + VAULT_TRANSFER_CHUNK_SIZE).arrayBuffer();
      hasher.update(new Uint8Array(chunk));
      await storage.append(temp, chunk);
    }
    if ((await storage.stat(temp))?.size !== file.size) throw new Error("附件写入不完整，请重试");
    const hash = hasher.digest("hex");
    const path = pastedImageTargetPath(hash, file.name.split(".").pop() ?? "",card);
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
  readonly lookup = new BookLookup();
  readonly annotations: BookAnnotations;
  private readonly moveListeners = new Set<(from: AnnotationBook, to: AnnotationBook) => void>();

  onBookMove(listener: (from: AnnotationBook, to: AnnotationBook) => void): () => void {
    this.moveListeners.add(listener);
    return () => this.moveListeners.delete(listener);
  }
  constructor(private readonly app: App, private readonly username: () => string,
    readonly ensureAsset: (path: string) => Promise<void>, private staged: () => Promise<void>, private reading: ReadingState) {
    this.annotations = new BookAnnotations(app, username, staged);
  }

  async create(input: BookInput): Promise<TFile> {
    const title = input.title.trim().replace(/^《(.+)》$/, "$1").trim();
    if (!title) throw new Error("请输入书名");
    const path = notePath(this.app.vault, input.shared ? "书库" : "私人笔记/书库", `《${title.replace(/:/g,"：")}》`, !input.shared);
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
    return createNote(this.app.vault, path, fm);
  }

  async bind(path: string, file: File, expected: string | undefined): Promise<void> {
    await validateFile(file, "ebook");
    const note = this.card(path);
    const asset = await importAsset(this.app.vault, file,path);
    if (this.card(path) !== note) throw new Error("书籍卡已移动，请重试");
    await this.app.fileManager.processFrontMatter(note, (fm: Record<string, unknown>) => {
      const current = bookAsset(fm.ebook, path, "ebook", (target) => this.app.metadataCache.getFirstLinkpathDest(target, path)?.path);
      if (fm.type !== "book" || current !== expected || (fm.ebook && !current)) throw new Error("书籍卡已变更，请检查电子书属性");
      fm.ebook = `[[${asset}]]`;
    });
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
    return createNote(this.app.vault, path, { book: `[[${card.path.replace(/\.md$/i, "")}]]` }, body);
  }

  async move(path: string): Promise<string> {
    const file = this.card(path);
    const {vault,metadataCache} = this.app;
    const share = isPrivatePath(path);
    const dir = share ? "书库" : "私人笔记/书库";
    const dest = notePath(vault,dir,file.basename,!share);
    const original = this.annotations.book(path);
    if (share) {
      const content = await vault.read(file);
      if (content.replace(/^(?:cover|ebook):\s*["']?\[\[私人笔记\/assets\/tc-sha256-[a-f0-9]{64}\.\w+\]\]["']?\s*$/gm, "").includes("私人笔记/")) throw new Error("请先移除书卡中的其他私人链接");
    } else if (Object.entries(metadataCache.resolvedLinks).some(([src,links])=>!isPrivatePath(src) && src!==path && links[path])) {
      throw new Error("公共笔记仍引用此书卡，请先撤回共读批注或解除公共引用，以免写入私人路径");
    }
    if (!vault.getFolderByPath(dir)) await vault.createFolder(dir);
    if (file.path!==path || await vault.adapter.exists(dest)) throw new Error("书卡已移动或目标文件已存在");
    await this.app.fileManager.renameFile(file,dest);
    await this.staged();
    if (file.path!==dest) throw new Error("书卡迁移失败，请检查附件");
    if (original) {
      const before = original.ebook;
      const after = share ? before.replace(/^私人笔记\/assets\//,"assets/") : before.replace(/^assets\//,"私人笔记/assets/");
      const moved = { ...original, path: dest, ebook: after };
      for (const listener of this.moveListeners) listener(original, moved);
      const progress = this.reading.get(before);
      if (progress && before!==after) {
        if (progress.page!==undefined) await this.reading.savePdf(after,progress.page,progress.ratio,progress.pageCount);
        else await this.reading.save(after,progress.spineIndex,progress.ratio,progress.spineCount);
      }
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

  private card(path: string): TFile {
    const file = this.app.vault.getFileByPath(path);
    if (!file || (!path.startsWith("私人笔记/书库/") && !isManagedPath(path, this.app.vault.configDir)) || this.app.metadataCache.getFileCache(file)?.frontmatter?.type !== "book") {
      throw new Error("书籍卡不存在或已变更");
    }
    return file;
  }
}
