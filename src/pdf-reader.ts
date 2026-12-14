import { loadPdfJs } from "obsidian";
import { detectMargins, fullPage, stageRect } from "./pdf-margins";
import type { EpubSource } from "./epub-reader";
import { pdfRects, type PdfLocation, type PdfRect, type Note } from "./book-annotations";

// Obsidian types loadPdfJs as Promise<any>. Only use the public PDF.js surface.
type Viewport = { width: number; height: number; scale: number };
type RenderTask = { promise: Promise<void>; cancel(): void };
type TextLayer = { render(): Promise<void>; cancel(): void };
type Page = {
  getViewport(options: {scale: number}): Viewport;
  getTextContent(): Promise<unknown>;
  render(options: {viewport: Viewport; canvasContext: CanvasRenderingContext2D; transform: number[]}): RenderTask;
  cleanup(): void;
};
type Destination = string | unknown[] | null;
export type PdfOutline = {title: string; dest: Destination; items: PdfOutline[]};
interface PdfDocument {
  numPages: number;
  getMetadata(): Promise<{info:Record<string,unknown>;metadata?:{get(name:string):unknown}}>;
  getPage(page: number): Promise<Page>;
  getOutline(): Promise<PdfOutline[] | null>;
  getDestination(name: string): Promise<unknown[] | null>;
  getPageIndex(ref: object): Promise<number>;
}
type Loading = {promise: Promise<PdfDocument>; destroy(): Promise<void>};
interface PdfJs {
  getDocument(options: Record<string,unknown>): Loading;
  TextLayer: new(options: {textContentSource: unknown; container: HTMLElement; viewport: Viewport}) => TextLayer;
  PDFDataRangeTransport: new(size: number, initial: Uint8Array) => {
    requestDataRange(start: number,end: number): void;
    onDataRange(start: number, data: Uint8Array): void;
  };
}

function png(canvas:HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve,reject)=>canvas.toBlob(blob=>blob ? resolve(blob) : reject(new Error("图片生成失败")),"image/png"));
}

export async function pdfMetadata(file:File) {
  const js = await loadPdfJs() as PdfJs;
  const url = URL.createObjectURL(file);
  const task = js.getDocument({url,isEvalSupported:false,useSystemFonts:true,disableStream:true,disableAutoFetch:true});
  const canvas = createEl("canvas");
  try {
    const doc = await task.promise;
    const {info,metadata} = await doc.getMetadata();
    const field = (name:string,key:string) => {
      const v = info[name] || metadata?.get(`dc:${key}`);
      return typeof v==="string" ? v.trim() : Array.isArray(v) ? v.join("、") : "";
    };
    const title = field("Title","title");
    const author = field("Author","creator");
    const isbn = /(?:97[89][\s-]*)?\d(?:[\s-]*\d){8}[\s-]*[\dXx]/.exec([field("ISBN","identifier"),field("Keywords","subject"),title].join(" "))?.[0].replace(/[\s-]/g,"");
    const data = {title:/^(untitled|未命名|Microsoft (Word|PowerPoint))/i.test(title)?"":title,author,isbn,pages:String(doc.numPages),publisher:field("Publisher","publisher"),summary:field("Subject","description")};
    try {
      const page = await doc.getPage(1);
      const base = page.getViewport({scale:1});
      const viewport = page.getViewport({scale:Math.min(400/base.width,600/base.height)});
      canvas.width = Math.ceil(viewport.width);canvas.height = Math.ceil(viewport.height);
      const canvasContext = canvas.getContext("2d");
      if (!canvasContext) throw new Error("无法创建画布");
      await page.render({viewport,canvasContext,transform:[1,0,0,1,0,0]}).promise;
      return {...data,coverFile:new File([await png(canvas)],"pdf-cover.png",{type:"image/png"})};
    } catch {return {...data,coverFile:undefined};}
  } finally {canvas.width=canvas.height=0;URL.revokeObjectURL(url);await task.destroy();}
}

export function normalizedRect(page: DOMRectReadOnly, rect: DOMRectReadOnly): PdfRect | undefined {
  const clamp = (n:number) => Math.min(1,Math.max(0,n));
  const x = clamp((rect.left-page.left)/page.width), y = clamp((rect.top-page.top)/page.height);
  const w = clamp((rect.right-page.left)/page.width)-x, h = clamp((rect.bottom-page.top)/page.height)-y;
  if (w > 0 && h > 0) return [x,y,w,h];
  return;
}

