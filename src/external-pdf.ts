import { FileSystemAdapter, Platform, type App } from "obsidian";
import type { EpubSource } from "./epub-reader";

export function desktopModule<T>(name: string): T {
  const load = (window as Window & {require?:(name:string)=>unknown}).require;
  if (!Platform.isDesktopApp || !load) throw new Error("请在桌面端打开本机 PDF / EPUB");
  return load(name) as T;
}

// Obsidian already decodes protocol parameters. A literal %23 in a filename
// must not be decoded again. Reject network, device and drive-relative paths.
export function pdfProtocolPath(path: unknown, windows: boolean): string {
  if (typeof path !== "string" || !/\.(pdf|epub)$/i.test(path) || /\p{Cc}/u.test(path) ||
      !(windows ? /^[a-z]:[\\/][^:"*?<>|]+$/i : /^\/(?!\/)/).test(path)) {
    throw new Error("请选择本机 .pdf 或 .epub 文件的绝对路径");
  }
  return path;
}

export function pdfFilename(path:string):string {
  return path.slice(Math.max(path.lastIndexOf("/"),path.lastIndexOf("\\"))+1);
}

interface FileInfo { isFile():boolean; size:number; mtimeMs:number }
interface ReadHandle {
  stat():Promise<FileInfo>;
  read(bytes:Uint8Array, offset:number, length:number, position:number):Promise<{bytesRead:number}>;
  close():Promise<void>;
}
interface Disk {
  realpath(path:string):Promise<string>;
  stat(path:string):Promise<FileInfo>;
  open(path:string,flags:"r"):Promise<ReadHandle>;
}

export interface ExternalBook extends EpubSource {
  format:"pdf"|"epub";
  close():Promise<void>;
  checkUnchanged():Promise<void>;
}

export async function openExternalSource(path:string, vault:string, windows:boolean, disk:Disk):Promise<ExternalBook> {
  pdfProtocolPath(path,windows);
  const format=/\.epub$/i.test(path) ? "epub" : "pdf";
  const missing = () => new Error(`找不到本机 ${format.toUpperCase()} 或没有读取权限，请重新选择文件，也可从最近列表移除`);
  const [target,base] = await Promise.all([disk.realpath(path),disk.realpath(vault)]).catch(()=>{throw missing();});
  pdfProtocolPath(target,windows);
  const key = (s:string) => windows ? s.replace(/\\/g,"/").toLowerCase() : s;
  if (key(target).startsWith(key(base).replace(/\/$/,"")+"/")) throw new Error("这是库内电子书，请使用「用 Team Core 阅读器打开」");
  if (!target.toLowerCase().endsWith(`.${format}`)) throw new Error("电子书文件类型与原文件不一致");
  const stat = await disk.stat(target).catch(()=>{throw missing();});
  if (!stat.isFile()) throw missing();
  const handle = await disk.open(target,"r").catch(()=>{throw missing();});
  try {
    const {size,mtimeMs} = await handle.stat();
    const source:ExternalBook = {
      format,size, close:()=>handle.close(),
      async checkUnchanged() {
        const current=await handle.stat();
        if (current.size!==size || current.mtimeMs!==mtimeMs) throw new Error("原文件已变化，请重新打开后再收录");
      },
      async read(start,length) {
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start<0 || length<0 || start+length>size) throw new Error("电子书数据越界");
        const bytes=new Uint8Array(length);
        for (let offset=0;offset<length;) {
          const {bytesRead}=await handle.read(bytes,offset,length-offset,start+offset);
          if (!bytesRead) throw new Error("电子书读取不完整，请重新打开");
          offset+=bytesRead;
        }
        return bytes;
      }
    };
    const header=await source.read(0,Math.min(format==="epub" ? 4 : 1024,size));
    if (format==="epub") {
      if (String.fromCharCode(...header)!=="PK\x03\x04") throw new Error("文件不是有效的 EPUB");
    } else if (!new TextDecoder().decode(header).includes("%PDF-")) throw new Error("文件不是有效的 PDF");
    return source;
  } catch (error) { await handle.close(); throw error; }
}

export function readExternalBook(app:App,path:string):Promise<ExternalBook> {
  const adapter=app.vault.adapter;
  if (!Platform.isDesktopApp || !(adapter instanceof FileSystemAdapter)) throw new Error("请在桌面端打开本机 PDF / EPUB");
  return openExternalSource(path,adapter.getBasePath(),Platform.isWin,desktopModule<{promises:Disk}>("fs").promises);
}
