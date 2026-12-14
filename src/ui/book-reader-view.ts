import { ItemView, Notice, Platform, setIcon, type App, type ViewStateResult, type WorkspaceLeaf } from "obsidian";
import type { AnnotationBook, Annotation } from "../book-annotations";
import { ReaderAnnotations } from "./reader-annotations";
import { selectSentence, sentenceHandles } from "../reader-sentence";
import { EpubBook, epubSource, type EpubChapter, type ReadingRange, type ReadingTarget, type TocEntry } from "../epub-reader";
import type { BookLibrary } from "../book-library";
import type { ReadingPreferences, ReadingState } from "../reading-state";
import { isPrivatePath, normalizeVaultPath } from "../vault";
import { PdfReader, type PdfOutline } from "../pdf-reader";

export const READER_VIEW_TYPE = "team-core-book-reader";

// End the previous WebView editing session before switching panes. Do not
// move focus to a replacement element or disturb the native text selection.
export function blurAndroidEditor(doc: Document): void {
  if (!Platform.isAndroidApp) return;
  const active = doc.activeElement;
  if (active?.instanceOf(HTMLElement) && (active.isContentEditable || active.matches("input, textarea"))) active.blur();
}

export async function openBookReader(app: App, book: AnnotationBook, note?: Annotation): Promise<void> {
  blurAndroidEditor(activeDocument);
  const existing = app.workspace.getLeavesOfType(READER_VIEW_TYPE).find(leaf=>{
    const state = leaf.getViewState().state;
    return state?.path === book.ebook && state.card === book.path;
  });
  const leaf = existing ?? app.workspace.getLeaf("tab");
  if (existing) {
    await app.workspace.revealLeaf(leaf);
    app.workspace.setActiveLeaf(leaf,{focus:!Platform.isAndroidApp});
  }
  else await leaf.setViewState({type:READER_VIEW_TYPE,active:true,state:{path:book.ebook, title:book.title, card:book.path}});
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
  private path = "";
  private title = "";
  private card = "";
  private annotations!: ReaderAnnotations;
  private book?: EpubBook;
  private pdf?: PdfReader;
  private pdfReady = false;
  private current?: EpubChapter;
  private chapters = new Map<number,EpubChapter>();
  private pending = new Set<number>();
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

  constructor(leaf: WorkspaceLeaf, private library: BookLibrary, private local: ReadingState) {
    super(leaf);
    this.prefs = local.preferences;
  }
  getViewType(): string { return READER_VIEW_TYPE; }
  getIcon(): string { return "book-open"; }
  getDisplayText(): string { return this.title || "电子书阅读"; }
  getState(): Record<string, unknown> { return { path: this.path, title: this.title, card: this.card }; }

  async setState(state: unknown, result: ViewStateResult): Promise<void> {
    await super.setState(state, result);
    if (this.closed || !state || typeof state !== "object") return;
    const { path, title, card } = state as Record<string, unknown>;
    if (typeof path !== "string" || !/\.(epub|pdf)$/i.test(path) || path !== normalizeVaultPath(path) || path.startsWith(".")) return;
    if (isPrivatePath(path) && (typeof card!=="string" || !isPrivatePath(card) || this.library.annotations.book(card)?.ebook!==path)) return;
    if (path === this.path && card === this.card && (this.current || this.pdfReady)) return;
    void this.flush();
    this.disposePdf();
    this.disposeChapter();
    this.book = undefined;
    this.toc.empty();
    this.path = path;
    this.contentEl.toggleClass("is-pdf",/\.pdf$/i.test(path));
    this.applyLayout();
    this.card = typeof card === "string" ? card : "";
    this.annotations.bind(this.card ? {path:this.card, title:typeof title === "string" ? title : "", ebook:path} : undefined);
    this.title = typeof title === "string" ? title : "";
    this.heading.setText(this.getDisplayText());
    this.viewport.setText("正在打开电子书…");
    const generation = ++this.generation;
    try {
      if (!isPrivatePath(path)) await this.library.ensureAsset(path);
      if (generation !== this.generation) return;
      const adapter = this.app.vault.adapter;
      const stat = await adapter.stat(path);
      if (stat?.type !== "file") throw new Error("未找到电子书文件");
      if (generation !== this.generation) return;
      // Publishing/retracting a book moves its backing file while the tab stays open.
      const source = epubSource(stat.size, () => adapter.getResourcePath(this.path), () => adapter.readBinary(this.path));
      const saved = this.local.get(path);
      if (/\.pdf$/i.test(path)) {
        const pdf = this.pdf = new PdfReader(this.viewport,()=>{
          this.pdfReady = true;
          this.update();
          this.queueSave();
        },e=>this.failure(e));
        this.annotations.displayPdf(pdf);
        pdf.setAutoCrop(!!this.prefs.pdfAutoCrop);
        const outline = await pdf.open(source,this.paged,saved?.page ?? 1,saved?.ratio ?? 0,this.prefs.pdfZoomMode==="fit"?1:this.prefs.pdfZoom);
        if (generation !== this.generation || pdf !== this.pdf) return;
        this.pdfToc(this.toc,outline);
        return;
      }
      const book = await EpubBook.open(source);
      if (generation !== this.generation) return;
      this.book = book;
      this.heading.setText(book.title || this.getDisplayText());
      this.renderToc(this.toc, book.toc);
      await this.navigate({ spineIndex: Math.min(saved?.spineIndex ?? 0, book.spine.length - 1) }, saved?.ratio);
    } catch (error) { if (generation === this.generation) this.failure(error); }
  }

  onOpen(): Promise<void> {
    const root = this.contentEl;
    root.empty();
    root.addClass("tc-reader");
    const top = root.createDiv({ cls: "tc-reader-top" });
    control(top, "目录", "list-tree", () => {
      this.annotations.close();
      this.settings.hidden = true;
      this.toc.hidden = !this.toc.hidden;
    });
    this.heading = top.createEl("strong");
    this.mode = control(top, "切换阅读模式", "scroll-text", () => this.configure({ mode: this.paged ? "scrolled" : "paginated" }));
    this.columns = control(top, "切换单双栏", "columns-2", () => this.configure({ columns: this.prefs.columns === 1 ? 2 : 1 }));
    this.annotations = this.addChild(new ReaderAnnotations(this.app,this.library,root,top,note=>this.jump(note),()=>{
      this.settings.hidden = this.toc.hidden = true;
    }));
    this.register(this.library.onBookMove((from, to) => {
      if (this.card !== from.path || this.path !== from.ebook) return;
      this.card = to.path;
      this.path = to.ebook;
      this.annotations.moved(to);
      this.app.workspace.requestSaveLayout();
    }));
    control(top, "排版", "type", () => { this.annotations.close(); this.settings.hidden = !this.settings.hidden; this.toc.hidden = true; }).addClass("tc-epub-only");
    this.columns.addClass("tc-epub-only");
    const pdfToggle = (key:"pdfAutoCrop"|"pdfDarkFilter", label:string, icon:string) => {
      const button = control(top,label,icon,()=>{
        const enabled = !this.prefs[key];
        this.prefs = {...this.prefs,[key]:enabled};
        button.setAttr("aria-pressed",String(enabled));
        if (key==="pdfAutoCrop") this.pdf?.setAutoCrop(enabled);
        else root.toggleClass("is-pdf-dark",enabled);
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
    control(top,"用原生打开","external-link",()=>{
      const file = this.app.vault.getFileByPath(this.path);
      if (!file) { new Notice("未找到电子书文件"); return; }
      void this.app.workspace.getLeaf("tab").openFile(file).catch(()=>new Notice("无法打开原生阅读器"));
    }).addClass("tc-pdf-only");
    control(top, "关闭阅读", "x", () => this.leaf.detach());
    this.settings = root.createDiv({ cls: "tc-reader-settings" });
    this.settings.hidden = true;
    const setting = (label: string, key: "fontSize" | "lineHeight" | "maxWidth", min: number, max: number, step: number) => {
      const row = this.settings.createDiv({cls:"tc-type-row"});
      row.createSpan({text:label});
      const minus = control(row,`减小${label}`,"minus",()=>{input.stepDown();change();});
      const input = row.createEl("input", { type: "range", attr: { min, max, step, name: key, value: this.prefs[key],"aria-label":label } });
      const plus = control(row,`增大${label}`,"plus",()=>{input.stepUp();change();});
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
    setting("行距", "lineHeight", 1.3, 2.5, 0.1);
    setting("行宽", "maxWidth", 420, 1200, 20);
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
      if (this.pdf) { this.pdf.scrolled(); return; }
      if (!this.current || !this.viewport.clientWidth) return;
      if (!this.paged) this.followScroll();
      this.ratio = this.measure();
      this.update();
      this.queueSave();
    };
    this.registerDomEvent(root.ownerDocument, "keydown", event => {
      if (this.app.workspace.getActiveViewOfType(BookReaderView) !== this || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
      if ((event.target as Element)?.closest?.("input,textarea,select,[contenteditable=true]")) return;
      if (event.key === "Escape") { this.annotations.close(); this.toc.hidden = this.settings.hidden = true; root.removeClass("is-immersive"); return; }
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
      if (!this.settings.hidden || !this.toc.hidden) { this.settings.hidden = this.toc.hidden = true; return; }
      if (!textTarget(event)) return;
      pending = {event,timer:root.win.setTimeout(()=>{
        pending = undefined;
        if (!start && root.ownerDocument.getSelection()?.isCollapsed) root.classList.toggle("is-immersive");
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
    });
    resize.observe(this.viewport);
    this.register(() => resize.disconnect());
    // Workspace panes can establish their own containing block for fixed content.
    // Use the top layer on narrow WebViews without moving the view out of its leaf.
    if (typeof root.showPopover === "function") {
      const narrow = root.win.matchMedia("(max-width: 640px)");
      const fullscreen = () => {
        if (root.isConnected && narrow.matches && this.app.workspace.getActiveViewOfType(BookReaderView) === this) {
          if (!root.matches(":popover-open")) {
            root.setAttribute("popover", "manual");
            root.showPopover();
          }
        } else root.removeAttribute("popover");
      };
      this.registerEvent(this.app.workspace.on("active-leaf-change", fullscreen));
      narrow.addEventListener("change", fullscreen);
      this.register(() => { narrow.removeEventListener("change", fullscreen); root.removeAttribute("popover"); });
      fullscreen();
    }
    return Promise.resolve();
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

  private applyLayout(): void {
    const root = this.contentEl;
    root.dataset.mode = this.prefs.mode;
    root.dataset.columns = String(this.prefs.columns);
    root.setCssProps({ "--tc-reader-size": `${this.prefs.fontSize}px`, "--tc-reader-line": String(this.prefs.lineHeight),
      "--tc-reader-width": `${this.prefs.maxWidth}px` });
    this.mode.setAttr("aria-label", this.paged ? "连续滚动" : "分页阅读");
    setIcon(this.mode, this.paged ? "scroll-text" : "book-open");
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

  private pdfToc(parent: HTMLElement, entries: PdfOutline[]): void {
    if (parent === this.toc) {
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
        this.toc.hidden=true;
        this.pdf?.go(input.valueAsNumber);
      };
    }
    const list = parent.createEl("ol");
    for (const entry of entries) {
      const row = list.createEl("li");
      const button = row.createEl("button",{text:entry.title});
      button.disabled = !entry.dest;
      button.onclick = ()=>{
        this.toc.hidden = true;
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
      button.onclick = () => { this.toc.hidden = true; void this.navigate(entry); };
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
    const generation = ++this.generation;
    void this.flush();
    this.disposeChapter();
    this.viewport.setText("正在载入章节…");
    try {
      const chapter = await book.chapter(target.spineIndex, this.contentEl.ownerDocument);
      if (generation !== this.generation) { chapter.dispose(); return; }
      this.current = chapter;
      this.chapters.set(chapter.spineIndex,chapter);
      chapter.root.dataset.spine = String(chapter.spineIndex);
      this.ratio = ratio;
      this.viewport.replaceChildren(chapter.root);
      this.annotations.display(chapter);
      this.position(ratio, target.anchor);
      this.queueSave();
      this.toc.querySelectorAll("button").forEach(el => el.toggleClass("is-active", Number(el.dataset.index) === target.spineIndex));
      if (!Platform.isAndroidApp) this.viewport.focus({ preventScroll: true });
      for (const image of Array.from(chapter.root.querySelectorAll("img"))) {
        image.onload = () => { if (generation === this.generation) this.position(this.ratio); };
      }
      await chapter.loadImages();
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
      this.toc.querySelectorAll("button").forEach(el=>el.toggleClass("is-active",Number(el.dataset.index)===active.spineIndex));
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
    if (!book?.spine[index] || pending.has(index) || this.chapters.has(index)) return;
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
      await next.loadImages();
    } catch { if (generation===this.generation) new Notice(`第 ${index+1} 章预载失败，可从目录重试`); }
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
    if (this.pdf) { this.pdf.go(this.pdf.page+direction); return; }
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
      this.viewport.toggleClass("is-zoomed",percent>100);
      return;
    }
    if (!this.current || !this.book) return;
    const index = this.current.spineIndex;
    this.previous.disabled = index === 0 && (!this.paged || this.ratio === 0);
    this.next.disabled = index === this.book.spine.length - 1 && (!this.paged || this.ratio >= 1 || !this.extent);
    this.status.setText(`第 ${index + 1} / ${this.book.spine.length} 章 · ${Math.round(this.ratio * 100)}%`);
  }

  private queueSave(): void {
    this.dirty = true;
    window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => void this.flush(), 300);
  }

  private async flush(): Promise<void> {
    window.clearTimeout(this.saveTimer);
    if (!this.dirty) return;
    this.dirty = false;
    if (this.pdf && this.pdfReady) return this.local.savePdf(this.path,this.pdf.page,this.pdf.ratio,this.pdf.count).catch(saveError);
    if (!this.current) return;
    await this.local.save(this.path, this.current.spineIndex, this.ratio, this.book?.spine.length).catch(saveError);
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

  private failure(error: unknown): void {
    this.disposePdf();
    this.disposeChapter();
    this.viewport.setText(error instanceof Error ? error.message : "无法打开电子书");
    this.status.setText("读取失败");
  }

  private disposePdf(): void {
    this.pdf?.dispose();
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

  onClose(): Promise<void> {
    this.closed = true;
    this.generation++;
    const saved = this.flush();
    this.disposePdf();
    this.disposeChapter();
    this.book = undefined;
    return saved;
  }
}
