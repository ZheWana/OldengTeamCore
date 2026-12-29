import { ItemView, Notice, Platform, setIcon, type App, type ViewStateResult, type WorkspaceLeaf } from "obsidian";
import type { AnnotationBook, Annotation } from "../book-annotations";
import { ReaderAnnotations } from "./reader-annotations";
import { standaloneBook } from "../standalone-pdf";
import { pdfFilename, readExternalBook, type ExternalBook } from "../external-pdf";
import { sha256Hex } from "../crypto";
import type { BookAi } from "./book-ai-panel";
import { selectSentence, sentenceHandles } from "../reader-sentence";
import { EpubBook, type EpubChapter, type ReadingRange, type ReadingTarget, type TocEntry } from "../epub-reader";
import type { BookLease } from "../recent-books";
import type { BookLibrary } from "../book-library";
import type { ReadingPreferences, ReadingState } from "../reading-state";
import { fonts, papers, paperStyle, type Paper } from "../reading-state";
import { isPrivatePath, normalizeVaultPath } from "../vault";
import { PdfBackend, PdfReader, type PdfOutline } from "../pdf-reader";
import { ActiveReading, chapterPosition, durationLabel, immersive, ReaderJumps, type ReaderSpot, type SearchHit } from "../reader-tools";
import { ReaderSearch, type SearchSource } from "./reader-search";
import { downloadBook } from "./reader-download";
import { ReaderTts, type TtsChapterSource } from "./reader-tts";
import type { Logger, TeamCoreSettings } from "../types";

export const READER_VIEW_TYPE = "team-core-book-reader";

// End the previous WebView editing session before switching panes. Do not
// move focus to a replacement element or disturb the native text selection.
export function blurAndroidEditor(doc: Document): void {
  if (!Platform.isAndroidApp) return;
  const active = doc.activeElement;
  if (active?.instanceOf(HTMLElement) && (active.isContentEditable || active.matches("input, textarea"))) active.blur();
}

// Start the native stat as soon as a book is requested, while Obsidian builds
// the new leaf. Scope the result to this opening only, never to a later reopen.
const openingFiles=new WeakMap<WorkspaceLeaf,{path:string;stat:ReturnType<App["vault"]["adapter"]["stat"]>}>();
const lazyHydratingLeaves = new WeakSet<WorkspaceLeaf>();

export function setLazyHydratingReaderLeaf(leaf: WorkspaceLeaf, enabled: boolean): void {
  if (enabled) lazyHydratingLeaves.add(leaf);
  else lazyHydratingLeaves.delete(leaf);
}

export async function openExternalReader(app:App,externalPath:string):Promise<void> {
  const key=await sha256Hex(externalPath);
  const existing=app.workspace.getLeavesOfType(READER_VIEW_TYPE).find(leaf=>leaf.getViewState().state?.externalKey===key);
  if (existing) return app.workspace.revealLeaf(existing);
  const leaf=app.workspace.getLeaf("tab");
  await leaf.setViewState({type:READER_VIEW_TYPE,active:true,state:{externalPath}});
}

export async function openBookReader(app: App, book: AnnotationBook, note?: Annotation): Promise<void> {
  blurAndroidEditor(activeDocument);
  const existing = app.workspace.getLeavesOfType(READER_VIEW_TYPE).find(leaf=>{
    const state = leaf.getViewState().state;
    return state?.path === book.ebook && state.card === book.path;
  });
  const path=book.ebook;
  if (path!==normalizeVaultPath(path) || path.startsWith(".") || !/\.(pdf|epub)$/i.test(path)) return;
  const pending=existing ? undefined : {path,stat:app.vault.adapter.stat(path).catch(()=>null)};
  const leaf = existing ?? app.workspace.getLeaf("tab");
  if (existing) {
    await app.workspace.revealLeaf(leaf);
    if (leaf.isDeferred && typeof leaf.loadIfDeferred === "function") await leaf.loadIfDeferred();
    app.workspace.setActiveLeaf(leaf,{focus:!Platform.isAndroidApp});
  }
  else if (pending) {
    openingFiles.set(leaf,pending);
    try { await leaf.setViewState({type:READER_VIEW_TYPE,active:true,state:{path,title:book.title,card:book.path}}); }
    finally { if (openingFiles.get(leaf)===pending) openingFiles.delete(leaf); }
  }
  if (note && leaf.view instanceof BookReaderView) await leaf.view.jump(note);
}

function control(parent: HTMLElement, label: string, icon: string, action: () => void): HTMLButtonElement {
  const el = parent.createEl("button", { attr: { "aria-label": label } });
  setIcon(el, icon);
  el.onclick = action;
  return el;
}

function saveError(): void { new Notice("无法保存本机阅读记录"); }

export class BookReaderView extends ItemView {
  private timing?: { start:number; format:"epub"|"pdf"; size:number; cache:"hit"|"miss"; source:"disk"|"adapter"|"external"; statMs:number; downloadMs:number; migrateMs:number; openMs:number; navigateMs:number; spineIndex:number };
  private lease?:BookLease;
  private external?:{path:string;key:string;source:ExternalBook;backend?:PdfBackend};
  private path = "";
  private title = "";
  private card = "";
  private collect!: HTMLButtonElement;
  private annotations!: ReaderAnnotations;
  private book?: EpubBook;
  private pdf?: PdfReader;
  private pdfReady = false;
  private current?: EpubChapter;
  private chapters = new Map<number,EpubChapter>();
  private pending = new Set<number>();
  private failedPreloads = new Set<number>();
  private viewport!: HTMLElement;
  private toc!: HTMLElement;
  private heading!: HTMLElement;
  private status!: HTMLElement;
  private settings!: HTMLElement;
  private mode!: HTMLButtonElement;
  private columns!: HTMLButtonElement;
  private previous!: HTMLButtonElement;
  private next!: HTMLButtonElement;
  private prefs: ReadingPreferences;
  private generation = 0;
  private ratio = 0;
  private saveTimer?: number;
  private dirty = false;
  private closed = false;
  private download?: AbortController;
  private compact = false;
  private search?: ReaderSearch;
  private progress!: HTMLElement;
  private theme!: HTMLElement;
  private slider!: HTMLInputElement;
  private percent!: HTMLElement;
  private minutes!: HTMLElement;
  private count!: HTMLElement;
  private back!: HTMLButtonElement;
  private pill!: HTMLButtonElement;
  private faintTitle!: HTMLElement;
  private faintPage!: HTMLElement;
  private pillTimer?: number;
  private jumps = new ReaderJumps();
  private clock = new ActiveReading();
  private elapsed = 0;
  private dragging = false;
  private labels = new Map<number,string>();
  private fullscreen?: () => void;
  private tts?: ReaderTts;
  private ttsButton!: HTMLButtonElement;
  private ttsNavigating = false;
  private deferredState?: unknown;

  constructor(
    leaf: WorkspaceLeaf,
    private library: BookLibrary,
    private local: ReadingState,
    private logger: Logger,
    private ai?: BookAi,
    private getSettings?: () => TeamCoreSettings
  ) {
    super(leaf);
    this.prefs = local.preferences;
  }
  getViewType(): string { return READER_VIEW_TYPE; }
  getIcon(): string { return "book-open"; }
  getDisplayText(): string { return this.title || "电子书阅读"; }
  getState(): Record<string, unknown> {
    if (this.deferredState && typeof this.deferredState === "object" && !this.current && !this.pdfReady && !this.external) {
      return { ...(this.deferredState as Record<string, unknown>) };
    }
    // Keep absolute paths out of the workspace layout as well as synced progress.
    return this.external ? { externalKey: this.external.key, ...(this.title ? { title: this.title } : {}) } : { path: this.path, title: this.title, card: this.card };
  }

  async setState(state: unknown, result: ViewStateResult): Promise<void> {
    await super.setState(state, result);
    if (
      lazyHydratingLeaves.has(this.leaf)
      && this.app.workspace.getActiveViewOfType(BookReaderView) !== this
      && !this.current
      && !this.pdfReady
      && state
      && typeof state === "object"
    ) {
      await this.hydrateDeferredHeader(state);
      return;
    }
    this.deferredState = undefined;
    await this.loadBook(state);
  }

