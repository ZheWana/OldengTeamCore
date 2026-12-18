import { Component, Notice, Platform, setIcon, type App } from "obsidian";
import { colors, type Annotation, type AnnotationBook, type BookAnnotations, type Collection, type Excerpt, type Note, type EpubLocation, type PdfRect } from "../book-annotations";
import { normalizedRect, positionRect, type PdfReader } from "../pdf-reader";
import type { EpubChapter } from "../epub-reader";
import type { BookLibrary } from "../book-library";
import { BookArticleModal } from "./book-article-modal";
import type { BookAi } from "./book-ai-panel";
import { epubSourceLabel, pdfSource } from "../standalone-pdf";
import { thoughtEditor } from "./thought-editor";
import { isPrivatePath } from "../vault";
import { groupNotes, peerThreads, threadKey } from "../book-annotations";

function button(parent: HTMLElement, label: string, action: () => void, icon?: string): HTMLButtonElement {
  const el = parent.createEl("button", { attr: { type: "button", "aria-label": label } });
  if (icon) setIcon(el, icon); else el.setText(label);
  el.onclick = action;
  return el;
}

function errorNotice(error: unknown): void { new Notice(error instanceof Error ? error.message : "批注操作失败"); }

/** Split only text nodes at interval boundaries, leaving links, images and anchors
 * intact. A segment can belong to multiple readers without nesting marks. */
function highlight(chapter: EpubChapter, entries: Note[], author: string, open:(notes:Note[])=>void): void {
  const {root} = chapter;
  root.querySelectorAll(".tc-peer-bubble").forEach(el=>el.remove());
  for (const mark of Array.from(root.querySelectorAll("mark.tc-highlight"))) mark.replaceWith(...Array.from(mark.childNodes));
  root.normalize();
  const text = root.textContent ?? "";
  const valid = entries.filter((n): n is Note & EpubLocation => !n.kind && n.spine === chapter.spineIndex && text.slice(n.start,n.end) === n.quote);
  if (!valid.length) return;
  const threads = peerThreads(valid,author);
  const walker = root.ownerDocument.createTreeWalker(root, 4);
  let offset = 0, next = 0;
  let active: typeof valid = [];
  const nodes: Node[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node);
  for (const node of nodes) {
    const value = node.textContent ?? "";
    const end = offset + value.length;
    active = active.filter(n => n.end > offset);
    while (next < valid.length && valid[next].start < end) active.push(valid[next++]);
    if (active.length) {
      const points = new Set([offset, end]);
      for (const n of active) { points.add(Math.max(n.start, offset)); points.add(Math.min(n.end, end)); }
      const fragment = createFragment();
      let start = offset;
      for (const stop of [...points].sort((a,b) => a-b)) {
        if (start === stop) continue;
        const segment = value.slice(start-offset, stop-offset);
        const hits = active.filter(n => n.start <= start && n.end >= stop);
        if (!hits.length) fragment.append(segment);
        else {
          const own = hits.find(n => author && n.author === author);
          const peerThought = hits.find(n => (!author || n.author !== author) && n.thought);
          const ink = own ?? peerThought ?? hits[0];
          const mark = fragment.createEl("mark", {cls:`tc-highlight tc-ink-${ink.color}`,text:segment});
          if (hits.some(n=>!author || n.author!==author)) mark.addClass("tc-peer-underline");
          if (own) mark.addClass("tc-my-ink");
          for (const hit of hits) {
            if (hit.end !== stop) continue;
            const key = threadKey(hit), thread = threads.get(key);
            if (!thread) continue;
            threads.delete(key);
            mark.addClass("tc-peer-comment");
            // No text nodes in the badge: EPUB anchors are offsets into textContent.
            const badge = mark.createEl("button",{cls:"tc-peer-bubble",attr:{type:"button","data-count":thread.length,"aria-label":`查看 ${thread.length} 条共读想法`}});
            badge.onclick = event => { event.preventDefault(); event.stopPropagation(); open(thread); };
          }
          mark.dataset.offset = String(start);
          mark.setAttr("aria-label",hits.map(n => `${n.scope === "private" ? "🔒 " : ""}${n.author || "匿名"}`).join("、"));
        }
        start = stop;
      }
      node.parentNode?.replaceChild(fragment,node);
    }
    offset = end;
  }
}

