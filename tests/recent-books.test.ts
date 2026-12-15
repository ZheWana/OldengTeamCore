import { afterEach, describe, expect, it, vi } from "vitest";
import type { App, DataAdapter } from "obsidian";
import { RecentBooks } from "../src/recent-books";
import { PdfReader, PdfBackend, type PdfOutline } from "../src/pdf-reader";
import { removeBook } from "../src/book-removal";
import { parseBookCard } from "../src/book-index";

const loadPdfJs=vi.hoisted(()=>vi.fn());
vi.mock("obsidian",async importOriginal=>({
  loadPdfJs,
  ...await importOriginal<object>(),Platform:{isDesktopApp:false},FileSystemAdapter:class {},
  getFrontMatterInfo:(text:string)=>({exists:text.startsWith("{"),frontmatter:text}),parseYaml:JSON.parse
}));

describe("recent books",()=>{
  const stamp={size:3,mtime:1};
  it("reuses source bytes after transfer and evicts the least recently used book",async()=>{
    const readBinary=vi.fn(async()=>new Uint8Array([1,2,3]).buffer);
    const cache=new RecentBooks({readBinary} as unknown as DataAdapter);
    const a=cache.acquire("a.pdf",stamp);
    const buffer=(await a.entry.source.read(0,3)).buffer;
    structuredClone(buffer,{transfer:[buffer]});
    await a.release();
    await cache.acquire("b",stamp).release();
    const hot=cache.acquire("a.pdf",stamp);
    expect(hot.entry).toBe(a.entry);
    expect([...await hot.entry.source.read(1,2)]).toEqual([2,3]);
    expect(readBinary).toHaveBeenCalledTimes(1);
    await hot.release();
    await cache.acquire("c",stamp).release();
    expect(cache.acquire("b",stamp).hit).toBe(false);
  });
  it("rejects stale sizes, timestamps, paths and explicit invalidation",async()=>{
    const cache=new RecentBooks({} as DataAdapter);
    for (const [path,stat] of [["a",stamp],["a",{...stamp,size:4}],["a",{size:4,mtime:5}],["moved",stamp]] as const) {
      const lease=cache.acquire(path,stat);
      expect(lease.hit).toBe(false);
      await lease.release();
    }
    cache.invalidate("moved");
    expect(cache.acquire("moved",stamp).hit).toBe(false);
  });
  it("keeps an evicted PDF alive until the last open tab releases it",async()=>{
    const cache=new RecentBooks({} as DataAdapter),dispose=vi.fn();
    const a=cache.acquire("a",stamp),other=cache.acquire("a",stamp);
    a.entry.pdf={dispose} as unknown as PdfBackend;
    cache.clear();
    await a.release();await a.release();
    expect(dispose).not.toHaveBeenCalled();
    await other.release();
    expect(dispose).toHaveBeenCalledOnce();
  });
  it("finishes PDF first layout while the outline is still pending",async()=>{
    let finish!:(items:PdfOutline[])=>void;
    const pending=new Promise<PdfOutline[]>(resolve=>{finish=resolve;});
    const doc={numPages:2,getPage:async()=>({getViewport:()=>({width:100,height:150})}),getOutline:()=>pending};
    const backend={errors:new Set(),open:async()=>({js:{},doc})} as unknown as PdfBackend;
    const view=new PdfReader({} as HTMLElement,vi.fn(),vi.fn());
    const layout=vi.spyOn(view,"layout").mockImplementation(()=>undefined),outline=vi.fn();
    await view.open(backend,true,2,0,1,outline);
    expect(layout).toHaveBeenCalledOnce();expect(outline).not.toHaveBeenCalled();
    finish([{title:"章",dest:null,items:[]}]);
    await vi.waitFor(()=>expect(outline).toHaveBeenCalledOnce());
  });
});

