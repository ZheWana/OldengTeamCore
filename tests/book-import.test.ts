import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { DOMParser } from "linkedom";
import { zipSync } from "fflate/browser";
import type { App } from "obsidian";
import { fixtureEpub } from "../scripts/e2e/epub-fixture.mjs";
import { BookLibrary, validateFile } from "../src/book-library";
import { ebookTitleMatches, safeBookTitle } from "../src/book-title";
import { ReadingState } from "../src/reading-state";
import { SerializedPluginData } from "../src/persistence";

const getDocument=vi.hoisted(()=>vi.fn());
vi.mock("obsidian",async original=>({...await original<object>(),loadPdfJs:async()=>({getDocument})}));
afterEach(()=>{vi.unstubAllGlobals();getDocument.mockReset();});

describe("ebook import guards", () => {
  it("collects a local EPUB as a private, content-addressed attachment with one linked card",async()=>{
    const data=fixtureEpub();
    const expected=`私人笔记/assets/tc-sha256-${createHash("sha256").update(data).digest("hex")}.epub`;
    const files=new Map<string,Buffer>();
    const adapter={
      exists:async(path:string)=>files.has(path),mkdir:async()=>{},
      stat:async(path:string)=>files.has(path) ? {type:"file",size:files.get(path)!.length,mtime:1,ctime:1} : null,
      writeBinary:async(path:string,chunk:ArrayBuffer)=>{files.set(path,Buffer.from(chunk));},
      appendBinary:async(path:string,chunk:ArrayBuffer)=>{files.set(path,Buffer.concat([files.get(path)??Buffer.alloc(0),Buffer.from(chunk)]));},
      rename:async(from:string,to:string)=>{files.set(to,files.get(from)!);files.delete(from);},
      remove:async(path:string)=>{files.delete(path);}
    };
    const create=vi.fn(async(path:string,body:string)=>{files.set(path,Buffer.from(body));return {path};});
    const vault={adapter,configDir:".obsidian",getMarkdownFiles:()=>[],getAbstractFileByPath:()=>null,getFolderByPath:()=>({}),create};
    const library=new BookLibrary({vault} as unknown as App,()=>"Alice",vi.fn(),vi.fn(),new ReadingState({},new SerializedPluginData({},vi.fn())));
    const source={format:"epub" as const,size:data.length,read:async(start:number,length:number)=>data.slice(start,start+length),checkUnchanged:vi.fn(async()=>{}),close:vi.fn(async()=>{})};
    const book=await library.collectExternalBook("航海日志.EPUB",source);
    expect(book).toEqual({path:"私人笔记/书库/《航海日志》.md",title:"航海日志",ebook:expected});
    expect(files.get(expected)).toEqual(Buffer.from(data));
    expect(files.get(book.path)?.toString()).toContain(`ebook: "[[${expected}]]"`);
    expect(files.size).toBe(2);
    expect(source.checkUnchanged).toHaveBeenCalledTimes(2);
    expect(source.close).not.toHaveBeenCalled();
  });
  it.each([["a.pdf", "PK\x03\x04"], ["a.epub", "%PDF-"], ["a.pdf", "%PDF"], ["a.epub", "PK\x05\x06"]])("rejects incorrect headers for %s", async (name, data) => {
    await expect(validateFile(new File([data], name), "ebook")).rejects.toThrow(/不是有效的 (PDF|EPUB)/);
  });
  it.each(["a.pdf","a.epub"])("rejects empty %s",async name=>{
    await expect(validateFile(new File([],name),"ebook")).rejects.toThrow("非空");
  });
  it("checks the EPUB container and spine, not just the ZIP magic",async()=>{
    vi.stubGlobal("DOMParser",DOMParser);
    const zip=zipSync({"story.txt":new Uint8Array([1])});
    await expect(validateFile(new File([zip],"fake.epub"),"ebook")).rejects.toThrow(/EPUB.*container.xml/);
    await expect(validateFile(new File([fixtureEpub({opf:false})],"fake.epub"),"ebook")).rejects.toThrow(/EPUB/);
    await validateFile(new File([fixtureEpub()],"book.EPUB"),"ebook");
  });
  it("rejects truncated PDFs before loading a worker",async()=>{
    await expect(validateFile(new File(["%PDF-1.7"],"a.pdf"),"ebook")).rejects.toThrow("不完整");
    expect(getDocument).not.toHaveBeenCalled();
  });
  it.each([["PasswordException","加密"],["InvalidPDFException","损坏"]])("localizes %s and releases the loading task",async(name,message)=>{
    const destroy=vi.fn(async()=>undefined);
    getDocument.mockImplementation(()=>({promise:Promise.reject(Object.assign(new Error("bad"),{name})),destroy}));
    await expect(validateFile(new File(["%PDF-1.7\nstartxref\n123\n%%EOF"],"a.PDF"),"ebook")).rejects.toThrow(message);
    expect(destroy).toHaveBeenCalledOnce();
  });
  it.each(["[书]#^|\\/:*?\"<>","书📚".repeat(200),"#[]^|/**?"])("creates a bounded, link-safe title for %s",raw=>{
    const title=safeBookTitle(raw);
    expect(title).toMatch(/\p{L}/u);expect(title).not.toMatch(/[\\/:*?"<>|#^[\]�]/);
    expect(new TextEncoder().encode(title).length).toBeLessThanOrEqual(160);
  });
  it.each([true,false])("rejects same-title moves before touching either scope: private=%s",async personal=>{
    const card={path:(personal?"私人笔记/":"")+"书库/A.md",basename:"A"};
    const other={path:(personal?"":"私人笔记/")+"书库/B.md"};
    const renameFile=vi.fn(),staged=vi.fn();
    const app={vault:{configDir:".obsidian",getFileByPath:()=>card,getAbstractFileByPath:()=>null,getMarkdownFiles:()=>[card,other]},metadataCache:{getFileCache:()=>({frontmatter:{type:"book",title:"同一本书"}})},fileManager:{renameFile}} as unknown as App;
    const lib=new BookLibrary(app,()=>"Alice",vi.fn(),staged,new ReadingState({},new SerializedPluginData({},vi.fn())));
    await expect(lib.move(card.path)).rejects.toThrow(/书架已有同名书籍/);
    expect(renameFile).not.toHaveBeenCalled();expect(staged).not.toHaveBeenCalled();
  });
  it("moves progress three times, keeping old progress only for a shared source",async()=>{
    const save=vi.fn(),state=new ReadingState({},new SerializedPluginData({},save));
    const a="私人笔记/assets/a.pdf",b="assets/a.pdf";
    await state.savePdf(a,6,.4,12);
    for(const [from,to] of [[a,b],[b,a],[a,b]]) {
      await state.relocate(from,to,false);
      expect(state.get(to)).toMatchObject({page:6,pageCount:12,ratio:.4});expect(state.get(from)).toBeUndefined();
    }
    await state.relocate(b,a,true);expect(state.get(a)).toEqual(state.get(b));
    expect(save).toHaveBeenLastCalledWith({readingProgress:{[a]:state.get(a),[b]:state.get(b)}});
  });
  it.each([
    ["山_海（原书第2版）_高清扫描版.pdf", "《山海》：旅行笔记", true],
    ["Sea-Log — notes.epub", "SEA LOG: Volume I", true],
    ["潮汐图解.epub", "潮汐", true], ["潮汐.pdf", "图解潮汐", true],
    ["航海日志.pdf", "山海", false], ["---.epub", "潮汐", false]
  ] as const)("compares %s to %s", (file, title, matches) => {
    expect(ebookTitleMatches(file, title)).toBe(matches);
  });
});