export class ReaderAnnotations extends Component {
  private book?: AnnotationBook;
  private paper?: {path:string;title:string;external?:boolean};
  private regionToggle!: HTMLButtonElement;
  private chapters: EpubChapter[] = [];
  private editor?: ReturnType<typeof thoughtEditor>;
  private pdf?: PdfReader;
  private collection: Collection = {sources:[], notes:[]};
  private all = false;
  private thoughtsOnly = false;
  private service: BookAnnotations;
  private team: HTMLButtonElement;
  private drawer: HTMLElement;
  private bar: HTMLElement;
  private serial = 0;
  private busy = false;
  private editing = false;
  private timer?: number;

  constructor(private app: App, private library: BookLibrary, private root: HTMLElement, top: HTMLElement,
    private jump: (note: Annotation) => Promise<void>, private hideTools: () => void, private ai?: BookAi) {
    super();
    this.service = library.annotations;
    this.bar = root.createDiv({cls:"tc-selection",attr:{role:"toolbar","aria-label":"选区操作"}});
    this.bar.toggleClass("is-docked", Platform.isMobile);
    this.bar.hidden = true;
    this.drawer = root.createEl("aside", {cls:"tc-thoughts",attr:{"aria-label":"读书批注"}});
    this.drawer.hidden = true;
    this.team = button(top,"全队共读",()=>{ this.all = !this.all; this.paint(); },"users");
    this.team.addClass("tc-book-only");
    button(top,"批注",()=>{ if (this.drawer.hidden) this.show(); else this.close(); },"message-square-text").addClass("tc-book-only");
    this.registerDomEvent(root.ownerDocument,"selectionchange",()=>this.selection());
    const changed = (path: string) => {
      if (this.paper?.path === path && !app.vault.getFileByPath(path)) this.ai?.closeBook(root);
      if (!this.book || !path.endsWith(".md")) return;
      const file = app.vault.getFileByPath(path);
      if (path === this.book.path && !file) this.ai?.closeBook(root);
      if (!this.collection.sources.some(s=>s.path===path) && (!file || app.metadataCache.getFileCache(file)?.frontmatter?.type !== "book-annotation")) return;
      window.clearTimeout(this.timer);
      this.timer = window.setTimeout(()=>void this.refresh().catch(errorNotice),100);
    };
    this.registerEvent(app.metadataCache.on("changed",file=>changed(file.path)));
    this.registerEvent(app.vault.on("delete",file=>changed(file.path)));
    this.registerEvent(app.vault.on("rename",(file,old)=>{changed(old); changed(file.path);}));
    this.register(()=>{window.clearTimeout(this.timer); this.serial++; this.chapters = []; this.ai?.closeBook(root); this.close();});
  }

  bind(book?: AnnotationBook, paper?: {path:string;title:string;external?:boolean}): void {
    this.ai?.closeBook(this.root);
    this.close();
    this.book = book;
    this.paper = paper;
    this.regionToggle.setAttr("aria-label",paper ? "框选区域" : "框选批注");
    this.serial++;
    this.collection = {sources:[],notes:[]};
    this.all = false;
    this.thoughtsOnly = false;
    this.paint();
    void this.refresh().catch(errorNotice);
  }

  moved(book: AnnotationBook): void {
    this.ai?.closeBook(this.root);
    this.book = book;
    void this.refresh().catch(errorNotice);
  }

  display(...chapters: EpubChapter[]): void {
    for (const chapter of chapters) if (!this.chapters.includes(chapter)) highlight(chapter,this.visible,this.service.author,notes=>this.thread(notes));
    this.chapters = chapters;
    if (!chapters.length) this.bar.hidden = true;
  }

  displayPdf(pdf?: PdfReader): void {
    this.pdf = pdf;
    this.bar.hidden = true;
    if (pdf) this.paint();
  }