describe("PDF first paint",()=>{
  afterEach(()=>{vi.unstubAllGlobals();loadPdfJs.mockReset();});
  it("reuses parsed documents, destroying idle proxies on eviction and deletion and live ones on unload",async()=>{
    const cache=new RecentBooks({readBinary:async()=>new ArrayBuffer(3)} as unknown as DataAdapter);
    const stamp={size:3,mtime:1};
    const getDocument=vi.fn(()=>({promise:Promise.resolve({destroy:vi.fn(async()=>undefined)})}));
    loadPdfJs.mockResolvedValue({getDocument});
    async function open(path:string) {
      const lease=cache.acquire(path,stamp);
      const backend=lease.entry.pdf ??= new PdfBackend(lease.entry.source);
      return {lease,doc:(await backend.open()).doc};
    }
    const a=await open("a.pdf");await a.lease.release();
    const hot=await open("a.pdf");await hot.lease.release();
    expect(hot.doc).toBe(a.doc);expect(getDocument).toHaveBeenCalledOnce();
    const b=await open("b.pdf");await b.lease.release();
    const c=await open("c.pdf");
    expect(a.doc.destroy).toHaveBeenCalledOnce();
    cache.invalidate("b.pdf");expect(b.doc.destroy).toHaveBeenCalledOnce();
    cache.invalidate("c.pdf");expect(c.doc.destroy).not.toHaveBeenCalled();
    cache.shutdown();await c.lease.release();expect(c.doc.destroy).toHaveBeenCalledOnce();
  });
  it("requests a 1 MiB local prefix and cancels an unresolved document via the loading task",async()=>{
    const read=vi.fn(async()=>new Uint8Array(1024*1024));
    const backend=new PdfBackend({size:30*1024*1024,read});
    const destroy=vi.fn(async()=>undefined);
    let finish!:()=>void;
    const promise=new Promise<void>(resolve=>{finish=resolve;});
    const getDocument=vi.fn(()=>({promise,destroy}));
    loadPdfJs.mockResolvedValue({getDocument,PDFDataRangeTransport:class {}});
    const pending=backend.open();
    await vi.waitFor(()=>expect(getDocument).toHaveBeenCalledWith(expect.objectContaining({rangeChunkSize:1048576})));
    expect(read).toHaveBeenCalledWith(0,1048576);
    backend.dispose();backend.dispose();finish();
    await expect(pending).rejects.toThrow("电子书已关闭");expect(destroy).toHaveBeenCalledOnce();
  });

  it("transfers a bounded last paint once and disposes stale pixels on resize or eviction",()=>{
    const backend=new PdfBackend({size:3,read:async()=>new Uint8Array(3)});
    const owner={} as Document;
    vi.stubGlobal("document",owner);
    const canvas={ownerDocument:owner,width:900,height:1200,remove:vi.fn()} as unknown as HTMLCanvasElement;
    expect(backend.keepPaint(2,canvas)).toBe(true);
    expect(backend.takePaint(1,900,1200,owner)).toBeUndefined();
    expect(backend.takePaint(2,900,1200,owner)).toBe(canvas);
    expect(backend.takePaint(2,900,1200,owner)).toBeUndefined();
    backend.keepPaint(2,canvas);
    expect(backend.takePaint(2,901,1200,owner)).toBeUndefined();
    expect(canvas.width).toBe(0);
    canvas.width=2000;canvas.height=1500;
    expect(backend.keepPaint(2,canvas)).toBe(false);
    canvas.width=900;
    expect(backend.keepPaint(2,canvas)).toBe(true);
    backend.dispose();expect(canvas.width).toBe(0);
  });

  function fixture() {
    const draws:number[]=[],attached:number[]=[],samples:number[]=[];
    const finish=new Map<number,()=>void>();
    let notify!:(entries:unknown[])=>void;
    const shells:{dataset:{page:string}}[]=[];
    const element=(page=0)=>({
      dataset:{page:String(page)},clientWidth:600,offsetHeight:900,offsetTop:0,
      win:{devicePixelRatio:1,clearTimeout:vi.fn(),cancelAnimationFrame:vi.fn(),requestAnimationFrame:()=>1},
      empty:vi.fn(),append:vi.fn(),setCssProps:vi.fn(),querySelector:()=>null,
      getBoundingClientRect:()=>({width:600}),prepend:()=>attached.push(page),
      createDiv:():unknown=>element(page)
    });
    vi.stubGlobal("createFragment",()=>({createDiv:({attr}:{attr:{"data-page":number}})=>{
      const el=element(attr["data-page"]);shells[attr["data-page"]-1]=el;return el;
    }}));
    vi.stubGlobal("IntersectionObserver",class {
      constructor(callback:typeof notify){notify=callback;}
      observe(){} disconnect(){}
    });
    vi.stubGlobal("document",{});
    vi.stubGlobal("createEl",()=>({ownerDocument:document,remove:vi.fn(),getContext:()=>({getImageData:()=>({width:192,height:288,data:new Uint8ClampedArray(192*288*4)})})}));
    const doc={numPages:4,getOutline:async()=>[],getPage:async(n:number)=>({
      getViewport:({scale}:{scale:number})=>({width:600*scale,height:900*scale,scale}),
      render:({viewport}:{viewport:{width:number}})=>{
        if (viewport.width<300) {samples.push(viewport.width);return {promise:Promise.resolve(),cancel:vi.fn()};}
        draws.push(n);
        return {promise:new Promise<void>(resolve=>finish.set(n,resolve)),cancel:vi.fn()};
      },
      getTextContent:()=>new Promise(()=>undefined),cleanup:vi.fn()
    })};
    loadPdfJs.mockResolvedValue({getDocument:()=>({promise:Promise.resolve(doc)})});
    const backend=new PdfBackend({size:3,read:async()=>new Uint8Array(3)});
    const reader=()=>new PdfReader(element() as unknown as HTMLElement,vi.fn(),vi.fn());
    const observe=(...pages:number[])=>notify(pages.map(n=>({target:shells[Math.abs(n)-1],isIntersecting:n>0})));
    return {reader,backend,draws,attached,samples,finish,observe};
  }
  it("defers neighbors until the newest target canvas mounts, even with its text pending",async()=>{
    const {reader,backend,observe,draws,attached,finish}=fixture(),view=reader();
    await view.open(backend,false,1,0);observe(2,3,4,-4);
    expect(draws).toEqual([1]);
    view.go(3);finish.get(1)!();
    await vi.waitFor(()=>expect(attached).toEqual([1]));
    expect(draws).toEqual([1,3]);
    finish.get(3)!();
    await vi.waitFor(()=>expect(draws).toEqual([1,3,2]));
    expect(attached).toEqual([1,3]);view.dispose();
  });
  it("drops an offscreen pending page without releasing the queue ahead of its replacement",async()=>{
    const {reader,backend,observe,draws,attached,finish}=fixture(),view=reader();
    await view.open(backend,false,1,0);
    observe(-1,2,3);view.go(2);finish.get(1)!();
    await vi.waitFor(()=>expect(draws).toEqual([1,2]));
    finish.get(2)!();
    await vi.waitFor(()=>expect(draws).toEqual([1,2,3]));
    expect(attached).toEqual([2]);view.dispose();
  });
  it("probes at 192px once and reuses the crop after closing and reopening",async()=>{
    const {reader,backend,draws,samples,finish}=fixture();
    for (let i=1;i<=2;i++) {
      const view=reader();view.setAutoCrop(true);
      await view.open(backend,true,1,0);
      await vi.waitFor(()=>expect(draws).toHaveLength(i));
      finish.get(1)!();view.dispose();
    }
    expect(samples).toEqual([192]);expect(backend.crops.has(1)).toBe(true);
  });
});