export function positionRect(el: HTMLElement, [x,y,w,h]: PdfRect): void {
  el.setCssProps({left:`${x*100}%`,top:`${y*100}%`,width:`${w*100}%`,height:`${h*100}%`});
}

interface Tile { el: HTMLElement; stage: HTMLElement; page?: Page; canvas?: HTMLCanvasElement; paint?: RenderTask; text?: TextLayer; gen?: number }
const preloadMargin = "96px 0px";

/** Page shells keep the scroll geometry; only nearby pages own a canvas/text layer. */
export class PdfReader {
  private js!: PdfJs;
  private loading?: Loading;
  private doc!: PdfDocument;
  private closed = false;
  private observer?: IntersectionObserver;
  private shells: HTMLElement[] = [];
  private tiles = new Map<number,Tile>();
  private shapes = new Map<number,number>();
  private crops = new Map<number,PdfRect>();
  private autoCrop = false;
  private defaultShape = 1.414;
  private width = 0;
  private zoom = 1;
  private paged = true;
  private notes: Note[] = [];
  private author = "";
  private showNote?: (note: Note) => void;
  private frame = 0;
  private zoomTimer?: number;
  page = 1;
  ratio = 0;
  get count(): number { return this.doc.numPages; }
  get percent(): number { return Math.round(this.zoom*100); }

  constructor(private view: HTMLElement, private changed: () => void, private error: (e: unknown) => void) {}

  private bounds(number:number): PdfRect {
    return this.autoCrop ? this.crops.get(number) ?? fullPage : fullPage;
  }

  private fitShell(number:number,el:HTMLElement): void {
    const crop = this.bounds(number);
    const shape = (this.shapes.get(number) ?? this.defaultShape)*crop[3]/crop[2];
    el.setCssProps({"--tc-pdf-shape":String(shape)});
    const stage = el.querySelector<HTMLElement>(".tc-pdf-stage");
    if (stage) positionRect(stage,stageRect(crop));
  }

  private stage(el:HTMLElement): HTMLElement {
    const existing = el.querySelector<HTMLElement>(".tc-pdf-stage");
    if (existing) return existing;
    const page = Number(el.dataset.page);
    const stage = el.createDiv({cls:"tc-pdf-stage",attr:{"data-page":page}});
    positionRect(stage,stageRect(this.bounds(page)));
    return stage;
  }

  setAutoCrop(enabled:boolean): void {
    if (this.autoCrop===enabled) return;
    this.autoCrop=enabled;
    if (!this.shells.length) return;
    for (const number of this.crops.keys()) {
      const el = this.paged ? (number===this.page ? this.active : undefined) : this.shells[number-1];
      if (el) this.fitShell(number,el);
    }
    this.reserveLastPage();
    this.restore();
    for (const [number,tile] of this.tiles) this.startRender(number,tile);
  }

  private async probeMargins(page:Page,tile:Tile): Promise<PdfRect> {
    const base = page.getViewport({scale:1});
    const viewport = page.getViewport({scale:640/Math.max(base.width,base.height)});
    const probe = createEl("canvas");
    probe.width = Math.ceil(viewport.width);
    probe.height = Math.ceil(viewport.height);
    const context = probe.getContext("2d");
    if (!context) return fullPage;
    try {
      if (tile.canvas?.width) context.drawImage(tile.canvas,0,0,probe.width,probe.height);
      else {
        tile.paint = page.render({viewport,canvasContext:context,transform:[1,0,0,1,0,0]});
        await tile.paint.promise;
      }
      return detectMargins(context.getImageData(0,0,probe.width,probe.height));
    } catch { return fullPage; }
    finally { probe.width=probe.height=0; }
  }

  async open(source: EpubSource, paged: boolean, page: number, ratio: number, zoom=1): Promise<PdfOutline[]> {
    this.zoom=zoom;
    this.js = await loadPdfJs() as PdfJs;
    if (this.closed) return [];
    const chunk = 256*1024;
    const small = source.size <= 8*1024*1024;
    const initial = await source.read(0,small ? source.size : chunk);
    if (this.closed) return [];
    const options: Record<string,unknown> = { isEvalSupported:false, useSystemFonts:true };
    if (small) options.data = initial;
    else {
      const range = new this.js.PDFDataRangeTransport(source.size,initial);
      range.requestDataRange = (start,end) => {
        void source.read(start,end-start).then(bytes => {
          if (!this.closed) range.onDataRange(start,bytes);
        }).catch(e => { if (!this.closed) this.error(e); });
      };
      Object.assign(options,{range,rangeChunkSize:chunk,disableStream:true,disableAutoFetch:true});
    }
    this.loading = this.js.getDocument(options);
    this.doc = await this.loading.promise;
    if (this.closed) return [];
    this.page = Math.min(page,this.count);
    this.ratio = ratio;
    const first = await this.doc.getPage(this.page);
    if (this.closed) return [];
    this.defaultShape = this.shape(first);
    this.layout(paged);
    return await this.doc.getOutline().catch(()=>null) ?? [];
  }