  bindRegion(view: HTMLElement, toggle: HTMLButtonElement): void {
    this.regionToggle = toggle;
    let drag: {id:number; page:HTMLElement; box:HTMLElement; x:number; y:number} | undefined;
    const enable = (active:boolean) => {
      toggle.setAttr("aria-pressed",String(active));
      view.toggleClass("is-boxing",active);
      if (active) { this.close(); this.hideTools(); view.ownerDocument.getSelection()?.removeAllRanges(); }
    };
    toggle.onclick = () => enable(!view.hasClass("is-boxing"));
    const cancel = () => { drag?.box.remove(); drag = undefined; enable(false); };
    this.registerDomEvent(view.ownerDocument,"keydown",e=>{ if (e.key==="Escape") cancel(); });
    // Pointer capture keeps the rectangle on the page, but Android also sends
    // touch events that would start the workspace's horizontal drawer gesture.
    const keepBoxGesture = (event: TouchEvent) => {
      if (view.hasClass("is-boxing")) event.stopPropagation();
    };
    this.registerDomEvent(view,"touchstart",keepBoxGesture,{passive:true});
    this.registerDomEvent(view,"touchmove",keepBoxGesture,{passive:true});
    this.registerDomEvent(view,"pointerdown",e=>{
      if (!this.pdf || !e.isPrimary || e.button !== 0 || !view.hasClass("is-boxing")) return;
      const page = (e.target as Element).closest<HTMLElement>(".tc-pdf-page[data-ready] .tc-pdf-stage");
      if (!page) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      view.setPointerCapture(e.pointerId);
      drag = {id:e.pointerId,page,box:page.createDiv({cls:"tc-pdf-box"}),x:e.clientX,y:e.clientY};
    },true);
    const region = (e:PointerEvent) => {
      if (!drag || drag.id !== e.pointerId) return;
      const {page,x,y} = drag;
      return normalizedRect(page.getBoundingClientRect(),new DOMRect(Math.min(x,e.clientX),Math.min(y,e.clientY),Math.abs(x-e.clientX),Math.abs(y-e.clientY)));
    };
    this.registerDomEvent(view,"pointermove",e=>{
      const rect = region(e);
      if (drag && rect) positionRect(drag.box,rect);
    });
    this.registerDomEvent(view,"pointercancel",cancel);
    this.registerDomEvent(view,"lostpointercapture",()=>{ if (drag) cancel(); });
    this.registerDomEvent(view,"pointerup",e=>{
      if (!drag || drag.id !== e.pointerId) return;
      e.stopImmediatePropagation();
      const rect = region(e);
      const page = Number(drag.page.dataset.page);
      const valid = rect && rect[2]*drag.page.clientWidth>=5 && rect[3]*drag.page.clientHeight>=5;
      const bounds = drag.box.getBoundingClientRect();
      cancel();
      // The synthetic click after pointerup must not dismiss the thought form.
      const suppress = (event:MouseEvent) => event.stopImmediatePropagation();
      view.addEventListener("click",suppress,{capture:true,once:true});
      view.win.setTimeout(()=>view.removeEventListener("click",suppress,true),400);
      if (valid && rect) {
        const excerpt: Excerpt = {kind:"pdf-rect",page,rect,chapter:`第 ${page} 页`,quote:`第 ${page} 页 · 框选区域`};
        if (this.paper) this.paperTools(excerpt, bounds);
        else this.form(excerpt);
      }
    },true);
  }

  private async refresh(): Promise<void> {
    if (!this.book) return;
    const serial = ++this.serial;
    const data = await this.service.collect(this.book);
    if (serial !== this.serial) return;
    this.collection = data;
    this.paint();
  }

  get noteCount(): number { return this.collection.notes.filter(n=>n.author === this.service.author && Boolean(n.kind) === Boolean(this.pdf)).length; }

  private get visible(): Note[] {
    return [...this.groups.values()].flat();
  }

  private get groups(): Map<number,Note[]> {
    return groupNotes(this.collection.notes,this.service.author,this.all,this.thoughtsOnly,!!this.pdf);
  }

  private paint(): void {
    this.team.setAttr("aria-pressed",String(this.all));
    this.team.setAttr("aria-label",this.all ? "仅看自己" : "全队共读");
    const visible = this.visible;
    for (const chapter of this.chapters) highlight(chapter,visible,this.service.author,notes=>this.thread(notes));
    this.pdf?.annotate(visible,this.service.author,note=>{
      const thread = peerThreads(visible,this.service.author).get(threadKey(note));
      if (thread) this.thread(thread); else this.show(note);
    });
    if (!this.drawer.hidden && !this.editing) this.show();
  }