describe("remove books",()=>{
  const path="书库/海.md",ebook="assets/sea.pdf",cover="assets/sea.png";
  const fm={type:"book",ebook,cover},book=parseBookCard(path,fm)!;
  function fixture(shared:boolean) {
    const data=new Map([[path,JSON.stringify(fm)],[ebook,"pdf"],[cover,"png"],["批注.md","想法"],["长文.md","书评"]]);
    if (shared) data.set("私人笔记/书库/另一张.md",JSON.stringify({type:"book",ebook}));
    const files=[...data.keys()].map(path=>({path,name:path.split("/").pop(),stat:{mtime:1}}));
    const read=async(f:{path:string})=>data.get(f.path);
    const events:string[]=[];
    const app={vault:{getFileByPath:(p:string)=>files.find(f=>f.path===p&&data.has(p)),getMarkdownFiles:()=>files.filter(f=>f.path.endsWith(".md")&&data.has(f.path)),read,cachedRead:read},metadataCache:{resolvedLinks:{},getFirstLinkpathDest:()=>undefined},fileManager:{trashFile:async(f:{path:string})=>{events.push(f.path);data.delete(f.path);}}} as unknown as App;
    return {app,data,events,close:async()=>{events.push("closed");}};
  }
  it("closes first, preserves cross-shelf references, notes and articles",async()=>{
    const {app,data,events,close}=fixture(true);
    await removeBook(app,book,true,close);
    expect(events).toEqual(["closed",path,cover]);
    expect(data.get(ebook)).toBe("pdf");expect(data.get("批注.md")).toBe("想法");expect(data.get("长文.md")).toBe("书评");
  });
  it("preserves embedded covers and removes an orphan ebook",async()=>{
    const {app,data,close}=fixture(false);
    data.set("长文.md","![[sea.png]]");
    await removeBook(app,book,true,close);
    expect(data.has(ebook)).toBe(false);expect(data.has(cover)).toBe(true);
  });
  it("distinguishes a separate same-named private copy",async()=>{
    const {app,data,close}=fixture(true);
    data.set("私人笔记/书库/另一张.md",JSON.stringify({type:"book",ebook:`[[私人笔记/${ebook}]]`}));
    await removeBook(app,book,true,close);
    expect(data.has(ebook)).toBe(false);
  });
  it("honors unchecked cleanup and rejects a stale confirmation",async()=>{
    const {app,data,close}=fixture(false);
    await expect(removeBook(app,{...book,title:"旧标题"},true,close)).rejects.toThrow("已变更");
    expect(data.has(path)).toBe(true);
    await removeBook(app,book,false,close);
    expect(data.has(cover)&&data.has(ebook)).toBe(true);
  });
});