  async destination(dest: Destination): Promise<void> {
    const target = typeof dest === "string" ? await this.doc.getDestination(dest) : dest;
    const ref = target?.[0];
    const index = typeof ref === "number" ? ref : ref && typeof ref === "object" ? await this.doc.getPageIndex(ref) : -1;
    if (!this.closed && index >= 0) this.go(index+1);
  }

  resize(): void {
    if (!this.shells.length || !this.view.clientWidth) return;
    if (this.width !== this.view.clientWidth) {
      const left = this.width ? this.view.scrollLeft / this.width : 0;
      this.width = this.view.clientWidth;
      this.reserveLastPage();
      // The shells have already reflowed. Keep the same page and relative
      // position instead of interpreting the old pixel offset as a page turn.
      this.view.scrollTop = this.active.offsetTop + this.ratio * this.active.offsetHeight;
      this.view.scrollLeft = left * this.width;
      this.scheduleRerender();
    } else this.reserveLastPage();
  }

  scale(delta: number, pointer?: WheelEvent): void {
    const zoom = delta ? Math.max(50,Math.min(300,this.percent+delta))/100 : 1;
    if (this.zoom===zoom || !this.shells.length) return;
    const anchor = pointer && (pointer.target as Element).closest<HTMLElement>(".tc-pdf-page");
    const b = anchor?.getBoundingClientRect();
    const page = Number(anchor?.dataset.page);
    this.zoom = zoom;
    for (const el of this.shells) el.setCssProps({ width: `${this.zoom * 100}%` });
    this.reserveLastPage();
    if (b && pointer) {
      const after = this.shells[this.paged?0:page-1].getBoundingClientRect();
      this.view.scrollLeft += after.left+(pointer.clientX-b.left)*after.width/b.width-pointer.clientX;
      this.view.scrollTop += after.top+(pointer.clientY-b.top)*after.height/b.height-pointer.clientY;
    } else {
      this.restore();
    }
    this.changed();
    this.scheduleRerender();
  }

  private scheduleRerender(): void {
    this.view.win.clearTimeout(this.zoomTimer);
    this.zoomTimer = this.view.win.setTimeout(() => {
      this.zoomTimer = undefined;
      for (const [page, tile] of this.tiles) {
        if (!tile.el.clientWidth) continue;
        this.startRender(page, tile);
      }
    }, 120);
  }

  async crop(page:number,[x,y,w,h]:PdfRect):Promise<Blob> {
    const source = this.tiles.get(page)?.canvas;
    if (!source?.width) throw new Error("页面尚未就绪");
    const canvas = createEl("canvas");
    canvas.width = Math.max(1,Math.round(w*source.width));canvas.height = Math.max(1,Math.round(h*source.height));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("无法生成截图");
    context.drawImage(source,source.width*x,source.height*y,source.width*w,source.height*h,0,0,canvas.width,canvas.height);
    try {return await png(canvas);} finally {canvas.width=canvas.height=0;}
  }

