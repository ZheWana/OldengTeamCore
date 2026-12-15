import { FileSystemAdapter, Platform, type DataAdapter } from "obsidian";
import { EpubBook, epubSource, type EpubSource } from "./epub-reader";
import { PdfBackend } from "./pdf-reader";

type Stamp = {size:number; mtime:number};
type Handle = {
  read(buffer:Uint8Array, offset:number, length:number, position:number):Promise<{bytesRead:number}>;
  close():Promise<void>;
};
type Disk = {open(path:string, mode:string):Promise<Handle>};

function desktopDisk(adapter:DataAdapter): Disk | undefined {
  if (!Platform.isDesktopApp || !(adapter instanceof FileSystemAdapter)) return;
  const runtime = window as Window & {require?:(name:string)=>unknown};
  try { return (runtime.require?.("fs") as {promises?:Disk} | undefined)?.promises; }
  catch { return; }
}

// The source belongs to the book, never to a particular reader tab. In particular
// a renamed book must not keep calling a getter on a closed or repurposed view.
export class BookSource implements EpubSource {
  private handle?:Promise<Handle>;
  private fallback:EpubSource;
  private disk?:Disk;
  constructor(private adapter:DataAdapter, private path:string, readonly size:number) {
    this.disk = size > 8*1024*1024 ? desktopDisk(adapter) : undefined;
    this.fallback = epubSource(size,()=>adapter.getResourcePath(this.path),()=>adapter.readBinary(this.path));
  }
  get direct():boolean { return !!this.disk; }
  move(path:string):void {
    void this.close();
    this.path=path;
  }
  async close():Promise<void> {
    const pending=this.handle;
    this.handle=undefined;
    if (pending) await pending.then(h=>h.close()).catch(()=>undefined);
  }
  async read(start:number,length:number):Promise<Uint8Array> {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start<0 || length<0 || start+length>this.size) throw new Error("电子书数据越界");
    if (!this.disk || !(this.adapter instanceof FileSystemAdapter)) return this.fallback.read(start,length);
    let file:Handle;
    try {
      this.handle ??= this.disk.open(this.adapter.getFullPath(this.path),"r");
      file=await this.handle;
    } catch {
      this.disk=undefined;
      return this.fallback.read(start,length);
    }
    const result=new Uint8Array(length);
    for (let offset=0;offset<length;) {
      const {bytesRead}=await file.read(result,offset,length-offset,start+offset);
      if (!bytesRead) throw new Error("电子书读取不完整");
      offset+=bytesRead;
    }
    return result;
  }
}

class CachedBook {
  users=0;
  retained=true;
  epub?:Promise<EpubBook>;
  pdf?:PdfBackend;
  constructor(readonly source:BookSource,readonly mtime:number) {}
  async idle():Promise<void> {
    if (this.users) return;
    if (!this.retained) this.pdf?.dispose();
    await this.source.close();
  }
}

export interface BookLease {
  entry:CachedBook;
  hit:boolean;
  release():Promise<void>;
  discard():void;
}

export class RecentBooks {
  private entries=new Map<string,CachedBook>();
  private retired=new Set<CachedBook>();
  constructor(private adapter:DataAdapter) {}
  acquire(path:string,{size,mtime}:Stamp):BookLease {
    let previous=this.entries.get(path);
    if (previous && (previous.mtime!==mtime || previous.source.size!==size)) {
      this.invalidate(path);
      previous=undefined;
    }
    const entry=previous ?? new CachedBook(new BookSource(this.adapter,path,size),mtime);
    this.entries.delete(path);
    this.entries.set(path,entry);
    entry.users++;
    if (this.entries.size>2) this.invalidate([...this.entries.keys()][0]);
    let released=false;
    return {entry,hit:!!previous,release:async()=>{
      if (released) return;
      released=true;
      entry.users--;
      if (!entry.users) this.retired.delete(entry);
      await entry.idle();
    },discard:()=>{ if (this.entries.get(path)===entry) this.invalidate(path); }};
  }
  invalidate(path:string):void {
    const entry=this.entries.get(path);
    if (!entry) return;
    this.entries.delete(path);
    entry.retained=false;
    if (entry.users) this.retired.add(entry);
    void entry.idle();
  }
  clear():void { for (const key of this.entries.keys()) this.invalidate(key); }
  shutdown():void {
    this.clear();
    // Workspace leaves can outlive plugin unload, even after LRU eviction.
    for (const entry of this.retired) {
      entry.pdf?.dispose();
      void entry.source.close();
    }
    this.retired.clear();
  }
}