  private async hydrateDeferredHeader(state: unknown): Promise<void> {
    if (this.closed || !state || typeof state !== "object") return;
    const input = state as Record<string, unknown>;
    this.deferredState = state;
    if (typeof input.title === "string" && input.title.trim()) {
      this.title = input.title.trim();
    } else if (typeof input.externalKey === "string") {
      for (const candidate of this.local.recentExternalPdfs) {
        if (await sha256Hex(candidate) === input.externalKey) {
          this.title = pdfFilename(candidate);
          break;
        }
      }
    } else if (typeof input.path === "string") {
      const card = typeof input.card === "string" ? input.card : "";
      const paper = standaloneBook(input.path, card, this.app.vault.configDir);
      this.title = paper?.title ?? "";
    }
    if (typeof input.path === "string") this.path = input.path;
    if (typeof input.card === "string") this.card = input.card;
    this.heading?.setText(this.getDisplayText());
    this.viewport?.setText("点击此标签页继续阅读");
  }

  private resumeDeferredBook(): void {
    if (!this.deferredState || this.closed) return;
    if (this.app.workspace.getActiveViewOfType(BookReaderView) !== this) return;
    const pending = this.deferredState;
    this.deferredState = undefined;
    void this.loadBook(pending);
  }

  private async loadBook(state:unknown,fromBinding=false):Promise<void> {
    if (this.closed || !state || typeof state !== "object") return;
    const input = state as Record<string,unknown>;
    let externalPath=typeof input.externalPath==="string" ? input.externalPath : undefined;
    if (!externalPath && typeof input.externalKey==="string") {
      for (const candidate of this.local.recentExternalPdfs) {
        if (await sha256Hex(candidate)===input.externalKey) { externalPath=candidate; break; }
      }
      if (!externalPath) { this.viewport.setText("本机没有这份临时电子书的记录，请重新选择文件"); return; }
    }
    if (this.closed) return;
    const {title}=input;
    const format=/\.epub$/i.test(externalPath ?? (typeof input.path === "string" ? input.path : "")) ? "epub" : "pdf";
    const path=externalPath ? `external-${format}:${crypto.randomUUID()}.${format}` : input.path;
    const card=externalPath ? "" : input.card;
    if (typeof path !== "string" || !/\.(epub|pdf)$/i.test(path) || path !== normalizeVaultPath(path) || path.startsWith(".")) return;
    const paper = externalPath ? {path,title:pdfFilename(externalPath),external:true} : standaloneBook(path,card,this.app.vault.configDir);
    if (!paper && (!card || typeof card !== "string")) return;
    if (!paper && isPrivatePath(path) && (typeof card!=="string" || !isPrivatePath(card) || (!fromBinding && this.library.annotations.book(card)?.ebook!==path))) return;
    if (path === this.path && card === this.card && (this.current || this.pdfReady)) return;
    const timing:NonNullable<BookReaderView["timing"]>={start:performance.now(),format,size:0,cache:"miss",source:externalPath?"external":"adapter",statMs:0,downloadMs:0,migrateMs:0,openMs:0,navigateMs:0,spineIndex:0};
    this.timing=timing;
    this.download?.abort();
    // Overlap the native bridge round-trip with reader setup, still checking
    // the actual file's size and mtime before using any cached data.
    const adapter=this.app.vault.adapter;
    const opening=openingFiles.get(this.leaf);
    const pendingStat=externalPath ? undefined : opening?.path===path ? opening.stat : adapter.stat(path);
    if (opening?.path === path) openingFiles.delete(this.leaf);
    void this.flush();
    this.tick(false, true);
    // Queue behind the previous book's flush, but overlap ledger I/O with leaf setup.
    const migrateStart=performance.now();
    const migrated=externalPath ? undefined : this.local.markdown?.migrate(path,typeof card==="string" ? card : "").catch(saveError);
    this.clock = new ActiveReading();
    this.jumps = new ReaderJumps();
    this.labels.clear();
    this.failedPreloads.clear();
    this.tts?.stop();
    this.closeTools();
    this.pill.hidden = this.back.hidden = true;
    this.contentEl.toggleClass("is-immersive", immersive(this.compact,"open"));
    this.disposePdf();
    this.disposeChapter();
    void this.lease?.release();
    this.lease=undefined;
    this.book = undefined;
    this.toc.empty();
    this.search = new ReaderSearch(this.toc, () => this.searchSource(), hit => void this.searchJump(hit));
    this.path = path;
    this.contentEl.toggleClass("is-pdf",/\.pdf$/i.test(path));
    this.applyLayout();
    this.card = typeof card === "string" ? card : "";
    this.elapsed = 0;
    this.title = paper?.title ?? (typeof title === "string" ? title : "");
    this.contentEl.toggleClass("is-standalone", !!paper);
    this.contentEl.toggleClass("is-external", !!externalPath);
    this.annotations.bind(this.card ? {path:this.card, title:this.title, ebook:path} : undefined, paper);
    this.heading.setText(this.getDisplayText());
    this.contentEl.win.requestAnimationFrame(()=>this.fullscreen?.());
    this.viewport.setText("正在打开电子书…");
    const generation = ++this.generation;
    try {
      if (externalPath) {
        const key=await sha256Hex(externalPath);
        const downloadStart=performance.now();
        const source=await readExternalBook(this.app,externalPath);
        timing.downloadMs=performance.now()-downloadStart;timing.size=source.size;
        if (generation!==this.generation) return source.close();
        this.external={path:externalPath,key,source};
        this.viewport.dataset.cache="miss";
        this.viewport.dataset.source="external";
        if (source.format==="pdf") await this.openPdf(this.external.backend=new PdfBackend(source),generation);
        else await this.openEpub(EpubBook.open(source),generation);
        if (this.external?.source===source) {
          await this.flush(true);
          this.app.workspace.requestSaveLayout();
        }
        return;
      }
      const statStart=performance.now();
      let stat = await pendingStat;
      timing.statMs=performance.now()-statStart;
      if (generation !== this.generation) return;
      if (!stat && !isPrivatePath(path)) {
        const controller = this.download = new AbortController();
        const downloadStart = performance.now();
        this.status.setText("");
        try {
          const ready = await downloadBook(this.viewport, this.title, controller,
            progress => this.library.ensureAsset(path, controller.signal, false, progress),
            () => { if (generation === this.generation) void this.loadBook(this.getState(), fromBinding); });
          if (!ready || generation !== this.generation) return;
        } finally {
          timing.downloadMs = performance.now() - downloadStart;
          if (this.download === controller) this.download = undefined;
        }
        stat=await adapter.stat(path);
      }
      if (stat?.type !== "file") throw new Error("未找到电子书文件");
      if (generation !== this.generation) return;
      await migrated;
      timing.migrateMs=performance.now()-migrateStart;
      if (generation !== this.generation) return;
      this.elapsed = this.library.readingMinutes(this.card,path);
      const lease=this.lease=this.library.recent.acquire(path,stat);
      const {entry}=lease;
      timing.size=stat.size;
      timing.cache=lease.hit?"hit":"miss";
      timing.source=entry.source.direct?"disk":"adapter";
      this.viewport.dataset.cache=lease.hit ? "hit" : "miss";
      this.viewport.dataset.source=entry.source.direct ? "disk" : "adapter";
      if (/\.pdf$/i.test(path)) {
        await this.openPdf(entry.pdf ??= new PdfBackend(entry.source),generation);
        return;
      }
      await this.openEpub(entry.epub ??= EpubBook.open(entry.source),generation);
    } catch (error) {
      if (generation !== this.generation) return;
      this.failure(error);
      if (externalPath) {
        new Notice(error instanceof Error ? error.message : "无法打开本机电子书");
        if (input.externalPath) this.leaf.detach();
      }
    } finally {
      if (this.timing===timing) {
        this.logger.debug("Book open timings",{format:timing.format,size:timing.size,cache:timing.cache,source:timing.source,spineIndex:timing.spineIndex,
          statMs:Math.round(timing.statMs),downloadMs:Math.round(timing.downloadMs),migrateMs:Math.round(timing.migrateMs),openMs:Math.round(timing.openMs),navigateMs:Math.round(timing.navigateMs),totalMs:Math.round(performance.now()-timing.start)});
        this.timing=undefined;
      }
    }
  }