  layout(paged: boolean): void {
    if (!this.doc || this.closed) return;
    this.reset();
    this.paged = paged;
    this.width = this.view.clientWidth;
    this.view.empty();
    const fragment = createFragment();
    for (let i=0; i<(paged ? 1 : this.count); i++) {
      const page = paged ? this.page : i+1;
      const el = fragment.createDiv({cls:"tc-pdf-page",attr:{"data-page":page}});
      el.setCssProps({width:`${this.zoom*100}%`});
      this.fitShell(page,el);
      this.shells.push(el);
    }
    this.view.append(fragment);
    this.reserveLastPage();
    this.restore();
    const observer = this.observer = new IntersectionObserver(entries => {
      if (this.observer !== observer) return;
      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        const page = Number(el.dataset.page);
        if (!entry.isIntersecting) this.release(page);
        else if (el.clientWidth && !this.tiles.has(page)) {
          const tile = {el,stage:this.stage(el)};
          this.tiles.set(page,tile);
          this.startRender(page, tile);
        }
      }
    },{root:this.view,rootMargin:preloadMargin});
    for (const el of this.shells) observer.observe(el);
    this.changed();
  }

  private shape(page: Page): number {
    const {width,height} = page.getViewport({scale:1});
    return height/width;
  }

  // A short final page must still be able to reach the top on tall screens.
  private reserveLastPage(): void {
    if (this.paged) return;
    const last = this.shells[this.shells.length-1];
    last.setCssProps({"--tc-pdf-end":`${Math.max(0,this.view.clientHeight-last.offsetHeight)}px`});
  }

  private startRender(number: number, tile: Tile): void {
    // A resize can supersede the initial paint. Its cancellation must not
    // release the replacement render or remove the last visible canvas.
    const gen = (tile.gen ?? 0) + 1;
    tile.gen = gen;
    tile.paint?.cancel();
    tile.text?.cancel();
    void this.render(number, tile, gen).catch((error: unknown) => {
      if (this.tiles.get(number) !== tile || tile.gen !== gen) return;
      if (!tile.canvas) this.release(number);
      tile.el.createDiv({cls:"tc-pdf-error",text:error instanceof Error ? error.message : "页面渲染失败"});
    });
  }

  private async render(number: number, tile: Tile, gen: number): Promise<void> {
    const current = () => this.tiles.get(number) === tile && tile.gen === gen;
    const page = tile.page ?? await this.doc.getPage(number);
    if (!current()) return;
    tile.page = page;
    const {el,stage} = tile;
    el.querySelector(".tc-pdf-error")?.remove();
    const shape = this.shape(page);
    const probe = this.autoCrop && !this.crops.has(number);
    if (probe) {
      const crop = await this.probeMargins(page,tile);
      if (!current()) return;
      this.crops.set(number,crop);
    }
    if (probe || (this.shapes.get(number) ?? this.defaultShape) !== shape) {
      this.shapes.set(number,shape);
      const top = this.active.offsetTop + this.ratio*this.active.offsetHeight;
      this.fitShell(number,el);
      if (number === this.count) this.reserveLastPage();
      this.view.scrollTop += this.active.offsetTop + this.ratio*this.active.offsetHeight-top;
    }
    const viewport = page.getViewport({scale:stage.getBoundingClientRect().width/page.getViewport({scale:1}).width});
    const {width,height,scale} = viewport;
    if (!width || !height) return;
    // Cap both pixel area and side length on high-DPI mobile WebViews.
    const dpr = Math.min(el.win.devicePixelRatio || 1,Math.sqrt(4_000_000/(width*height)),4096/Math.max(width,height));
    const nextCanvas = createEl("canvas");
    nextCanvas.width = Math.max(1,Math.floor(width*dpr));
    nextCanvas.height = Math.max(1,Math.floor(height*dpr));
    const context = nextCanvas.getContext("2d",{alpha:false});
    if (!context) throw new Error("无法创建画布，请缩小页面");
    tile.paint = page.render({viewport,canvasContext:context,transform:[nextCanvas.width/width,0,0,nextCanvas.height/height,0,0]});
    const [content] = await Promise.all([page.getTextContent(),tile.paint.promise]).catch((error: unknown) => {
      nextCanvas.width = nextCanvas.height = 0;
      throw error;
    });
    if (!current()) { nextCanvas.width = nextCanvas.height = 0; return; }
    const oldCanvas = tile.canvas;
    stage.prepend(nextCanvas);
    tile.canvas = nextCanvas;
    if (oldCanvas) { oldCanvas.width = oldCanvas.height = 0; oldCanvas.remove(); }
    el.querySelectorAll(".tc-pdf-text").forEach(node => node.remove());
    const layer = stage.createDiv({cls:"textLayer tc-pdf-text"});
    layer.setCssProps({"--scale-factor":String(scale),"--total-scale-factor":String(scale),"--scale-round-x":"1px","--scale-round-y":"1px"});
    tile.text = new this.js.TextLayer({textContentSource:content,container:layer,viewport});
    await tile.text.render();
    if (!current()) return;
    el.dataset.ready = "true";
    this.paint(number,stage);
  }

  annotate(notes: Note[], author: string, show: (note: Note) => void): void {
    this.notes = notes;
    this.author = author;
    this.showNote = show;
    for (const [page,tile] of this.tiles) if (tile.el.dataset.ready) this.paint(page,tile.stage);
  }

  private paint(page: number, el: HTMLElement): void {
    el.querySelectorAll(".tc-pdf-mark").forEach(mark=>mark.remove());
    for (const note of this.notes) {
      if (!note.kind || note.page !== page) continue;
      const rects = pdfRects(note);
      rects.forEach((rect,i)=>{
        const mark = el.createDiv({cls:`tc-pdf-mark ${note.kind} tc-ink-${note.color}`});
        positionRect(mark,rect);
        if (note.author !== this.author && !note.thought) mark.addClass("is-quiet");
        if (note.thought && i === rects.length-1) {
          mark.addClass("has-comment");
          const bubble = mark.createEl("button",{cls:"tc-pdf-bubble",attr:{"aria-label":`${note.author} · ${note.thought}`}});
          const [x,,w] = this.bounds(page);
          if (rect[0]+rect[2] > x+w-.07) bubble.addClass("at-start");
          bubble.onclick = event => {event.stopPropagation(); this.showNote?.(note);};
        }
      });
    }
  }

  hit(event: MouseEvent): Note | undefined {
    const el = (event.target as Element).closest<HTMLElement>(".tc-pdf-stage");
    if (!el) return;
    const bounds = el.getBoundingClientRect();
    const x = (event.clientX-bounds.left)/bounds.width, y = (event.clientY-bounds.top)/bounds.height;
    const hits = this.notes.filter(n=>n.kind && n.page===Number(el.dataset.page) && pdfRects(n).some(([l,t,w,h])=>x>=l && x<=l+w && y>=t && y<=t+h));
    return hits.find(n=>n.thought) ?? hits[0];
  }

  private get active(): HTMLElement { return this.shells[this.paged ? 0 : this.page-1]; }

  private restore(): void {
    this.view.scrollTop = this.active.offsetTop + this.ratio*this.active.offsetHeight;
    this.view.scrollLeft = 0;
  }

  go(page: number, note?: PdfLocation): void {
    if (!this.shells.length || page < 1 || page > this.count || !Number.isInteger(page)) return;
    const replace = this.paged && this.page !== page;
    this.page = page;
    this.ratio = 0;
    if (replace) this.layout(true);
    else this.restore();
    if (note) {
      const el = this.stage(this.active);
      const [x,y] = pdfRects(note)[0];
      this.view.scrollLeft = this.active.offsetLeft + el.offsetLeft + el.offsetWidth*x - this.view.clientWidth*.2;
      this.view.scrollTop = this.active.offsetTop + Math.max(0,el.offsetTop + el.offsetHeight*y - this.view.clientHeight*.25);
      for (const box of pdfRects(note)) {
        const flash = el.createDiv({cls:"tc-pdf-flash"});
        positionRect(flash,box);
        flash.onanimationend = () => flash.remove();
      }
    }
    this.scrolled();
  }

  scrolled(): void {
    if (!this.shells.length || !this.view.clientWidth || this.frame) return;
    this.frame = this.view.win.requestAnimationFrame(()=>{
      this.frame = 0;
      if (!this.shells.length || !this.view.clientWidth || this.width !== this.view.clientWidth) return;
      const top = this.view.scrollTop;
      if (!this.paged) {
        let lo = 0, hi = this.shells.length;
        while (lo+1 < hi) {
          const mid = (lo+hi)>>>1;
          if (this.shells[mid].offsetTop <= top+1) lo = mid;
          else hi = mid;
        }
        this.page = lo+1;
      }
      this.ratio = Math.max(0,Math.min(1,(top-this.active.offsetTop)/Math.max(1,this.active.offsetHeight)));
      this.changed();
    });
  }

  private release(page: number): void {
    const tile = this.tiles.get(page);
    if (!tile) return;
    this.tiles.delete(page);
    tile.paint?.cancel();
    tile.text?.cancel();
    if (tile.canvas) tile.canvas.width = tile.canvas.height = 0;
    tile.el.empty();
    delete tile.el.dataset.ready;
    tile.page?.cleanup();
  }

  private reset(): void {
    this.view.win.cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.view.win.clearTimeout(this.zoomTimer);
    this.zoomTimer = undefined;
    this.observer?.disconnect();
    this.observer = undefined;
    for (const page of this.tiles.keys()) this.release(page);
    this.shells = [];
  }

  dispose(): void {
    this.closed = true;
    this.reset();
    void this.loading?.destroy().catch(()=>undefined);
  }
}