  private async write(action: (book: AnnotationBook) => Promise<void>): Promise<void> {
    if (!this.book || this.busy) return;
    this.busy = true;
    const book = this.book;
    try {
      await action(book);
      if (book !== this.book) return;
      this.editing = false;
      await this.refresh();
    } catch (error) { errorNotice(error); }
    finally { this.busy = false; }
  }

  private selection(): void {
    const selection = this.root.ownerDocument.getSelection();
    this.bar.hidden = true;
    if (!selection?.rangeCount || selection.isCollapsed || (!this.book && !this.paper)) return;
    const range = selection.getRangeAt(0);
    const quote = range.toString();
    if (!quote.trim()) return;
    let excerpt: Excerpt;
    if (this.pdf) {
      const layer = range.startContainer.parentElement?.closest<HTMLElement>(".tc-pdf-text");
      if (!layer || !this.root.contains(layer) || !layer.contains(range.endContainer) || !layer.parentElement) return;
      const bounds = layer.parentElement.getBoundingClientRect();
      const page = Number(layer.parentElement.dataset.page);
      const rects: PdfRect[] = [];
      for (const r of Array.from(range.getClientRects())) {
        const rect = normalizedRect(bounds,r);
        if (rect && r.width>.1 && !rect.every((value,i)=>value===rects[rects.length-1]?.[i])) rects.push(rect);
      }
      if (!rects.length) return;
      excerpt = {kind:"pdf-text",page,rects,quote,chapter:`第 ${page} 页`};
    } else {
      const chapter = this.chapters.find(c=>c.root.contains(range.commonAncestorContainer));
      if (!chapter) return;
      const before = range.cloneRange();
      before.selectNodeContents(chapter.root);
      before.setEnd(range.startContainer,range.startOffset);
      const start = before.toString().length;
      excerpt = {spine:chapter.spineIndex, start, end:start+quote.length, quote,
        chapter:chapter.root.querySelector("h1,h2,h3")?.textContent?.trim() || `第 ${chapter.spineIndex+1} 章`};
    }
    const clear = () => { this.bar.hidden = true; selection.removeAllRanges(); };
    const bounds = this.root.getBoundingClientRect();
    const rect = Array.from(range.getClientRects()).find(r=>r.right>bounds.left && r.left<bounds.right && r.bottom>bounds.top && r.top<bounds.bottom) ?? range.getBoundingClientRect();
    if (this.paper) return this.paperTools(excerpt, rect);
    const bar = this.bar;
    bar.empty();
    bar.onmousedown = event => event.preventDefault();
    const labels = ["黄色划线","绿色划线","蓝色划线","粉色划线"];
    colors.forEach((color,i)=>{
      const el = button(bar,labels[i],()=>{ clear(); void this.write(book=>this.service.add(book,excerpt,color)); },"highlighter");
      el.addClass(`tc-ink-${color}`);
    });
    button(bar,"写想法",()=>{clear(); this.form(excerpt);},"pencil");
    if (this.ai?.running) button(bar,"问 AI",()=>{clear(); void this.ask(excerpt).catch(errorNotice);}).addClass("tc-ask-ai");
    button(bar,"复制",()=>{void navigator.clipboard.writeText(quote).then(clear).catch(errorNotice);},"copy");
    this.positionBar(rect);
  }

  private paperTools(excerpt: Excerpt, rect: DOMRect): void {
    const paper = this.paper, pdf = this.pdf, bar = this.bar;
    if (!paper || (excerpt.kind && !pdf)) return;
    const citation=excerpt.kind ? pdfSource(paper.path,excerpt.page,paper.external ? paper.title : undefined)
      : epubSourceLabel(paper.path,paper.title,excerpt.spine,excerpt.chapter,paper.external);
    const clear = () => { bar.hidden = true; this.root.ownerDocument.getSelection()?.removeAllRanges(); };
    bar.empty();
    bar.onmousedown = e => e.preventDefault();
    button(bar,"复制引用",()=>{
      void navigator.clipboard.writeText(`${excerpt.quote.trimEnd()}\n\n${citation}`).then(()=>{
        clear(); new Notice(excerpt.kind ? "已复制 PDF 页码引用" : "已复制 EPUB 章节引用");
      }).catch(errorNotice);
    });
    const ask = async (ai: BookAi) => {
      ai.checkBookAccess(paper.path);
      const image = excerpt.kind === "pdf-rect" ? await pdf?.crop(excerpt.page,excerpt.rect) : undefined;
      if (paper !== this.paper || pdf !== this.pdf || !this.root.isConnected) return;
      if (excerpt.kind === "pdf-rect" && !image) throw new Error("截图未生成，请重新框选");
      await ai.askBook({host:this.root,standalone:true,external:paper.external,image,context:{bookPath:paper.path,title:paper.title,
        citation,page:excerpt.kind ? excerpt.page : undefined,chapter:excerpt.chapter,quote:excerpt.quote}});
      this.hideTools();
    };
    const ai = this.ai;
    if (ai?.running) button(bar,"问 AI",()=>{clear(); void ask(ai).catch(errorNotice);}).addClass("tc-ask-ai");
    if (excerpt.kind === "pdf-rect") button(bar,"取消",clear,"x");
    this.positionBar(rect);
  }

