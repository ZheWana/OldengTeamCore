import { execFileSync } from "node:child_process";
import { DOMParser } from "linkedom";
import { fixtureEpub } from "../scripts/e2e/epub-fixture.mjs";
import { EpubBook } from "../src/epub-reader";
import { BookLibrary } from "../src/book-library";
import { expect, it, vi } from "vitest";
import { openExternalSource, pdfFilename, pdfProtocolPath } from "../src/external-pdf";
import { epubMenuKey, pdfMenuArgs, pdfMenuCommand, pdfMenuKey } from "../src/windows-pdf";
import { pdfCitation } from "../src/standalone-pdf";

const vault="中文 # & %23 (库)", name="潮汐 # & %23 (1) ' $HOME.PDF", path=`C:\\下载\\${name}`;

it("opens a range-backed EPUB, checks its package and blocks collection after modification",async()=>{
  const file=path.replace(/PDF$/,"EPUB");
  expect(pdfProtocolPath(file,true)).toBe(file);
  expect(pdfProtocolPath("/Users/me/书.epub",false)).toBe("/Users/me/书.epub");
  for (const bad of ["C:书.epub","\\\\server\\书.epub","\\\\?\\C:\\书.epub","C:\\a\tb.epub","C:\\a.epub:stream.epub"]) expect(()=>pdfProtocolPath(bad,true)).toThrow();
  const bytes=Buffer.from(fixtureEpub());
  const info={size:bytes.length,mtimeMs:1,isFile:()=>true};
  const handle={stat:async()=>info,close:vi.fn(async()=>{}),read:async(dest:Uint8Array,offset:number,length:number,pos:number)=>({bytesRead:bytes.copy(dest,offset,pos,pos+length)})};
  const disk={open:vi.fn(async()=>handle),realpath:async(p:string)=>p,stat:async()=>info};
  const open=()=>openExternalSource(file,"C:\\vault",true,disk);
  await expect(openExternalSource("C:\\Vault\\a.epub","C:\\vault",true,disk)).rejects.toThrow(/库内/);
  const src=await open();
  expect(src.format).toBe("epub");
  expect(disk.open).toHaveBeenCalledWith(file,"r");
  vi.stubGlobal("DOMParser",DOMParser);
  try {
    const book=await EpubBook.open(src);
    expect(book.toc[0].children[0]).toMatchObject({label:"远航",spineIndex:1});
    info.mtimeMs++;
    await expect(BookLibrary.prototype.collectExternalBook.call({} as BookLibrary,"书.epub",src)).rejects.toThrow(/已变化/);
  } finally {vi.unstubAllGlobals();await src.close();}
  bytes.fill(0,4);
  const truncated=await open();
  await expect(EpubBook.open(truncated)).rejects.toThrow(/压缩包/);
  await truncated.close();
  bytes.write("%PDF-");
  await expect(open()).rejects.toThrow(/有效的 EPUB/);
  expect(handle.close).toHaveBeenCalledTimes(3);
});

it("handles exactly one protocol decoding and cites only the basename",()=>{
  const uri=new URL(`obsidian://team-core-pdf?pdf=${encodeURIComponent(path)}`);
  expect(pdfProtocolPath(uri.searchParams.get("pdf"),true)).toBe(path);
  expect(pdfCitation("摘录\n","external-pdf:id.pdf",7,pdfFilename(path))).toBe(`摘录\n\n《${name}》第 7 页`);
  expect(pdfProtocolPath("/Users/me/书名.pdf",false)).toBe("/Users/me/书名.pdf");
  for (const bad of [null,"a.pdf","D:relative.pdf","C:\\file.pdf.exe","C:\\file:stream.pdf","C:\\file\0.pdf","\\\\server\\a.pdf","file:///a.pdf","//server/a.pdf"]) {
    expect(()=>pdfProtocolPath(bad,true)).toThrow(/绝对路径/);
  }
  expect(()=>pdfProtocolPath("//server/a.pdf",false)).toThrow();
});