  private async openEpub(pending:Promise<EpubBook>,generation:number):Promise<void> {
    const openStart=performance.now();
    const book=await pending;
    if(this.timing)this.timing.openMs=performance.now()-openStart;
    if (generation!==this.generation) return;
    const saved=this.external ? this.local.externalProgress(this.external.path) : this.local.get(this.path);
    this.book=book;
    this.heading.setText(this.card && book.title ? book.title : this.getDisplayText());
    this.renderToc(this.search!.outline,book.toc);
    await this.navigate({spineIndex:Math.min(saved?.spineIndex ?? 0,book.spine.length-1)},saved?.ratio);
    if (this.book===book) this.tick(true);
  }

  private async openPdf(backend:PdfBackend,generation:number):Promise<void> {
    const saved=this.external ? this.local.externalProgress(this.external.path) : this.local.get(this.path);
    const pdf = this.pdf = new PdfReader(this.viewport,()=>{
      this.pdfReady = true;
      this.update();
      this.queueSave();
    },e=>{if (generation===this.generation) this.failure(e);});
    this.annotations.displayPdf(pdf);
    pdf.setAutoCrop(!!this.prefs.pdfAutoCrop);
    const outline=this.search!.outline;
    const openStart=performance.now();
    await pdf.open(backend,this.paged,saved?.page ?? 1,saved?.ratio ?? 0,this.prefs.pdfZoomMode==="fit"?1:this.prefs.pdfZoom,items=>{
      if (generation===this.generation && pdf===this.pdf) this.pdfToc(outline,items,false);
    });
    if(this.timing)this.timing.openMs=performance.now()-openStart;
    if (generation !== this.generation || pdf !== this.pdf) return;
    this.pdfToc(outline,[]);
    this.tick(true);
  }

  private async collectPdf(): Promise<void> {
    if ((!this.pdfReady && !this.current) || this.card || this.collect.disabled) return;
    const generation = this.generation;
    this.collect.disabled = true;
    try {
      if (this.external) {
        const source=this.external.source;
        const book=await this.library.collectExternalBook(this.title,source);
        if (this.closed || this.external?.source!==source) return;
        if (this.pdf && this.pdfReady) await this.local.savePdf(book.ebook,this.pdf.page,this.pdf.ratio,this.pdf.count,book.path);
        else if (this.current && this.book) await this.local.save(book.ebook,this.current.spineIndex,this.ratio,this.book.spine.length,book.path);
        else return;
        if (this.closed || this.external?.source!==source) return;
        await this.loadBook({path:book.ebook,title:book.title,card:book.path},true);
        this.app.workspace.requestSaveLayout();
        new Notice(`已收录到私人书架：${book.path}`);
        return;
      }
      const book = await this.library.collectBook(this.path);
      await this.local.markdown?.relocate(book.ebook,book.ebook,book.path,true);
      if (this.closed || generation !== this.generation) return;
      this.card = book.path;
      this.title = book.title;
      this.heading.setText(book.title);
      this.clock = new ActiveReading();
      this.elapsed = this.library.readingMinutes(book.path);
      this.closeTools();
      this.contentEl.removeClass("is-standalone");
      this.annotations.bind(book);
      this.app.workspace.requestSaveLayout();
      new Notice(`已收录到书架：${book.path}`);
    } catch (error) { new Notice(error instanceof Error ? error.message : "收录失败"); }
    finally { this.collect.disabled = false; }
  }