  private positionBar(rect: DOMRect): void {
    const bar = this.bar;
    bar.hidden = false;
    // Native selection actions occupy the space above the text on mobile.
    if (Platform.isMobile) return;
    const bounds = this.root.getBoundingClientRect();
    const x = Math.max(4,Math.min(bounds.width-bar.offsetWidth-4,rect.left-bounds.left+(rect.width-bar.offsetWidth)/2));
    const above = rect.top-bounds.top-bar.offsetHeight-6;
    const y = above > 4 ? above : Math.min(bounds.height-bar.offsetHeight-4,rect.bottom-bounds.top+6);
    bar.setCssProps({left:`${x}px`,top:`${y}px`});
  }

  close(): void { this.editor?.destroy();this.editor = undefined; this.drawer.hidden = true; this.editing = false; this.bar.hidden = true; }

  tap(event: MouseEvent): boolean {
    const target = event.target as Element;
    if (target.closest(".tc-peer-bubble,.tc-pdf-bubble")) return true;
    const hit = this.pdf?.hit(event);
    if (hit) {this.show(hit);return true;}
    const mark = target.closest<HTMLElement>(".tc-highlight");
    if (mark) {
      const pos = Number(mark.dataset.offset);
      const chapter = this.chapters.find(c=>c.root.contains(mark));
      const hits = this.visible.filter(n=>!n.kind && n.spine===chapter?.spineIndex && n.start<=pos && n.end>pos);
      this.show(hits.find(n => n.thought) ?? hits[0]);
      return true;
    }
    if (!this.drawer.hidden) {this.close();return true;}
    return false;
  }

  private compact = false;
  compactTeam(value:boolean):void {
    this.compact = value;
    if (value) this.drawer.querySelector(".tc-thought-head")?.prepend(this.team);
    if (value && !this.drawer.contains(this.team)) this.drawer.append(this.team);
  }

  private header(title: string): HTMLElement {
    this.editor?.destroy();this.editor = undefined;
    this.hideTools();
    this.root.removeClass("is-immersive");
    this.drawer.hidden = false;
    this.drawer.empty();
    const row = this.drawer.createDiv({cls:"tc-thought-head"});
    this.drawer.toggleClass("tc-thread",false);
    if (title) row.createEl("strong",{text:title});
    if (this.compact && title) row.append(this.team);
    button(row,"关闭批注",()=>this.close(),"x");
    return row;
  }

  private thread(notes:Note[]):void {
    this.editing = false;
    this.header(`共读想法 · ${notes.length}`);
    this.drawer.addClass("tc-thread");
    const list = this.drawer.createDiv({cls:"tc-thought-list"});
    const first = notes[0];
    list.createEl("blockquote",{text:first.quote});
    for (const note of notes) {
      const row = list.createDiv({cls:"tc-thought is-selected"});
      row.createEl("small",{text:note.author || "匿名"});
      row.createEl("p",{text:note.thought});
    }
    const excerpt:Excerpt = first.kind === "pdf-text" ? {kind:first.kind,page:first.page,rects:first.rects,chapter:first.chapter,quote:first.quote} :
      first.kind === "pdf-rect" ? {kind:first.kind,page:first.page,rect:first.rect,chapter:first.chapter,quote:first.quote} :
        {spine:first.spine,start:first.start,end:first.end,chapter:first.chapter,quote:first.quote};
    button(this.drawer,"写下我的想法",()=>this.form(excerpt)).addClass("tc-thread-reply");
  }

