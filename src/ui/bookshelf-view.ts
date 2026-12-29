import { ItemView, Menu, Modal, Notice, Platform, prepareFuzzySearch, setIcon, type App, type WorkspaceLeaf } from "obsidian";
import { EXTERNAL_PDF_LABEL, openPdfStart } from "./external-pdf-view";
import { BOOK_STATUSES, buildBookIndex, type BookCard } from "../book-index";
import type { BookLibrary } from "../book-library";
import { ebookTitleMatches, safeBookTitle } from "../book-title";
import { extractEbookFileMetadata } from "../epub-reader";
import { openBookReader, READER_VIEW_TYPE } from "./book-reader-view";
import { BookArticleModal } from "./book-article-modal";
import { requestConfirmation } from "../confirm";
import { isAssetPath, isPrivatePath } from "../vault";

export const BOOKSHELF_VIEW_TYPE = "team-core-bookshelf";

function showError(error: unknown): void {
  new Notice(error instanceof Error ? error.message : String(error));
}

function button(parent: HTMLElement, text: string, action: () => void, icon?: string): HTMLButtonElement {
  const el = parent.createEl("button", { attr: { type: "button", "aria-label": text } });
  if (icon) setIcon(el.createSpan(), icon);
  el.createSpan({ text });
  el.addEventListener("click", action);
  return el;
}

function statusSelect(parent: HTMLElement, empty: string): HTMLSelectElement {
  const select = parent.createEl("select", { attr: { "aria-label": "阅读状态" } });
  select.createEl("option", { value: "", text: empty });
  for (const status of BOOK_STATUSES) select.createEl("option", { value: status, text: status });
  return select;
}

function scopes(parent:HTMLElement,all:boolean,change:(scope:string)=>void):void {
  const group=parent.createDiv({cls:"tc-book-scopes",attr:{role:"group","aria-label":"书架范围"}});
  const labels=all?["全部","私人书架","公共书架"]:["私人书架","公共书架"];
  for (const label of labels) {
    const el=button(group,label,()=>{
      group.querySelectorAll("button").forEach(b=>b.setAttr("aria-pressed",String(b===el)));
      change(label);
    });
    el.setAttr("aria-pressed",String(label===labels[0]));
  }
}

export class BookNoteModal extends Modal {
  constructor(app: App, private readonly library: BookLibrary, private readonly initialFile?: File) { super(app); }