  onOpen(): Promise<void> {
    const root = this.contentEl;
    root.empty();
    root.addClass("tc-reader");
    const top = root.createDiv({ cls: "tc-reader-top" });
    const contents = control(top, "目录", "list-tree", () => this.togglePanel(this.toc));
    this.heading = top.createEl("strong");
    this.mode = control(top, "切换阅读模式", "scroll-text", () => this.configure({ mode: this.paged ? "scrolled" : "paginated" }));
    this.columns = control(top, "切换单双栏", "columns-2", () => this.configure({ columns: this.prefs.columns === 1 ? 2 : 1 }));
    this.annotations = this.addChild(new ReaderAnnotations(this.app,this.library,root,top,note=>{this.remember();return this.jump(note);},()=>{
      this.closeTools();
    },this.ai));
    this.register(this.local.subscribe((path, remote) => {
      if (!remote || this.closed || this.path !== path) return;
      const saved = this.local.get(path);
      if (!saved) {
        window.clearTimeout(this.saveTimer);
        this.dirty = false;
        return;
      }
      // A pending local page turn is newer than the last persisted snapshot.
      if (this.dirty) return;
      if (this.pdfReady && this.pdf && saved.page !== undefined && saved.page <= this.pdf.count) {
        this.pdf.go(saved.page, undefined, saved.ratio);
      } else if (this.current && this.book && saved.spineIndex !== undefined && saved.spineIndex < this.book.spine.length) {
        void this.navigate({spineIndex:saved.spineIndex},saved.ratio);
      }
    }));
    this.register(this.library.onBindingChange(async(card,previous,path)=>{
      if (this.card!==card || this.path!==previous || this.closed) return;
      // processFrontMatter has committed the new hash; the metadata index can
      // still report the old private binding until its next change event.
      await this.loadBook({card,path,title:this.title},true);
      this.app.workspace.requestSaveLayout();
    }));
    this.register(this.local.onEbookRename(renames => {
      if (this.external || this.closed) return;
      const next = renames.get(this.path);
      if (!next) return;
      this.path = next;
      if (this.deferredState) this.deferredState = {...this.deferredState,path:next};
      this.lease?.entry.source.move(next);
      if (this.card) this.annotations.moved({path:this.card,title:this.title,ebook:next});
      this.app.workspace.requestSaveLayout();
    }));
    this.register(this.library.onBookMove((from, to) => {
      if (this.card !== from.path || this.path !== from.ebook) return;
      this.card = to.path;
      this.path = to.ebook;
      this.lease?.entry.source.move(to.ebook);
      this.annotations.moved(to);
      this.app.workspace.requestSaveLayout();
    }));
    const type = control(top, "排版", "type", () => this.togglePanel(this.settings));
    this.ttsButton = control(top, "听书", "headphones", () => {
      if (!this.closed) void (this.tts ??= this.createTts()).toggle();
    });
    this.ttsButton.setAttr("aria-pressed", "false");
    type.addClass("tc-epub-only");
    this.columns.addClass("tc-epub-only");
    const pdfToggle = (key:"pdfAutoCrop"|"pdfDarkFilter", label:string, icon:string) => {
      const button = control(top,label,icon,()=>{
        const enabled = !this.prefs[key];
        if (key === "pdfDarkFilter") { this.choosePaper(enabled ? "night" : "white"); return; }
        this.prefs = {...this.prefs,[key]:enabled};
        button.setAttr("aria-pressed",String(enabled));
        this.pdf?.setAutoCrop(enabled);
        void this.local.configure({[key]:enabled}).catch(saveError);
      });
      button.addClass("tc-pdf-only");
      button.setAttr("aria-pressed",String(!!this.prefs[key]));
    };
    pdfToggle("pdfAutoCrop","自动切白边","crop");
    pdfToggle("pdfDarkFilter","深色护眼","moon");
    root.toggleClass("is-pdf-dark",!!this.prefs.pdfDarkFilter);
    const box = control(top,"框选批注","scan",()=>undefined);
    box.addClass("tc-pdf-only");
    this.collect = control(top,"收录到书架","book-plus",()=>void this.collectPdf());
    this.collect.addClass("tc-pdf-collect");
    control(top,"用原生打开","external-link",()=>{
      const file = this.app.vault.getFileByPath(this.path);
      if (!file) { new Notice("未找到电子书文件"); return; }
      void this.app.workspace.getLeaf("tab").openFile(file).catch(()=>new Notice("无法打开原生阅读器"));
    }).addClass("tc-pdf-only","tc-native-pdf");
    control(top, "关闭阅读", "x", () => this.leaf.detach());
    this.settings = root.createDiv({ cls: "tc-reader-settings" });
    this.settings.hidden = true;
    const setting = (label: string, key: "fontSize" | "lineHeight" | "maxWidth" | "margin", min: number, max: number, step: number, ends?:[string,string]) => {
      const row = this.settings.createDiv({cls:"tc-type-row tc-epub-only"});
      row.dataset.setting = key;
      row.createSpan({text:label});
      const minus = control(row,`减小${label}`,"minus",()=>{input.stepDown();change();});
      const input = row.createEl("input", { type: "range", attr: { min, max, step, name: key, value: this.prefs[key],"aria-label":label } });
      const plus = control(row,`增大${label}`,"plus",()=>{input.stepUp();change();});
      if (ends) { minus.setText(ends[0]); plus.setText(ends[1]); }
      const output = row.createEl("output", { text: String(this.prefs[key]) });
      const refresh = () => {
        minus.disabled = input.valueAsNumber<=min; plus.disabled = input.valueAsNumber>=max;
        output.setText(input.value);
        input.setCssProps({"--tc-progress":`${100*(input.valueAsNumber-min)/(max-min)}%`});
      };
      const change = () => { refresh(); this.configure({ [key]: input.valueAsNumber }); };
      input.oninput = change;refresh();
    };
    setting("字号", "fontSize", 14, 32, 1);
    setting("边距", "margin", 8, 40, 2,["小","大"]);
    setting("行距", "lineHeight", 1.3, 2.5, 0.1,["紧","松"]);
    setting("行宽", "maxWidth", 420, 1200, 20);
    const pills = this.settings.createDiv({cls:"tc-type-pills tc-epub-only"});
    const font = pills.createEl("button",{attr:{"aria-label":"字体"}});
    font.onclick = () => this.configure({font:this.prefs.font === "default" ? "sans" : this.prefs.font === "sans" ? "serif" : "default"});
    const indent = pills.createEl("button",{attr:{"aria-label":"首行缩进"}});
    indent.onclick = () => this.configure({indent:!this.prefs.indent});
    pills.createEl("button",{attr:{"aria-label":"翻页方式"}}).onclick = () => this.mode.click();
    this.toc = root.createEl("nav", { cls: "tc-reader-toc", attr: { "aria-label": "章节目录" } });
    this.toc.hidden = true;
    this.viewport = root.createDiv({ cls: "tc-reader-viewport", attr: Platform.isAndroidApp ? { inputmode: "none" } : { tabindex: 0 } });
    if (Platform.isAndroidApp) {
      const clearPreviousEditor = () => {
        if (this.app.workspace.getActiveViewOfType(BookReaderView) === this && !root.contains(root.ownerDocument.activeElement)) {
          blurAndroidEditor(root.ownerDocument);
        }
      };
      this.registerEvent(this.app.workspace.on("active-leaf-change", clearPreviousEditor));
      clearPreviousEditor();
      this.registerDomEvent(this.viewport, "pointerdown", () => blurAndroidEditor(root.ownerDocument), { capture: true });
    }
    this.annotations.bindRegion(this.viewport,box);
    const bottom = root.createDiv({ cls: "tc-reader-bottom" });
    this.previous = control(bottom, "上一页", "chevron-left", () => this.turn(-1));
    this.status = bottom.createSpan({ attr: { "aria-live": "polite" } });
    this.next = control(bottom, "下一页", "chevron-right", () => this.turn(1));
    const zoom = bottom.createDiv({cls:"tc-pdf-only tc-pdf-zoom"});
    const scale = (delta:number,event?:WheelEvent)=>{
      if (!this.pdfReady || !this.pdf) return;
      this.pdf.scale(delta,event);
      this.prefs = {...this.prefs,pdfZoomMode:delta?"custom":"fit",pdfZoom:this.pdf.percent/100};
      void this.local.configure({pdfZoomMode:this.prefs.pdfZoomMode,pdfZoom:this.prefs.pdfZoom}).catch(saveError);
    };
    control(zoom,"缩小","minus",()=>scale(-25));
    control(zoom,"适应宽度","move-horizontal",()=>scale(0));
    control(zoom,"放大","plus",()=>scale(25));
    this.buildTools(top, bottom, contents, type, zoom);
    const activity = () => this.tick(true);
    for (const key of ["pointerdown","keydown","touchmove","wheel"] as const) this.registerDomEvent(root,key,activity,{capture:true,passive:true});
    this.registerInterval(window.setInterval(()=>this.tick(),5000));
    this.registerDomEvent(root.ownerDocument,"visibilitychange",()=>{
      this.tick();
      if (!root.ownerDocument.hidden) this.tts?.handleVisibilityReturn();
    });
    this.registerEvent(this.app.workspace.on("active-leaf-change",()=>{
      this.resumeDeferredBook();
      this.tick();
    }));
    this.registerDomEvent(root.ownerDocument,"selectionchange",()=>{
      const s = root.ownerDocument.getSelection();
      if (!this.compact || !s || s.isCollapsed || !this.viewport.contains(s.anchorNode)) return;
      this.closeTools();
      this.pill.hidden = true;
      root.toggleClass("is-immersive",immersive(this.compact,"select"));
    });
    let amount = 0, previous = -Infinity, lastTurn = -Infinity;
    this.registerDomEvent(this.viewport,"wheel",event=>{
      if (!event.deltaY) return;
      if (event.ctrlKey || event.metaKey) {
        if (this.pdf) { event.preventDefault();event.stopPropagation();scale(event.deltaY<0 ? 10 : -10,event); }
        return;
      }
      if (!this.paged || !this.book || event.altKey) return;
      event.preventDefault();
      const now = event.timeStamp;
      if (now-lastTurn<320) return;
      if (now-previous>180 || amount*event.deltaY<0) amount=0;
      previous=now;
      amount+=event.deltaY*(event.deltaMode===1?20:event.deltaMode===2?this.viewport.clientHeight:1);
      if (Math.abs(amount)>=42) {this.turn(Math.sign(amount));lastTurn=now;amount=0;}
    },{passive:false});
    this.applyLayout();
    this.viewport.onscroll = () => {
      if (this.pdf) { this.pdf.scrolled(); this.tts?.scheduleRepaint(); return; }
      if (!this.current || !this.viewport.clientWidth) return;
      if (!this.paged) this.followScroll();
      this.ratio = this.measure();
      this.update();
      this.queueSave();
      this.tts?.scheduleRepaint();
    };
    this.registerDomEvent(root.ownerDocument, "keydown", event => {
      if (this.app.workspace.getActiveViewOfType(BookReaderView) !== this || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
      if ((event.target as Element)?.closest?.("input,textarea,select,[contenteditable=true]")) return;
      if (event.key === "Escape") { this.annotations.close(); this.closeTools(); root.removeClass("is-immersive"); return; }
      if (!["ArrowLeft", "ArrowRight", "PageDown", "PageUp"].includes(event.key)) return;
      event.preventDefault();
      this.turn(event.key === "ArrowLeft" || event.key === "PageUp" ? -1 : 1);
    });
    const grips = Platform.isAndroidApp ? sentenceHandles(this.viewport,root) : undefined;
    if (grips) {
      this.registerDomEvent(root.ownerDocument,"selectionchange",grips.paint);
      this.registerDomEvent(this.viewport,"scroll",grips.paint);
    }
    const delay = 320;
    let pending: { event: MouseEvent; timer: number } | undefined;
    const cancelTap = () => {
      if (pending) root.win.clearTimeout(pending.timer);
      pending = undefined;
    };
    this.register(cancelTap);
    const textTarget = (event: MouseEvent) => !this.viewport.hasClass("is-boxing") &&
      !(event.target as Element).closest("a,button,input,textarea,[contenteditable=true]");
    const doubleTap = (event: MouseEvent) => {
      cancelTap();
      if (!textTarget(event)) return;
      // Let WebView finish its own word selection before expanding the range.
      root.win.requestAnimationFrame(()=>{
        if (this.viewport.isConnected && this.viewport.contains(event.target as Node)) {
          const range = selectSentence(this.viewport,event.clientX,event.clientY);
          if (range) grips?.show(range);
        }
      });
    };
    const tap = (event: MouseEvent) => {
      const last = pending?.event;
      cancelTap();
      if (last && event.timeStamp-last.timeStamp < delay && Math.hypot(event.clientX-last.clientX,event.clientY-last.clientY)<24 && textTarget(event)) {
        doubleTap(event);
        return;
      }
      if (!root.ownerDocument.getSelection()?.isCollapsed) return;
      if (this.annotations.tap(event)) return;
      const link = (event.target as Element).closest("a");
      if (link) {
        const dest = [...this.chapters.values()].find(c=>c.root.contains(link))?.links.get(link);
        if (dest) void this.navigate(dest);
        return;
      }
      if ([this.settings,this.toc,this.theme,this.progress].some(p=>!p.hidden)) { this.closeTools(); return; }
      if (!textTarget(event)) return;
      pending = {event,timer:root.win.setTimeout(()=>{
        pending = undefined;
        const rect = this.viewport.getBoundingClientRect();
        if (!start && root.ownerDocument.getSelection()?.isCollapsed) root.toggleClass("is-immersive",immersive(this.compact,"tap",root.hasClass("is-immersive"),(event.clientX-rect.left)/rect.width));
      },delay)};
    };
    // WebViews may omit the compatibility click immediately following a swipe.
    let start: PointerEvent | undefined;
    let handledTouch = false;
    this.viewport.onpointerdown = event => {
      handledTouch = event.pointerType === "touch";
      start = handledTouch && event.isPrimary && !this.viewport.hasClass("is-boxing") ? event : undefined;
    };
    this.viewport.onpointercancel = () => { start = undefined; cancelTap(); };
    // Keep horizontal page swipes out of the mobile workspace drawer.
    const keepSwipe = (event: TouchEvent) => {
      if (this.paged && (!this.pdf || this.pdf.percent<=100)) event.stopPropagation();
    };
    this.registerDomEvent(this.viewport,"touchstart",keepSwipe,{passive:true});
    this.registerDomEvent(this.viewport,"touchmove",keepSwipe,{passive:true});
    this.viewport.onpointerup = event => {
      if (!start || event.pointerId !== start.pointerId) return;
      const dx = event.clientX - start.clientX, dy = event.clientY - start.clientY;
      const elapsed = event.timeStamp - start.timeStamp;
      start = undefined;
      if ((event.target as Element).closest("button")) return;
      if (elapsed < 500 && Math.hypot(dx, dy) < 12) { tap(event); return; }
      cancelTap();
      if (!root.ownerDocument.getSelection()?.isCollapsed) return;
      if (this.paged && Math.abs(dx) >= 45 && Math.abs(dx) >= 1.6 * Math.abs(dy) && (!this.pdf || this.pdf.percent<=100)) this.turn(dx < 0 ? 1 : -1);
    };
    this.viewport.onclick = event => {
      if ((event.target as Element).closest("a")) event.preventDefault();
      if (!handledTouch || event.detail === 0) tap(event);
    };
    this.viewport.ondblclick = event => { if (!handledTouch) doubleTap(event); };
    const resize = new ResizeObserver(() => {
      if (this.pdf) this.pdf.resize();
      else this.position(this.ratio);
      grips?.paint();
      this.tts?.scheduleRepaint();
    });
    resize.observe(this.viewport);
    this.register(() => resize.disconnect());
    // Workspace panes can establish their own containing block for fixed content.
    // Use the top layer on narrow WebViews without moving the view out of its leaf,
    // and attach a body-level cover marker so Obsidian mobile's native chrome hides cleanly.
    const narrow = root.win.matchMedia("(max-width: 640px)");
    let chromeCover: HTMLDivElement | null = null;
    const clearChromeCover = () => {
      chromeCover?.remove();
      chromeCover = null;
    };
    const fullscreen = () => {
      const activeFullscreen = root.isConnected && (Platform.isMobile || narrow.matches) && this.app.workspace.getActiveViewOfType(BookReaderView) === this;
      if (activeFullscreen) {
        if (typeof root.showPopover === "function" && !root.matches(":popover-open")) {
          root.setAttribute("popover", "manual");
          root.showPopover();
        }
        if (!chromeCover || !chromeCover.isConnected) {
          chromeCover = root.ownerDocument.body.createDiv({
            cls: "tc-reader-chrome-cover",
            attr: { "data-covers-native-chrome": "1", "aria-hidden": "true" }
          });
        }
      } else {
        if (typeof root.showPopover === "function") root.removeAttribute("popover");
        clearChromeCover();
      }
    };
    this.registerEvent(this.app.workspace.on("active-leaf-change", fullscreen));
    this.fullscreen = fullscreen;
    narrow.addEventListener("change", fullscreen);
    this.register(() => {
      this.fullscreen = undefined;
      narrow.removeEventListener("change", fullscreen);
      if (typeof root.showPopover === "function") root.removeAttribute("popover");
      clearChromeCover();
    });
    fullscreen();
    return Promise.resolve();
  }

  private tick(interaction = false, stop = false): void {
    const listening = !stop && !this.closed && !!(this.current || this.pdfReady) && !!this.tts?.isPlaying;
    const visible = listening || (!stop && !this.closed && !this.contentEl.ownerDocument.hidden && !!(this.current || this.pdfReady) &&
      this.app.workspace.getActiveViewOfType(BookReaderView) === this);
    const delta = this.clock.sample(Date.now(),visible,interaction || listening);
    if (!delta || this.external || !this.path) return;
    const clock = this.clock;
    void this.library.addReadingMinutes(this.card,this.path,delta).then(value=>{
      if (clock !== this.clock) return;
      this.elapsed = value;
      this.minutes.setText(durationLabel(value));
    }).catch(()=>new Notice("无法更新阅读时长"));
  }

  private closeTools(): void {
    this.search?.cancel();
    this.toc.hidden = this.settings.hidden = this.progress.hidden = this.theme.hidden = true;
    this.dragging = false;
  }

  private togglePanel(panel: HTMLElement): void {
    const show = panel.hidden;
    this.closeTools();
    this.annotations.close();
    this.pill.hidden = true;
    if (!show) return;
    panel.hidden = false;
    if (panel === this.toc && this.search?.outline.hidden) panel.querySelector<HTMLButtonElement>(".tc-book-tabs button")?.click();
    if (panel === this.progress) {
      this.elapsed = this.library.readingMinutes(this.card,this.path);
      this.minutes.setText(durationLabel(this.elapsed));
      this.count.setText(`${this.annotations.noteCount} 条`);
      this.update();
    }
  }

  private buildTools(top:HTMLElement, bottom:HTMLElement, contents:HTMLButtonElement, type:HTMLButtonElement, zoom:HTMLElement): void {
    const root = this.contentEl;
    this.faintTitle = root.createSpan({cls:"tc-faint tc-faint-title"});
    this.faintPage = root.createSpan({cls:"tc-faint tc-faint-page"});
    this.theme = root.createDiv({cls:"tc-reader-sheet tc-reader-theme"});
    const colors = this.theme.createDiv({cls:"tc-reader-colors"});
    for (const id of Object.keys(papers) as Paper[]) {
      const color = colors.createEl("button",{attr:{"data-paper":id,"aria-label":papers[id]}});
      color.createEl("strong",{text:"Aa"});
      color.createSpan({text:papers[id]});
      color.onclick = () => this.choosePaper(id);
    }
    this.progress = root.createDiv({cls:"tc-reader-sheet tc-reader-progress"});
    this.progress.hidden = this.theme.hidden = true;
    const stats = this.progress.createDiv({cls:"tc-reader-stats"});
    const stat = (label:string) => {
      const cell = stats.createDiv();
      cell.createSpan({text:label});
      return cell.createEl("strong");
    };
    this.percent = stat("阅读进度"); this.minutes = stat("累计阅读时长"); this.count = stat("笔记");
    this.slider = this.progress.createEl("input",{type:"range",attr:{min:0,max:10000,"aria-label":"阅读进度"}});
    this.slider.oninput = () => {
      this.dragging = true;
      this.slider.setCssProps({"--tc-progress":`${this.slider.valueAsNumber/100}%`});
      this.percent.setText(`${Math.round(this.slider.valueAsNumber/100)}%`);
    };
    this.slider.onchange = () => {
      this.dragging = false;
      const fraction = this.slider.valueAsNumber / 10000;
      if (this.pdf && this.pdfReady) this.seek({index:Math.max(0,Math.round(fraction*this.pdf.count)-1),ratio:0});
      else if (this.book) this.seek(chapterPosition(fraction,this.book.spine.length));
    };
    this.slider.onpointercancel = () => { this.dragging = false; this.update(); };
    const jump = (parent:HTMLElement, cls:string) => {
      const button = parent.createEl("button",{cls,text:"上次读到这里"});
      button.hidden = true;
      button.onclick = () => { if (this.jumps.jumpBackTarget) this.seek(this.jumps.jumpBackTarget); };
      return button;
    };
    this.back = jump(this.progress,"tc-reader-return");
    this.pill = jump(root,"tc-reader-pill");
    const progress = control(bottom,"进度","sliders-horizontal",()=>this.togglePanel(this.progress));
    const theme = control(top,"主题","palette",()=>this.togglePanel(this.theme));
    const get = (label:string) => top.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
    const notes = get("批注"), team = get("全队共读"), crop = get("自动切白边"), dark = get("深色护眼"), close = get("关闭阅读");
    const thumb = root.createDiv({cls:"tc-thumb"});
    const keys = [contents,notes,progress,theme,type];
    const captions = ["目录","笔记","进度","主题","排版"];
    const layout = this.settings.createDiv({cls:"tc-reader-layout"});
    const media = root.win.matchMedia("(max-width: 640px)");
    const adapt = () => {
      this.compact = Platform.isMobile || media.matches;
      this.closeTools();
      root.toggleClass("is-compact",this.compact);
      root.toggleClass("is-immersive",immersive(this.compact,"open"));
      setIcon(close,this.compact ? "arrow-left" : "x");
      type.toggleClass("tc-epub-only",!this.compact);
      keys.forEach((key,i)=>{
        key.querySelector("span.tc-key-label")?.remove();
        if (this.compact) key.createSpan({cls:"tc-key-label",text:captions[i]});
      });
      if (this.compact) {
        top.prepend(close);
        thumb.append(...keys);
        layout.append(this.mode,this.columns,crop,zoom);
        this.mode.addClass("tc-pdf-only");
        this.mode.hidden = false;
        this.mode.setText(this.paged ? "滚动" : "分页");
        this.theme.append(dark);
        this.annotations.compactTeam(true);
      } else {
        this.annotations.compactTeam(false);
        this.mode.removeClass("tc-pdf-only");
        setIcon(this.mode,this.paged ? "scroll-text" : "book-open");
        top.prepend(contents);
        this.heading.after(this.mode,this.columns,team,notes,this.ttsButton,type,crop,dark);
        top.append(close);
        bottom.append(zoom,progress);
      }
    };
    adapt();
    media.addEventListener("change",adapt);
    this.register(()=>media.removeEventListener("change",adapt));
  }

  private remember(): void {
    if (this.pdfReady && this.pdf) this.jumps.exchange({index:this.pdf.page-1,ratio:this.pdf.ratio,left:this.viewport.scrollLeft});
    else if (this.current) this.jumps.exchange({index:this.current.spineIndex,ratio:this.ratio});
    else return;
    this.back.hidden = false;
    this.pill.hidden = !this.progress.hidden;
    this.contentEl.win.clearTimeout(this.pillTimer);
    this.pillTimer = this.contentEl.win.setTimeout(()=>{this.pill.hidden=true;},6500);
  }

  private seek(spot:ReaderSpot): void {
    this.remember();
    if (this.pdfReady) {
      if (!this.ttsNavigating) this.tts?.handleExternalNavigation();
      this.pdf?.go(spot.index+1,undefined,spot.ratio,spot.left);
    } else void this.navigate({spineIndex:spot.index},spot.ratio);
  }

  private searchSource(): SearchSource | undefined {
    const pdf = this.pdf, book = this.book, doc = this.contentEl.ownerDocument;
    if (pdf && this.pdfReady) return {count:pdf.count,label:i=>`第 ${i+1} 页`,load:i=>pdf.searchText(i)};
    if (book) return {count:book.spine.length,label:i=>this.labels.get(i) ?? `第 ${i+1} 章`,load:async i=>{
      const chapter = await book.chapter(i,doc);
      try { return chapter.root.textContent ?? ""; }
      finally { chapter.dispose(); }
    }};
    return undefined;
  }

  private async searchJump(hit:SearchHit): Promise<void> {
    this.closeTools();
    if (this.pdfReady) { this.seek({index:hit.index,ratio:0}); return; }
    this.remember();
    const book = this.book;
    await this.navigate({spineIndex:hit.index});
    if (book !== this.book || this.current?.spineIndex !== hit.index) return;
    const range = this.locate({spineIndex:hit.index,start:hit.start,end:hit.start+hit.match.length});
    if (range) this.revealRange(range);
  }

  private showProgress(fraction:number,chapter:string,detail:string):void {
    const text = `${Math.round(fraction*100)}%`;
    this.faintTitle.setText(chapter);
    this.faintPage.setText(detail || text);
    if (!this.dragging) {
      this.slider.valueAsNumber = Math.round(fraction*10000);
      this.slider.setCssProps({"--tc-progress":text});
      this.slider.setAttr("aria-valuetext",text);
      this.percent.setText(text);
    }
  }

  private get paged(): boolean { return this.prefs.mode === "paginated"; }
  private get extent(): number {
    const v = this.viewport;
    if (this.paged) return Math.max(0,v.scrollWidth-v.clientWidth);
    if (!this.current) return 0;
    const last = this.current.spineIndex+1===this.book?.spine.length;
    return Math.max(0,this.current.root.offsetHeight-(last?v.clientHeight:0));
  }

  private measure(): number {
    const offset = this.paged ? this.viewport.scrollLeft : this.viewport.scrollTop-(this.current?.root.offsetTop ?? 0);
    return this.extent ? Math.min(1, Math.max(0, offset / this.extent)) : 0;
  }

  private choosePaper(paper:Paper):void {
    const change = paperStyle(paper);
    this.prefs = {...this.prefs,...change};
    this.applyLayout();
    void this.local.configure(change).catch(saveError);
  }

  private applyLayout(): void {
    const root = this.contentEl;
    root.dataset.paper = this.prefs.paper;
    root.dataset.font = this.prefs.font;
    root.toggleClass("tc-indent",this.prefs.indent);
    root.toggleClass("is-pdf-dark",!!this.prefs.pdfDarkFilter);
    root.setCssProps({"--tc-page-margin":`${this.prefs.margin}px`});
    root.querySelector('[aria-label="深色护眼"]')?.setAttr("aria-pressed",String(!!this.prefs.pdfDarkFilter));
    this.theme.querySelectorAll("button[data-paper]").forEach(el=>el.setAttr("aria-pressed",String(el.getAttribute("data-paper")===this.prefs.paper)));
    const [font,indent,mode] = Array.from(this.settings.querySelectorAll(".tc-type-pills button"));
    font.setText(`字体 · ${fonts[this.prefs.font]}`);
    indent.setText(`缩进 · ${this.prefs.indent ? "开" : "关"}`);
    indent.setAttr("aria-pressed",String(this.prefs.indent));
    mode.setText(this.paged ? "分页阅读" : "连续滚动");
    root.dataset.mode = this.prefs.mode;
    root.dataset.columns = String(this.prefs.columns);
    root.setCssProps({ "--tc-reader-size": `${this.prefs.fontSize}px`, "--tc-reader-line": String(this.prefs.lineHeight),
      "--tc-reader-width": `${this.prefs.maxWidth}px` });
    this.mode.setAttr("aria-label", this.paged ? "连续滚动" : "分页阅读");
    if (this.compact) this.mode.setText(this.paged ? "滚动" : "分页");
    else setIcon(this.mode, this.paged ? "scroll-text" : "book-open");
    this.columns.hidden = !this.paged;
    this.columns.setAttr("aria-pressed", String(this.prefs.columns === 2));
    this.previous.setAttr("aria-label", this.paged || root.hasClass("is-pdf") ? "上一页" : "上一章");
    this.next.setAttr("aria-label", this.paged || root.hasClass("is-pdf") ? "下一页" : "下一章");
  }

  private configure(change: Partial<ReadingPreferences>): void {
    this.prefs = { ...this.prefs, ...change };
    void this.local.configure(change).catch(saveError);
    this.applyLayout();
    if (this.pdf) { this.pdf.layout(this.paged); return; }
    if (change.mode && this.current) {
      if (this.paged) this.trimWindow(0);
    }
    this.position(this.ratio);
  }

  private pdfToc(parent: HTMLElement, entries: PdfOutline[],showJump=true): void {
    if (showJump && parent === this.search?.outline) {
      const row = parent.createEl("form",{cls:"tc-pdf-goto"});
      const count = this.pdf?.count ?? 1;
      const input = row.createEl("input",{type:"number",placeholder:`输入页码 (1-${count})`,attr:{min:1,max:count,"aria-label":"页码",inputmode:"numeric"}});
      row.createEl("button",{type:"submit",text:"跳转"});
      input.onkeydown = event => {
        if (event.key !== "Enter" || event.isComposing) return;
        event.preventDefault();
        row.requestSubmit();
      };
      row.onsubmit = e=>{
        e.preventDefault();
        if (!input.value) return;
        if (Platform.isAndroidApp) input.blur();
        this.closeTools();
        this.seek({index:input.valueAsNumber-1,ratio:0});
      };
    }
    if (!entries.length) return;
    const list = parent.createEl("ol");
    for (const entry of entries) {
      const row = list.createEl("li");
      const button = row.createEl("button",{text:entry.title});
      button.disabled = !entry.dest;
      button.onclick = ()=>{
        this.closeTools();
        this.remember();
        void this.pdf?.destination(entry.dest).catch(()=>new Notice("无法定位该目录项"));
      };
      if (entry.items?.length) this.pdfToc(row,entry.items);
    }
  }

  private renderToc(parent: HTMLElement, entries: TocEntry[]): void {
    const list = parent.createEl("ol");
    for (const entry of entries) {
      const row = list.createEl("li");
      const button = row.createEl("button", { text: entry.label, attr: { "data-index": entry.spineIndex } });
      if (!this.labels.has(entry.spineIndex)) this.labels.set(entry.spineIndex,entry.label);
      button.onclick = () => { this.closeTools(); this.remember(); void this.navigate(entry); };
      if (entry.children.length) this.renderToc(row, entry.children);
    }
  }

  private async navigate(target: ReadingTarget, ratio = 0): Promise<void> {
    const book = this.book;
    if (!book || !book.spine[target.spineIndex]) return;
    if (this.current?.spineIndex === target.spineIndex) {
      this.position(ratio, target.anchor);
      this.queueSave();
      return;
    }
    if (!this.ttsNavigating) this.tts?.handleExternalNavigation();
    const generation = ++this.generation;
    void this.flush();
    this.disposeChapter();
    this.viewport.setText("正在载入章节…");
    try {
      const navigateStart=performance.now();
      const chapter = await book.chapter(target.spineIndex, this.contentEl.ownerDocument);
      if (generation !== this.generation) { chapter.dispose(); return; }
      this.failedPreloads.delete(target.spineIndex);
      this.current = chapter;
      this.chapters.set(chapter.spineIndex,chapter);
      chapter.root.dataset.spine = String(chapter.spineIndex);
      this.ratio = ratio;
      this.viewport.replaceChildren(chapter.root);
      this.annotations.display(chapter);
      this.position(ratio, target.anchor);
      this.queueSave();
      this.search?.outline.querySelectorAll("button").forEach(el => el.toggleClass("is-active", Number(el.dataset.index) === target.spineIndex));
      if (!Platform.isAndroidApp) this.viewport.focus({ preventScroll: true });
      for (const image of Array.from(chapter.root.querySelectorAll("img"))) {
        image.onload = () => { if (generation === this.generation) this.position(this.ratio); };
      }
      if (chapter.root.querySelector("img")) this.contentEl.win.requestAnimationFrame(()=>void chapter.loadImages());
      if(this.timing)this.timing.navigateMs+=performance.now()-navigateStart;
      if(this.timing)this.timing.spineIndex=target.spineIndex;
    } catch (error) { if (generation === this.generation) this.failure(error); }
  }

  private trimWindow(radius:number):void {
    const c = this.current;
    if (!c) return;
    // Removing a long chapter can clamp scrollTop before the next layout read.
    const offset = this.viewport.scrollTop - c.root.offsetTop;
    for (const [i,chapter] of this.chapters) if (Math.abs(i-c.spineIndex)>radius) {
      this.chapters.delete(i);chapter.dispose();
    }
    if (!this.paged) this.viewport.scrollTop = c.root.offsetTop + offset;
    this.annotations.display(...this.chapters.values());
  }

  private followScroll():void {
    const v = this.viewport;
    const active = [...this.chapters.values()].filter(c=>c.root.offsetTop<=v.scrollTop+1).sort((a,b)=>b.spineIndex-a.spineIndex)[0];
    if (active && active!==this.current) {
      this.current=active;this.trimWindow(1);
      this.search?.outline.querySelectorAll("button").forEach(el=>el.toggleClass("is-active",Number(el.dataset.index)===active.spineIndex));
    }
    this.preload();
  }

  private preload():void {
    const c=this.current, v=this.viewport;
    if (!c || this.paged || !v.clientHeight) return;
    const pos = v.scrollTop-c.root.offsetTop;
    if (pos<v.clientHeight*1.5) void this.adjacent(c.spineIndex-1);
    if (pos+v.clientHeight*2.5>=c.root.offsetHeight) void this.adjacent(c.spineIndex+1);
  }

  private async adjacent(index:number):Promise<void> {
    const book = this.book, generation=this.generation, pending=this.pending;
    if (!book?.spine[index] || pending.has(index) || this.chapters.has(index) || this.failedPreloads.has(index)) return;
    pending.add(index);
    try {
      const next = await book.chapter(index,this.contentEl.ownerDocument);
      const active=this.current;
      if (!active || this.paged || generation!==this.generation || Math.abs(index-active.spineIndex)!==1) {next.dispose();return;}
      const v = this.viewport;
      const offset = v.scrollTop-active.root.offsetTop;
      next.root.dataset.spine = String(index);
      this.chapters.set(index,next);
      if (index<active.spineIndex) v.prepend(next.root);else v.append(next.root);
      this.annotations.display(...this.chapters.values());
      v.scrollTop=active.root.offsetTop+offset;
      for (const img of Array.from(next.root.querySelectorAll("img"))) img.onload=()=>{
        if (generation===this.generation && this.current && index<=this.current.spineIndex) this.position(this.ratio);
      };
      void next.loadImages();
    } catch {
      if (generation !== this.generation || this.paged || !this.current || Math.abs(index-this.current.spineIndex)!==1) return;
      // Scroll events can fire every frame. Only explicit navigation or reopening
      // the book should retry an unreadable chapter.
      this.failedPreloads.add(index);
      new Notice(`第 ${index+1} 章预载失败，可从目录重试`);
    }
    finally {pending.delete(index);}
  }

  private position(ratio: number, anchor?: string): void {
    const v = this.viewport;
    if (!this.current || !v.clientWidth || !v.contains(this.current.root)) return;
    const dest = anchor && this.current.anchors.get(anchor);
    const bounds = v.getBoundingClientRect();
    let offset = ratio * this.extent + (this.paged ? 0 : this.current.root.offsetTop);
    if (dest) {
      const rect = dest.getBoundingClientRect();
      offset = this.paged ? v.scrollLeft + rect.left - bounds.left : v.scrollTop + rect.top - bounds.top;
    }
    if (this.paged) {
      const width = bounds.width;
      const page = dest ? Math.floor((offset + 1) / width) : Math.round(offset / width);
      v.scrollTo({ left: ratio === 1 && !dest ? this.extent : page * width, top: 0, behavior: "instant" });
    } else v.scrollTo({ top: offset, left: 0, behavior: "instant" });
    this.ratio = this.measure();
    this.preload();
    this.update();
  }

  private turn(direction: number): void {
    if (this.pdf) {
      if (!this.ttsNavigating) this.tts?.handleExternalNavigation();
      this.pdf.go(this.pdf.page+direction);
      return;
    }
    const chapter = this.current;
    if (!chapter) return;
    const v = this.viewport;
    if (this.paged && (direction > 0 ? v.scrollLeft < this.extent - 1 : v.scrollLeft > 1)) {
      const width = v.getBoundingClientRect().width;
      const page = direction > 0 ? Math.floor((v.scrollLeft + 1) / width) + 1 : Math.ceil((v.scrollLeft - 1) / width) - 1;
      v.scrollLeft = page * width;
      this.ratio = this.measure();
      this.queueSave();
      this.update();
    } else void this.navigate({ spineIndex: chapter.spineIndex + direction }, direction < 0 && this.paged ? 1 : 0);
  }

  private update(): void {
    if (this.pdf) {
      const {page,count,percent} = this.pdf;
      this.previous.disabled = page===1;
      this.next.disabled = page===count;
      this.status.setText(`${page} / ${count} 页 · ${percent}%`);
      this.showProgress(page/count,this.getDisplayText(),`${page} / ${count} 页`);
      this.viewport.toggleClass("is-zoomed",percent>100);
      return;
    }
    if (!this.current || !this.book) return;
    const index = this.current.spineIndex;
    this.showProgress((index+this.ratio)/this.book.spine.length,this.labels.get(index) ?? `第 ${index+1} 章`,"");
    this.previous.disabled = index === 0 && (!this.paged || this.ratio === 0);
    this.next.disabled = index === this.book.spine.length - 1 && (!this.paged || this.ratio >= 1 || !this.extent);
    this.status.setText(`第 ${index + 1} / ${this.book.spine.length} 章 · ${Math.round(this.ratio * 100)}%`);
  }

  private queueSave(): void {
    this.dirty = true;
    window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => void this.flush(), 300);
  }