  // The narrow reader is in the top layer, above Obsidian's modal container.
  private pauseForModal(): () => void {
    const resume = this.root.hasAttribute("popover") && this.root.matches(":popover-open");
    if (resume) this.root.hidePopover();
    return () => {
      if (resume && this.root.isConnected && this.root.hasAttribute("popover") && !this.root.matches(":popover-open")) this.root.showPopover();
    };
  }

  private show(selected?: Note): void {
    const previousScroll = this.drawer.hidden ? 0 : this.drawer.querySelector(".tc-thought-list")?.scrollTop ?? 0;
    this.editing = false;
    const header = this.header("");
    const tabs = header.createDiv({cls:"tc-book-tabs tc-notes-tabs"});
    header.prepend(tabs);
    for (const team of [false,true]) {
      const tab = button(tabs,team ? "团队共读" : "我的笔记",()=>{
        this.all = team;
        this.drawer.querySelector(".tc-thought-list")?.scrollTo(0,0);
        this.paint();
      });
      tab.setAttr("aria-pressed",String(team===this.all));
    }
    if (!this.book) {this.drawer.createEl("p",{text:"请从书架重新打开这本书"});return;}
    const author = this.service.author;
    const book = this.book;
    const tools = this.drawer.createDiv({cls:"tc-thought-tools"});
    const filter = button(tools,"仅看带想法",()=>{ this.thoughtsOnly = !this.thoughtsOnly; this.paint(); });
    filter.setText("仅看想法");
    filter.setAttr("aria-pressed",String(this.thoughtsOnly));
    button(tools,"从批注起草长文",()=>{
      const modal = new BookArticleModal(this.app,this.library,book,true,this.ai);
      modal.onClose = this.pauseForModal();
      modal.open();
    }).setText("起草长文");
    for (const source of this.collection.sources.filter(s => author && s.author === author)) {
      button(tools, source.scope === "private" ? "共享我的批注到团队共读" : "撤回私密", () => void this.write(async b => {
        const resume = this.pauseForModal();
        try {
          const updated = await this.library.toggleAnnotationWithConfirm(b, source);
          if (updated && this.book !== b && this.book?.path === updated.path) await this.refresh();
        } finally { resume(); }
      })).setText(source.scope === "private" ? "共享批注" : "撤回共享");
    }
    const list = this.drawer.createDiv({cls:"tc-thought-list"});
    const groups = this.groups;
    if (!groups.size) list.createEl("p",{text:this.thoughtsOnly ? "暂无带想法的批注。" : "选中书中一段文字，划线或写下想法。"});
    for (const [index,notes] of groups) {
      const title = this.pdf ? `第 ${index} 页` : notes[0].chapter || `第 ${index+1} 章`;
      list.createDiv({cls:"tc-notes-chapter",text:`${title} · ${notes.length}`});
      for (const note of notes) {
        const row = list.createDiv({cls:"tc-thought"});
        const quote = button(row,"定位原文",()=>{this.close();void this.jump(note).catch(errorNotice);});
        row.onclick = event => { if (!(event.target as Element).closest("button")) quote.click(); };
        quote.setText(note.quote);
        quote.addClass("tc-quote", `tc-ink-${note.color}`);
        const clip = note.clip;
        if (clip && (note.scope === "private" || !isPrivatePath(clip))) {
          const image = quote.createEl("img",{cls:"tc-clip",attr:{alt:"框选截图"}});
          const load = () => { if (image.isConnected) image.src = this.app.vault.adapter.getResourcePath(clip); };
          if (isPrivatePath(clip) || this.app.vault.getFileByPath(clip)) load();
          else void this.library.ensureAsset(clip).then(load).catch(()=>image.remove());
        }
        if (note.thought) row.createEl("p",{text:note.thought});
        const meta = row.createDiv({cls:"tc-note-meta"});
        meta.createEl("small",{text:`${note.scope === "private" ? "🔒 " : ""}${note.author || "匿名"}`});
        if (author && note.author === author) {
          button(meta,"编辑想法",()=>this.form(note,note),"pencil");
          button(meta,"删除批注",()=>{
            if (meta.querySelector(".tc-confirm-delete")) return;
            button(meta,"确认删除",()=>void this.write(book=>this.service.edit(book,note,null))).addClass("tc-confirm-delete");
          },"trash-2");
        }
        if (note === selected) row.addClass("is-selected");
      }
    }
    const current = list.querySelector<HTMLElement>(".is-selected");
    list.scrollTop = current?.offsetTop ?? previousScroll;
  }