  onOpen(): void {
    this.setTitle("新建书籍卡");
    const form = this.contentEl.createEl("form", { cls: "team-core-book-form" });
    let shared=false;
    scopes(form,false,scope=>{shared=scope==="公共书架";});
    const field = (label: string, name: string, placeholder = "", parent: HTMLElement = form) => {
      const row = parent.createEl("label", { text: label });
      return row.createEl("input", { type: "text", placeholder, attr: { name } });
    };
    let selectedEbook: File | undefined;
    let selectedCover: File | undefined;
    let autoCover: File | undefined;
    let previewUrl: string | undefined;

    const clearPreview = () => {
      if (previewUrl) {
        URL.revokeObjectURL(previewUrl);
        previewUrl = undefined;
      }
    };
    let closed = false;
    this.onClose = () => { closed = true; clearPreview(); };

    let coverThumbEl: HTMLImageElement | null = null;

    const updateCoverPreview = (file?: File) => {
      clearPreview();
      if (!coverThumbEl) return;
      if (!file) {
        coverThumbEl.hide();
        coverThumbEl.removeAttribute("src");
        return;
      }
      previewUrl = URL.createObjectURL(file);
      coverThumbEl.src = previewUrl;
      coverThumbEl.show();
    };

    const createDropzone = (
      opts: {
        name: string;
        accept: string;
        icon: string;
        lead: string;
        actionText: string;
        subText: string;
        compact?: boolean;
        onFile: (file: File) => void;
      }
    ): { input: HTMLInputElement; zone: HTMLElement; statusEl: HTMLElement } => {
      const zone = form.createDiv({ cls: opts.compact ? "tc-book-dropzone is-compact" : "tc-book-dropzone" });
      const input = zone.createEl("input", {
        type: "file",
        cls: "tc-book-dropzone-input",
        attr: { name: opts.name, accept: opts.accept, tabindex: "-1" }
      });
      const body = zone.createDiv({ cls: "tc-book-dropzone-body" });
      const iconWrap = body.createDiv({ cls: "tc-book-dropzone-icon" });
      setIcon(iconWrap, opts.icon);
      const copy = body.createDiv({ cls: "tc-book-dropzone-copy" });
      const line = copy.createDiv({ cls: "tc-book-dropzone-line" });
      line.createSpan({ text: opts.lead });
      const trigger = line.createEl("button", {
        type: "button",
        cls: "tc-book-dropzone-link",
        text: opts.actionText
      });
      const statusEl = copy.createDiv({ cls: "tc-book-dropzone-sub", text: opts.subText });

      const openPicker = () => {
        input.value = "";
        input.click();
      };
      trigger.addEventListener("click", (e) => {
        e.stopPropagation();
        openPicker();
      });
      zone.addEventListener("click", (e) => {
        if ((e.target as HTMLElement | null)?.closest("button, input")) return;
        openPicker();
      });
      input.addEventListener("change", () => {
        const picked = input.files?.[0];
        if (picked) opts.onFile(picked);
      });
      zone.addEventListener("dragover", (e) => {
        if (!e.dataTransfer?.types.includes("Files")) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        zone.addClass("is-dragover");
      });
      zone.addEventListener("dragleave", (e) => {
        if (!zone.contains(e.relatedTarget as Node | null)) zone.removeClass("is-dragover");
      });
      zone.addEventListener("drop", (e) => {
        const dropped = e.dataTransfer?.files?.[0];
        if (!dropped) return;
        e.preventDefault();
        e.stopPropagation();
        zone.removeClass("is-dragover");
        opts.onFile(dropped);
      });
      return { input, zone, statusEl };
    };

    const formatSize = (bytes: number) =>
      bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

    const filled=new Map<HTMLInputElement,string>();
    const fill = (el: HTMLInputElement, value?: string) => { if (!el.value.trim() && value) {el.value = value;filled.set(el,value);} };
    let localBusy=false;
    const selectEbook = (file: File) => {
      if (!/\.(epub|pdf)$/i.test(file.name)) { new Notice("请选择 .epub 或 .pdf 文件"); return; }
      selectedEbook = file;
      for (const [field,value] of filled) if (field.value===value) field.value="";
      filled.clear();
      autoCover = undefined;
      if (!selectedCover) updateCoverPreview();
      localBusy=true;lookup.disabled=true;
      ebookZone.zone.addClass("has-file");
      ebookZone.statusEl.setText(`${file.name}（${formatSize(file.size)}）`);
      hint.setText("正在读取电子书元信息…");
      void extractEbookFileMetadata(file).then(meta => {
        if (closed || selectedEbook !== file) return;
        fill(title, safeBookTitle(meta.title || file.name.replace(/\.(epub|pdf)$/i,"")));
        fill(author, meta.authors.join("、"));
        fill(category, meta.categories.join("、"));
        fill(isbn, meta.isbn ?? "");
        fill(pages,meta.pages);fill(summary,meta.summary);fill(publisher,meta.publisher);fill(pubdate,meta.pubdate);
        autoCover = meta.coverFile ?? autoCover;
        if (!selectedCover) updateCoverPreview(autoCover);
        report(meta.warning);
        if (title.value.trim() || isbn.value.trim()) {
          localBusy = false;
          void complete(true);
        }
      }).catch(showError).finally(()=>{if (file===selectedEbook) {localBusy=false;if (lookup.textContent !== "查询中…") lookup.disabled=false;}});
    };
    const ebookZone = createDropzone({ name: "ebook", accept: ".epub,.pdf", icon: "book-up", lead: "将 EPUB / PDF 拖到此处，或",
      actionText: "上传文件", subText: "自动识别书名、作者、分类与内嵌封面（可选）", onFile: selectEbook });
    const hint = form.createDiv({ cls: "tc-book-meta-hint",attr:{role:"status"} });
    const row = form.createDiv({ cls: "tc-book-lookup" });
    const title = field("书名", "title", "", row);
    title.required = true;
    const lookup = button(row, "联网补全", () => void complete());
    const isbn = field("ISBN", "isbn", "可选，联网补全时优先使用");
    const author = field("作者", "author", "多位作者用逗号分隔");
    const category = field("分类", "category", "例如：历史、传记");
    const status = statusSelect(form.createEl("label", { text: "阅读状态" }), "未设置");
    const source = field("来源链接", "source_url", "可选，例如豆瓣图书页");
    const more=form.createEl("details");
    more.createEl("summary",{text:"评分与出版信息"});
    const rating=field("豆瓣评分","rating","0–10",more),publisher=field("出版社","publisher","",more);
    const pubdate=field("出版日期","pubdate","",more),pages=field("页数","pages","",more),summary=field("简介","summary","",more);
    const fields=[title,author,isbn,rating,publisher,pubdate,pages,category,source,summary];
    const report = (warning?:string) => {
      const found:string[]=[],missing:string[]=[];
      for (const input of fields) (input.value.trim()?found:missing).push(input.parentElement?.textContent ?? input.name);
      (selectedCover || autoCover ?found:missing).push("封面");
      hint.setText(`已补全：${found.join("、") || "无"}\n未找到：${missing.join("、") || "无"}${warning?`（${warning}）`:""}`);
    };
    const complete = async (auto = false) => {
      const query = isbn.value.trim() || title.value.trim();
      const file = selectedEbook;
      const currentTitle = title.value;
      lookup.disabled = true;
      lookup.setText("查询中…");
      if (auto) hint.setText(`${hint.textContent ? `${hint.textContent}\n` : ""}正在自动联网补全…`);
      try {
        const result = await this.library.lookup.find(currentTitle, !selectedCover && (!autoCover || autoCover.name==="pdf-cover.png"),isbn.value);
        if (closed || file !== selectedEbook || title.value !== currentTitle || (isbn.value.trim() || title.value.trim()) !== query) return;
        fill(title, result.title);
        fill(author, result.authors.join("、"));
        fill(category, result.categories.join("、"));
        fill(source, result.sourceUrl);
        fill(isbn,result.isbn);fill(rating,result.rating);fill(publisher,result.publisher);fill(pubdate,result.pubdate);fill(pages,result.pages);fill(summary,result.summary);
        if (result.cover && !selectedCover) {
          autoCover = result.cover;
          updateCoverPreview(autoCover);
        }
        report();
        if (!auto) new Notice(hint.textContent ?? "");
      } catch (error) { if (!closed && file===selectedEbook) {report(error instanceof Error?error.message:"查询失败");if (!auto) showError(error);} }
      finally { lookup.disabled = localBusy; lookup.setText("联网补全"); }
    };
    const coverZone = createDropzone({
        name: "cover",
        accept: "image/*",
        icon: "image-plus",
        lead: "自定义封面：拖入图片或",
        actionText: "选择图片",
        subText: "留空则自动使用电子书内嵌封面",
        compact: true,
        onFile: (file) => {
          selectedCover = file;
          coverZone.zone.addClass("has-file");
          coverZone.statusEl.setText(`${file.name}（${formatSize(file.size)}）`);
          updateCoverPreview(file);
        }
      });
    coverThumbEl = coverZone.zone.createEl("img", { cls: "tc-book-dropzone-thumb", attr: { alt: "封面预览" } });
    coverThumbEl.hide();
    if (this.initialFile) selectEbook(this.initialFile);

    const actions = form.createDiv({ cls: "team-core-book-actions" });
    button(actions, "取消", () => this.close());
    const submit = actions.createEl("button", { type: "submit", text: "创建", cls: "mod-cta" });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (submit.disabled) return;
      if (lookup.disabled) {new Notice("正在读取书目信息，请稍候");return;}
      submit.disabled = true;
      submit.setText("创建中…");
      const create = this.library.create({ title: title.value, author: author.value, category: category.value, isbn: isbn.value,
        shared,rating:rating.value,publisher:publisher.value,pubdate:pubdate.value,pages:pages.value,summary:summary.value,
        status: BOOK_STATUSES.find(s => s === status.value), sourceUrl: source.value,
        cover: selectedCover ?? coverZone.input.files?.[0] ?? autoCover, ebook: selectedEbook ?? ebookZone.input.files?.[0] });
      void create.then(file => {
        this.close();
        new Notice(`已创建书籍卡：${file.path}`);
      }).catch(showError).finally(() => { submit.disabled = false; submit.setText("创建"); });
    });
    title.focus();
  }
}