it("checks the resolved location and uses bounded read-only file ranges",async()=>{
  const bytes=Buffer.from("%PDF-1.7 test");
  const info={size:bytes.length,mtimeMs:1,isFile:()=>true};
  const handle={stat:async()=>info,close:vi.fn(async()=>{}),read:async(dest:Uint8Array,offset:number,length:number,pos:number)=>({bytesRead:bytes.copy(dest,offset,pos,pos+Math.min(3,length))})};
  const disk={open:vi.fn(async()=>handle),realpath:async(p:string)=>p,stat:async()=>info};
  const read=()=>openExternalSource(path,"C:\\Vault",true,disk);
  const src=await read();
  expect(disk.open).toHaveBeenCalledWith(path,"r");
  expect(Buffer.from(await src.read(5,3)).toString()).toBe("1.7");
  await expect(src.read(-1,1)).rejects.toThrow(/越界/);
  await expect(src.read(bytes.length,1)).rejects.toThrow(/越界/);
  info.mtimeMs++;
  await expect(src.checkUnchanged()).rejects.toThrow(/已变化/);
  await src.close();
  bytes.fill(0);
  await expect(read()).rejects.toThrow(/有效/);
  expect(handle.close).toHaveBeenCalledTimes(2);
  disk.realpath=async p=>p===path ? "c:\\VAULT\\私人笔记\\inside.pdf" : p;
  await expect(read()).rejects.toThrow(/库内/);
  disk.realpath=async()=>{throw new Error("ENOENT");};
  await expect(read()).rejects.toThrow(/找不到.*移除/);
  expect(disk.open).toHaveBeenCalledTimes(2);
});

it("registers both per-user verbs without reserved path parameters and removes both subtrees",()=>{
  expect(pdfMenuKey).toBe("HKCU\\Software\\Classes\\SystemFileAssociations\\.pdf\\shell\\OldengTeamCorePDF");
  expect(epubMenuKey).toBe("HKCU\\Software\\Classes\\SystemFileAssociations\\.epub\\shell\\OldengTeamCoreEPUB");
  expect(pdfMenuArgs("query",vault)).toEqual([["query",pdfMenuKey],["query",epubMenuKey]]);
  const [command,label,epub,epubLabel]=pdfMenuArgs("register",vault);
  expect(command[6]).not.toContain("path=");
  expect(command[6]).toContain("&pdf=");
  expect(epub[1]).toBe(epubMenuKey+"\\command");
  expect(epub[6]).toBe(command[6]);
  expect(epubLabel[1]).toBe(epubMenuKey);
  expect(command).toEqual(["add",pdfMenuKey+"\\command","/ve","/t","REG_SZ","/d",pdfMenuCommand(vault),"/f"]);
  expect(command[6]).toMatch(/-WindowStyle Hidden .*obsidian:\/\/team-core-pdf.*"%1"$/);
  expect(label[1]).toBe(pdfMenuKey);
  expect(label[6]).toContain(vault);
  expect(pdfMenuArgs("remove",vault)).toEqual([["delete",pdfMenuKey,"/f"],["delete",epubMenuKey,"/f"]]);
});

it.runIf(process.platform==="win32").each([path,path.replace(/PDF$/,"epub")])("round trips %s through Windows PowerShell without launching Obsidian",(path)=>{
  const script=pdfMenuCommand(vault).split('-Command "')[1].split('" "%1"')[0].replace("Start-Process ","Write-Output ");
  const output=execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-Command",script,path],{encoding:"utf8",windowsHide:true});
  const uri=new URL(output.trim());
  expect(uri.host).toBe("team-core-pdf");
  expect(uri.searchParams.get("vault")).toBe(vault);
  expect(uri.searchParams.get("pdf")).toBe(path);
  expect(uri.searchParams.has("path")).toBe(false);
});