  private async ask(excerpt: Excerpt, crop?: Promise<Blob | undefined>): Promise<void> {
    const book = this.book, ai = this.ai;
    if (!book || !ai) return;
    const editor = this.editor;
    ai.checkBookAccess(book.path);
    const image = await crop;
    if (this.book !== book || this.editor !== editor || !this.root.isConnected) return;
    if (excerpt.kind === "pdf-rect" && !image) throw new Error("截图未生成，请重新框选");
    const shared = this.collection.sources.some(s => s.author === this.service.author && s.scope === "public");
    const author = this.service.author;
    const current = () => this.book === book && this.service.book(book.path)?.ebook === book.ebook;
    if (!current()) throw new Error("电子书绑定已变更，请重新打开书籍");
    // A reader may already have typed a thought in the rectangle form. Keep
    // it local and restore it on dismissal, independent of the AI prompt.
    let suspended = false;
    await ai.askBook({
      host: this.root, image, shared,
      onClose: () => {
        if (suspended && this.book === book && this.editor === editor) this.drawer.hidden = false;
      },
      context: { bookPath: book.path, title: book.title, quote: excerpt.quote, chapter: excerpt.chapter, page: excerpt.kind ? excerpt.page : undefined },
      save: async markdown => {
        if (this.busy || !current() || author !== this.service.author) throw new Error("书籍或批注状态已变更，请重试");
        this.busy = true;
        try {
          await this.service.add(book, excerpt, image ? "blue" : "yellow", markdown, image, shared);
          if (book === this.book) await this.refresh().catch(errorNotice);
        } finally { this.busy = false; }
      }
    });
    if (this.book !== book || this.editor !== editor || !this.root.querySelector(".tc-book-ai:not(.is-closing)")) return;
    this.hideTools();
    this.root.removeClass("is-immersive");
    if (editor?.state.doc.length) {
      suspended = true;
      this.drawer.hidden = true;
    } else this.close();
  }

  private form(excerpt: Excerpt, note?: Note): void {
    const selection = this.root.ownerDocument.getSelection();
    if (this.root.contains(selection?.anchorNode ?? null)) selection?.removeAllRanges();
    const handles = this.root.querySelector<HTMLElement>(".tc-sentence-layer");
    if (handles) handles.hidden = true;
    this.editing = true;
    this.header(note ? "编辑想法" : "写想法");
    const form = this.drawer.createDiv({cls:"tc-compose-form"});
    form.createEl("blockquote",{text:excerpt.quote});
    const crop = !note && excerpt.kind==="pdf-rect" ? this.pdf?.crop(excerpt.page,excerpt.rect).catch(()=>undefined) : undefined;
    const shared = note ? note.scope==="public" : this.collection.sources.some(s=>s.author===this.service.author && s.scope==="public");
    const save = (value:string)=>void this.write(async book=>{
      if (note) return this.service.edit(book,note,value);
      const image = await crop;
      if (excerpt.kind==="pdf-rect" && !image) throw new Error("截图未生成，请重新框选");
      await this.service.add(book,excerpt,excerpt.kind==="pdf-rect"?"blue":"yellow",value,image,shared);
    });
    const editor = this.editor = thoughtEditor(this.app,form,note?.thought ?? "",shared,save);
    const footer = form.createDiv({cls:"tc-compose-footer"});
    const hint = footer.createDiv({cls:"tc-compose-hint",text:shared ? "团队可见" : "仅自己可见"});
    hint.createEl("small",{text:"Enter 保存 · Shift+Enter 换行"});
    const actions = footer.createDiv({cls:"team-core-book-actions"});
    if (crop && this.ai?.running) button(actions,"问 AI",()=>void this.ask(excerpt,crop).catch(errorNotice)).addClass("tc-ask-ai");
    button(actions,"取消",()=>this.show());
    button(actions,"保存想法",()=>save(editor.state.doc.toString())).addClass("mod-cta");
  }
}