  private async flush(force=false): Promise<void> {
    window.clearTimeout(this.saveTimer);
    if (!this.dirty && !force) return;
    this.dirty = false;
    const saved = this.external ? this.local.externalProgress(this.external.path) : this.local.get(this.path);
    if (this.pdf && this.pdfReady) {
      if (!force && saved?.page === this.pdf.page && saved.pageCount === this.pdf.count && Math.abs(saved.ratio-this.pdf.ratio)<0.0001) return;
      if (this.external) return this.local.saveExternal(this.external.path,this.pdf.page,this.pdf.ratio,this.pdf.count).catch(saveError);
      return this.local.savePdf(this.path,this.pdf.page,this.pdf.ratio,this.pdf.count,this.card).catch(saveError);
    }
    if (!this.current) return;
    if (!force && saved?.spineIndex === this.current.spineIndex && saved.spineCount === this.book?.spine.length && Math.abs(saved.ratio-this.ratio)<0.0001) return;
    if (this.external) return this.local.saveExternal(this.external.path,this.current.spineIndex,this.ratio,this.book!.spine.length).catch(saveError);
    await this.local.save(this.path, this.current.spineIndex, this.ratio, this.book?.spine.length,this.card).catch(saveError);
  }

  locate(range: ReadingRange): Range | undefined { return this.current?.locate(range); }