export class BookshelfView extends ItemView {
  private shelfScope="全部";
  private books: BookCard[] = [];
  private category = "";
  private table = false;
  private search!: HTMLInputElement;
  private status!: HTMLSelectElement;
  private electronic!: HTMLInputElement;
  private categories!: HTMLElement;
  private results!: HTMLElement;
  private count!: HTMLElement;
  private filterToggle!: HTMLButtonElement;
  private refreshTimer?: number;
  private observer?: IntersectionObserver;
  private readonly importing = new Set<string>();

  constructor(leaf: WorkspaceLeaf, private readonly library: BookLibrary) { super(leaf); }
  getViewType(): string { return BOOKSHELF_VIEW_TYPE; }
  getDisplayText(): string { return "书架"; }
  getIcon(): string { return "library"; }

  onOpen(): Promise<void> {
    const root = this.contentEl;
    root.empty();
    root.addClass("team-core-bookshelf");
    this.registerDomEvent(root, "dragover", event => {
      if (!event.dataTransfer?.types.includes("Files") || (event.target as Element).closest(".tc-book")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      root.addClass("is-receiving-book");
    });
    this.registerDomEvent(root, "dragleave", event => {
      if (!root.contains(event.relatedTarget as Node | null)) root.removeClass("is-receiving-book");
    });
    this.registerDomEvent(root, "drop", event => {
      root.removeClass("is-receiving-book");
      const files = event.dataTransfer?.files;
      if (!files?.length || (event.target as Element).closest(".tc-book")) return;
      event.preventDefault();
      event.stopPropagation();
      if (files.length !== 1 || !/\.(epub|pdf)$/i.test(files[0].name)) { new Notice("请每次拖入一个 .epub 或 .pdf 文件"); return; }
      new BookNoteModal(this.app, this.library, files[0]).open();
    }, true);
    const header = root.createDiv({ cls: "tc-books-header" });
    header.createEl("h2", { text: "书架" });
    this.count = header.createSpan({ attr: { "aria-live": "polite" } });
    if (Platform.isDesktopApp) {
      const local=button(header,"临时阅读",()=>void openPdfStart(this.app),"file-text");
      local.addClass("mod-muted");
      local.setAttr("aria-label",EXTERNAL_PDF_LABEL);
    }
    button(header, "新建书籍卡", () => new BookNoteModal(this.app, this.library).open(), "plus").addClass("mod-cta");
    scopes(root,true,scope=>{this.shelfScope=scope;this.rebuild();});
    const tools = root.createDiv({ cls: "tc-books-tools" });
    this.search = tools.createEl("input", { type: "search", placeholder: "搜索书名、作者或分类", attr: { "aria-label": "搜索书架" } });
    this.filterToggle = button(tools, "筛选", () => {
      const open = !root.hasClass("is-filters-open");
      root.toggleClass("is-filters-open", open);
      this.filterToggle.setAttr("aria-expanded", String(open));
    }, "sliders-horizontal");
    this.filterToggle.addClass("tc-books-filter-toggle");
    this.filterToggle.setAttr("aria-expanded", "false");
    this.status = statusSelect(tools, "全部状态");
    const toggle = tools.createEl("label");
    this.electronic = toggle.createEl("input", { type: "checkbox" });
    toggle.createSpan({ text: "仅看含电子书" });
    const layout = tools.createDiv({ cls: "tc-books-layout" });
    const switchView = (table: boolean) => {
      this.table = table;
      wall.setAttr("aria-pressed", String(!table));
      rows.setAttr("aria-pressed", String(table));
      this.renderBooks();
    };
    const wall = button(layout, "封面墙", () => switchView(false), "layout-grid");
    const rows = button(layout, "表格", () => switchView(true), "list");
    wall.setAttr("aria-pressed", "true");
    rows.setAttr("aria-pressed", "false");
    this.categories = root.createDiv({ cls: "tc-books-categories" });
    this.results = root.createDiv({ cls: "tc-books-results" });
    this.search.oninput = this.status.onchange = this.electronic.onchange = () => this.renderBooks();
    const refresh = () => {
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = window.setTimeout(() => this.rebuild(), 160);
    };
    this.register(this.library.reading.subscribe((_path, remote) => { if (remote) refresh(); }));
    this.registerEvent(this.app.metadataCache.on("changed", refresh));
    this.registerEvent(this.app.metadataCache.on("resolved", refresh));
    this.registerEvent(this.app.vault.on("delete", refresh));
    this.registerEvent(this.app.vault.on("rename", refresh));
    this.observer = new IntersectionObserver((entries, observer) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        observer.unobserve(entry.target);
        const cover = entry.target as HTMLElement;
        if (cover.dataset.cover) void this.loadCover(cover, cover.dataset.cover);
      }
    }, { root: this.results, rootMargin: "120px" });
    this.rebuild();
    return Promise.resolve();
  }

  onClose(): Promise<void> {
    window.clearTimeout(this.refreshTimer);
    this.observer?.disconnect();
    return Promise.resolve();
  }

  private rebuild(): void {
    this.books = buildBookIndex(this.app).filter(({path})=>isPrivatePath(path) ? path.startsWith("私人笔记/书库/") && this.shelfScope!=="公共书架" : this.shelfScope!=="私人书架");
    const categories = new Set(this.books.flatMap((book) => book.categories));
    if (!categories.has(this.category)) this.category = "";
    this.categories.empty();
    for (const category of ["", ...categories]) {
      const chip = button(this.categories, category || "全部分类", () => {
        this.category = category;
        this.categories.querySelectorAll("button").forEach((el) => el.setAttr("aria-pressed", String(el === chip)));
        this.renderBooks();
      });
      chip.setAttr("aria-pressed", String(this.category === category));
    }
    this.renderBooks();
  }

  private renderBooks(): void {
    const query = this.search.value.trim();
    const match = query ? prepareFuzzySearch(query) : undefined;
    const books = this.books.filter((book) => (!this.category || book.categories.includes(this.category))
      && (!this.status.value || book.status === this.status.value) && (!this.electronic.checked || book.ebook)
      && (!match || match([book.title, ...book.authors, ...book.categories].join(" "))));
    this.count.setText(`${books.length} 本`);
    this.filterToggle.toggleClass("is-active", Boolean(this.status.value || this.electronic.checked || this.category || this.table));
    this.observer?.disconnect();
    this.results.empty();
    if (!books.length) {
      const empty = this.results.createDiv({ cls: "tc-books-empty" });
      setIcon(empty.createDiv(), "library");
      empty.createEl("h3", { text: this.books.length ? "没有匹配的书籍" : "书架上还没有书" });
      if (!this.books.length) button(empty, "添加第一本书", () => new BookNoteModal(this.app, this.library).open());
      else button(empty, "清空筛选", () => {
        this.search.value = this.status.value = this.category = "";
        this.electronic.checked = false;
        this.rebuild();
      });
      return;
    }
    if (this.table) {
      const table = this.results.createEl("table");
      const head = table.createEl("thead").createEl("tr");
      for (const label of ["书名", "作者", "分类", "状态", "格式", "批注与长文", "操作"]) head.createEl("th", { text: label });
      const body = table.createEl("tbody");
      for (const book of books) this.renderBook(body.createEl("tr"), book);
    } else {
      const grid = this.results.createDiv({ cls: "tc-books-grid" });
      for (const book of books) this.renderBook(grid.createEl("article"), book);
    }
  }

  private renderBook(item: HTMLElement, book: BookCard): void {
    item.addClass("tc-book");
    item.dataset.path = book.path;
    const authors = book.authors.join("、") || "佚名";
    const format = book.ebook?.split(".").pop()?.toUpperCase();
    const cell = () => this.table ? item.createEl("td") : item;
    const main = cell();
    const open = () => void this.openFile(book.path).catch(showError);
    const read = () => {
      // A rename may have reached the metadata cache before the debounced shelf rebuild.
      const current = this.library.annotations.book(book.path);
      if (!current) return open();
      // Android lays out both the outgoing grid and tab strip while creating
      // the empty leaf. Skip that intermediate layout before full-screen mode.
      const tabs = Platform.isAndroidApp && item.closest<HTMLElement>(".workspace-tabs");
      if (tabs) {
        tabs.addClass("tc-opening-reader");
        tabs.win.requestAnimationFrame(() => tabs.removeClass("tc-opening-reader"));
      }
      void openBookReader(this.app,current).catch(showError);
    };
    const personal = isPrivatePath(book.path);
    if (!this.table) {
      const cover = main.createDiv({ cls: "tc-book-cover", attr: { "aria-hidden": "true" } });
      cover.addClass(`tc-book-tone-${Array.from(book.title).reduce((n, ch) => n + ch.charCodeAt(0), 0) % 5}`);
      cover.createEl("strong", { text: book.title });
      cover.createSpan({ text: authors });
      if (book.cover) {
        cover.dataset.cover = book.cover;
        this.observer?.observe(cover);
      }
    }
    const title = button(main, (personal?"🔒 ":"")+book.title, read);
    title.addClass("tc-book-title");
    if (book.rating) main.createSpan({cls:"tc-book-rating",text:`★ ${book.rating.toFixed(1)}`,attr:{"aria-label":`豆瓣评分 ${book.rating}`}});
    if (book.recommendedBy || book.sourceUrl) {
      const by = main.createDiv({ cls: "tc-book-by" });
      if (book.recommendedBy) by.createSpan({ text: `${book.recommendedBy} 推荐` });
      if (book.sourceUrl) by.createEl("a", { text: "来源", href: book.sourceUrl, attr: { target: "_blank", rel: "noopener noreferrer" } });
    }
    cell().createDiv({ cls: "tc-book-author", text: authors });
    const tags = cell().createDiv({ cls: "tc-book-tags" });
    for (const tag of book.categories) tags.createSpan({ text: tag });
    const status = cell();
    if (book.status) status.createSpan({ cls: "tc-book-status", text: book.status });
    const type = cell();
    if (format) type.createSpan({ cls: "tc-book-format", text: format });
    const counts = cell().createDiv({ cls: "tc-book-counts" });
    counts.createSpan({ text: `共读 ${book.publicAnnotations}` });
    counts.createSpan({ text: `私人 ${book.privateAnnotations}` });
    counts.createSpan({ text: `长文 ${book.articles}` });
    const picker = item.createEl("input", { type: "file", attr: { accept: ".pdf,.epub" } });
    picker.hide();
    picker.onchange = () => { if (picker.files?.[0]) void this.bind(book, picker.files[0]); };
    const openMenu = (event: MouseEvent) => {
      const menu = new Menu();
      if (book.ebook) menu.addItem(i => i.setTitle("开始阅读").setIcon("book-open").onClick(read));
      const asset = book.ebook;
      if (asset && isAssetPath(asset) && this.library.manageAsset) menu.addItem(i => i.setTitle("离线保留与缓存").setIcon("hard-drive").onClick(() => this.library.manageAsset?.(asset)));
      menu.addItem(i => i.setTitle("查看书卡").setIcon("file-text").onClick(open));
      menu.addItem(i => i.setTitle("写关联长文").setIcon("pen-line").onClick(() => new BookArticleModal(this.app, this.library, book).open()));
      menu.addSeparator();
      const ownAnn = this.library.annotations.ownSource(book);
      if (ownAnn) {
        menu.addItem(i => i.setTitle("打开我的批注").setIcon("message-square-text").onClick(() => void this.openFile(ownAnn.path).catch(showError)));
        if (book.ebook) {
          const sharedAnn = ownAnn.scope === "public";
          menu.addItem(i => i.setTitle(sharedAnn ? "撤回我的批注为私密" : "共享我的批注到团队共读").setIcon(sharedAnn ? "lock" : "users").onClick(() => void this.toggleAnnotation(book, ownAnn)));
        }
        menu.addSeparator();
      }
      menu.addItem(i => i.setTitle(personal ? "共享到公共书架" : "撤回私人书架").setIcon(personal ? "share-2" : "lock").onClick(() => void this.move(book)));
      menu.addItem(i => i.setTitle(book.ebook ? "更换电子书" : "绑定电子书").setIcon("paperclip").onClick(() => { picker.value = ""; picker.click(); }));
      if (book.sourceUrl) {
        const url = book.sourceUrl;
        menu.addItem(i => i.setTitle("打开来源链接").setIcon("external-link").onClick(() => window.open(url, "_blank", "noopener,noreferrer")));
      }
      menu.addSeparator();
      menu.addItem(i=>i.setTitle("删除书籍").setIcon("trash-2").setWarning(true).onClick(()=>void this.removeBook(book).catch(showError)));
      menu.showAtMouseEvent(event);
    };
    const moreHost = this.table ? cell().createDiv({ cls: "team-core-book-actions" }) : counts;
    const more = moreHost.createEl("button", { cls: "tc-book-more", attr: { type: "button", "aria-label": "更多操作" } });
    setIcon(more.createSpan(), "more-horizontal");
    more.addEventListener("click", (event) => { event.stopPropagation(); openMenu(event); });
    item.oncontextmenu = (event) => { event.preventDefault(); openMenu(event); };
    item.onclick = (event) => { if (!(event.target as Element).closest("button, a, input")) read(); };
    item.ondragover = (event) => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      item.addClass("is-drop-target");
    };
    item.ondragleave = () => item.removeClass("is-drop-target");
    item.ondrop = (event) => {
      const files = event.dataTransfer?.files;
      if (!files?.length) return;
      event.preventDefault();
      event.stopPropagation();
      item.removeClass("is-drop-target");
      if (files.length !== 1) new Notice("请每次拖入一本电子书");
      else void this.bind(book, files[0]);
    };
  }

  private async removeBook(book:BookCard):Promise<void> {
    const cleanup={label:"同时清理仅本书使用的电子书与封面附件",checked:true};
    const confirmed=await requestConfirmation(this.app,{
      title:"删除书籍",message:`确定从${isPrivatePath(book.path)?"私人书架":"公共书架"}删除《${book.title}》？`,
      warning:"已有的读书批注与关联长文将安全保留，不会被删除",cleanup,confirmText:"删除书籍",destructive:true
    });
    if (!confirmed) return;
    await this.library.remove(book,cleanup.checked,async()=>{
      for (const leaf of this.app.workspace.getLeavesOfType(READER_VIEW_TYPE)) {
        if (leaf.getViewState().state?.card!==book.path) continue;
        await leaf.setViewState({type:"empty"});
        leaf.detach();
      }
    });
    this.rebuild();
    new Notice(`已删除《${book.title}》`);
  }

  private async toggleAnnotation(book: BookCard, source: { path: string; author: string; scope: "private" | "public" }): Promise<void> {
    if (!book.ebook || this.importing.has(book.path)) return;
    this.importing.add(book.path);
    try {
      if (await this.library.toggleAnnotationWithConfirm({ path: book.path, title: book.title, ebook: book.ebook }, source)) {
        this.rebuild();
      }
    } catch (error) { showError(error); }
    finally { this.importing.delete(book.path); }
  }

  private async move(book:BookCard):Promise<void> {
    if (this.importing.has(book.path)) return;
    this.importing.add(book.path);
    try {
      const share=isPrivatePath(book.path);
      if (!await requestConfirmation(this.app,{title:share?"共享到公共书架":"撤回私人书架",message:share?`公开《${book.title}》书卡全文及绑定的电子书和封面？私人批注仍然私密。`:"撤回书卡和附件，已同步的历史副本无法收回。",confirmText:share?"共享":"撤回"})) return;
      await this.library.move(book.path);
      if (!book.cover && !book.ebook) new Notice(share?"已共享到公共书架":"已撤回私人书架");
      this.rebuild();
    } catch (error) {showError(error);} finally {this.importing.delete(book.path);}
  }

  private async bind(book: BookCard, file: File): Promise<void> {
    if (this.importing.has(book.path)) return;
    this.importing.add(book.path);
    try {
      const mismatch = !ebookTitleMatches(file.name, book.title);
      if ((book.ebook || mismatch) && !await requestConfirmation(this.app, {
        title: book.ebook ? "更换电子书" : "确认绑定电子书",
        message: (mismatch ? `文件名「${file.name}」与《${book.title}》似乎不匹配，确认绑定到这本书吗？`
          : `为《${book.title}》绑定 ${file.name}？`) + (book.ebook ? "原附件将保留。" : ""),
        confirmText: book.ebook ? "更换" : "绑定"
      })) return;
      await this.library.bind(book.path, file, book.ebook);
      new Notice(`已绑定：${file.name}`);
    } catch (error) { showError(error); }
    finally { this.importing.delete(book.path); }
  }

  private async openFile(path: string): Promise<void> {
    if (isAssetPath(path)) await this.library.ensureAsset(path);
    const file = this.app.vault.getFileByPath(path);
    if (!file) throw new Error(`未找到文件：${path}`);
    await this.app.workspace.getLeaf("tab").openFile(file);
  }

  private async loadCover(cover: HTMLElement, path: string): Promise<void> {
    try {
      if (isAssetPath(path) && !this.app.vault.getFileByPath(path)) await this.library.ensureAsset(path, undefined, true);
      if (!cover.isConnected) return;
      const file = this.app.vault.getFileByPath(path);
      const url = file ? this.app.vault.getResourcePath(file) : /^https?:\/\//i.test(path) ? path : undefined;
      if (!url) return;
      const img = cover.createEl("img", { attr: { alt: "", referrerpolicy: "no-referrer" } });
      img.onerror = () => img.remove();
      img.src = url;
    } catch { /* The generated cover remains readable offline. */ }
  }
}