  async jump(note: Annotation): Promise<void> {
    if (note.kind) {
      if (!this.pdf || !this.pdfReady || note.page > this.pdf.count) {new Notice("无法定位这条批注");return;}
      this.pdf.go(note.page,note);
      return;
    }
    if (this.current?.spineIndex !== note.spine) await this.navigate({spineIndex:note.spine});
    const range = this.locate({spineIndex:note.spine,start:note.start,end:note.end});
    if (!range || range.toString() !== note.quote) {new Notice("原文已变化，无法定位这条批注");return;}
    this.revealRange(range);
  }

  private revealRange(range:Range):void {
    const v = this.viewport;
    const bounds = v.getBoundingClientRect();
    const rect = range.getClientRects()[0];
    if (!rect) return;
    if (this.paged) v.scrollLeft = Math.floor((v.scrollLeft + rect.left - bounds.left + 1) / bounds.width) * bounds.width;
    else v.scrollTop += rect.top - bounds.top - bounds.height * .25;
    this.ratio = this.measure();
    this.update();
    this.queueSave();
    const focus = range.startContainer.parentElement;
    focus?.animate([{backgroundColor:"rgba(246,185,42,.65)"},{backgroundColor:"transparent"}],{duration:1200});
  }

  private visibleEpubOffset(chapter: EpubChapter): number {
    const bounds = this.viewport.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return 0;
    const doc = chapter.root.ownerDocument;
    const walker = doc.createTreeWalker(chapter.root, 4);
    const probe = doc.createRange();
    let offset = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent ?? "";
      const len = text.length;
      if (len && /\S/.test(text)) {
        probe.selectNodeContents(node);
        const rect = probe.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          const visible = this.paged
            ? rect.right > bounds.left + 4 && rect.left < bounds.right - 4 && rect.bottom > bounds.top + 4
            : rect.bottom > bounds.top + 8 && rect.top < bounds.bottom;
          if (visible) return offset;
        }
      }
      offset += len;
    }
    return 0;
  }

  private createTts(): ReaderTts {
    return new ReaderTts({
      root: this.contentEl,
      viewport: this.viewport,
      getBookTitle: () => this.getDisplayText(),
      getSettings: () => this.getSettings?.(),
      getPreferences: () => ({ voice: this.prefs.ttsVoice ?? "zh-CN-YunjianNeural", speed: this.prefs.ttsSpeed ?? 1 }),
      savePreferences: (change) => {
        this.prefs = { ...this.prefs, ...change };
        void this.local.configure(change).catch(saveError);
      },
      getCurrentSource: () => this.ttsSource(),
      advanceChapter: (direction) => this.ttsAdvance(direction),
      revealRange: (range) => this.revealTtsRange(range),
      onStateChange: (active, playing) => {
        this.ttsButton.setAttr("aria-pressed", String(active));
        this.ttsButton.toggleClass("is-active", active);
        this.ttsButton.toggleClass("is-playing", playing);
        this.tick(playing);
      },
      onProgressTick: () => this.tick(true)
    });
  }

  private async ttsSource(): Promise<TtsChapterSource | undefined> {
    if (this.pdf && this.pdfReady) {
      const page = this.pdf.page;
      const text = await this.pdf.searchText(page - 1);
      return { key: `pdf:${page}`, chapterLabel: `第 ${page} 页`, text };
    }
    if (this.current) {
      const chapter = this.current;
      const spineIndex = chapter.spineIndex;
      return {
        key: `epub:${spineIndex}`,
        chapterLabel: this.labels.get(spineIndex) ?? `第 ${spineIndex + 1} 章`,
        text: chapter.root.textContent ?? "",
        locate: (start, end) => chapter.locate({ spineIndex, start, end }),
        initialOffset: this.visibleEpubOffset(chapter)
      };
    }
    return undefined;
  }

  private async ttsAdvance(direction: 1 | -1): Promise<boolean> {
    this.ttsNavigating = true;
    try {
      if (this.pdf && this.pdfReady) {
        const target = this.pdf.page + direction;
        if (target < 1 || target > this.pdf.count) return false;
        this.pdf.go(target);
        this.update();
        this.queueSave();
        return true;
      }
      if (this.current && this.book) {
        const target = this.current.spineIndex + direction;
        if (target < 0 || target >= this.book.spine.length) return false;
        await this.navigate({ spineIndex: target }, direction < 0 && this.paged ? 1 : 0);
        return this.current?.spineIndex === target;
      }
      return false;
    } finally {
      this.ttsNavigating = false;
    }
  }

  private revealTtsRange(range: Range): void {
    const v = this.viewport;
    const bounds = v.getBoundingClientRect();
    const rect = range.getClientRects()[0];
    if (!rect || !bounds.width || !bounds.height) return;
    let moved = false;
    if (this.paged) {
      if (rect.left < bounds.left - 2 || rect.right > bounds.right + 2) {
        v.scrollLeft = Math.floor((v.scrollLeft + rect.left - bounds.left + 1) / bounds.width) * bounds.width;
        moved = true;
      }
    } else {
      const bottomPad = this.tts?.isBarVisible && (!this.compact || !this.contentEl.hasClass("is-immersive")) ? 115 : 32;
      if (rect.top < bounds.top + 20 || rect.bottom > bounds.bottom - bottomPad) {
        v.scrollTop += rect.top - bounds.top - bounds.height * 0.26;
        moved = true;
      }
    }
    if (moved) {
      this.ratio = this.measure();
      this.update();
      this.queueSave();
    }
  }

  private failure(error: unknown): void {
    this.lease?.discard();
    void this.lease?.release();
    this.lease=undefined;
    this.disposePdf();
    this.disposeChapter();
    this.viewport.setText(error instanceof Error ? error.message : "无法打开电子书");
    this.status.setText("读取失败");
  }

  private disposePdf(): void {
    this.pdf?.dispose();
    if (this.external) {
      this.external.backend?.dispose();
      void this.external.source.close().catch(()=>undefined);
      this.external=undefined;
    }
    this.pdf = undefined;
    this.pdfReady = false;
    this.annotations?.displayPdf();
    this.viewport.removeClass("is-boxing","is-zoomed");
  }

  private disposeChapter(): void {
    this.annotations?.display();
    for (const c of this.chapters.values()) c.dispose();
    this.chapters.clear();this.pending = new Set();
    this.current = undefined;
  }

  async onClose(): Promise<void> {
    this.closed = true;
    this.tts?.dispose();
    this.tts = undefined;
    this.download?.abort();
    this.ai?.closeBook(this.contentEl);
    this.tick(false,true);
    this.search?.cancel();
    this.contentEl.win.clearTimeout(this.pillTimer);
    this.generation++;
    const saved = this.flush();
    this.disposePdf();
    this.disposeChapter();
    this.book = undefined;
    await Promise.all([saved,this.lease?.release()]);
    this.lease=undefined;
  }
}
