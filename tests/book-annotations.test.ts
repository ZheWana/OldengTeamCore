import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { BookAnnotations, annotationDraft, appendAnnotation, changeAnnotation, parseAnnotations, annotationPath, type Annotation } from "../src/book-annotations";

vi.mock("obsidian", async importOriginal => ({...await importOriginal<object>(),
  getFrontMatterInfo: (s:string) => ({exists:s.startsWith("---\n"),frontmatter:s.split("---")[1]}),
  parseYaml: (s:string) => Object.fromEntries(s.trim().split("\n").map(line=>{
    const [key,value] = line.split(": ");
    return [key,value.startsWith('"') ? JSON.parse(value) : value];
  }))
}));

const book = {path:"书库/《旅途》.md", title:"旅途",ebook:"assets/book.epub"};
const note: Annotation = {id:"test",spine:0,start:4,end:9,color:"blue",created:"2026-12-14",chapter:"起航",quote:"海🌊\n风",thought:"第一行\n\n## 想法\n> 原文\n<!-- team-core-end -->"};
const priv = "私人笔记/读书批注/《旅途》- Alice.md", pub = "书库/批注/《旅途》- Alice.md";
const body = (author:string) => appendAnnotation(`---\ntype: book-annotation\nbook: "[[书库/《旅途》]]"\nauthor: "${author}"\n---\n`,note);

function setup(fallback?:string) {
  const files:Record<string,string> = {[book.path]:"card"};
  type File = {path:string};
  const file = (path:string)=>path in files ? {path} : null;
  const read = async ({path}:File)=>files[path];
  const renameFile = vi.fn(async (entry:File,dest:string)=>{files[dest]=files[entry.path];delete files[entry.path];entry.path=dest;});
  const app = {
    vault:{ configDir:".obsidian",getFileByPath:file,getAbstractFileByPath:file,getMarkdownFiles:()=>Object.keys(files).map(file),
      adapter:{exists:async (path:string)=>path in files},getFolderByPath:()=>null,createFolder:vi.fn(),read,cachedRead:read,
      create:async (path:string,s:string)=>{files[path]=s;},process:async ({path}:File,fn:(s:string)=>string)=>{files[path]=fn(files[path]);}},
    fileManager:{renameFile,processFrontMatter:async({path}:File,update:(fm:Record<string,unknown>)=>void)=>{
      const original=files[path];
      const fm={type:"book-annotation",author:original.includes('author: "Alice"')?"Alice":"Bob",book:JSON.parse(/^book: (.+)$/m.exec(original)![1]) as string};
      update(fm);
      files[path]=original.replace(/^book: .+$/m,`book: ${JSON.stringify(fm.book)}`);
    }},metadataCache:{getFirstLinkpathDest:(target:string)=>file(target+".md") ?? (fallback&&target==="书库/《旅途》"?file(fallback):null),
      getFileCache:({path}:File)=>({frontmatter:path===book.path? {type:"book",ebook:book.ebook} :
        {type:"book-annotation",book:"[[书库/《旅途》]]",author:files[path].includes("Alice")?"Alice":"Bob"}})}
  } as unknown as App;
  return {files,renameFile,service:new BookAnnotations(app,()=>"Alice")};
}

describe("book annotations",()=>{
  it("repairs only my stale private backlink when automatic link updates are off",async()=>{
    const other=priv.replace("Alice","Bob"),edited=priv.replace("Alice","other"),dest="私人笔记/"+book.path;
    const {files,service}=setup(dest);
    files[priv]=files[pub]=files[edited]=body("Alice");
    files[other]=body("Bob");
    const refs=service.privateReferences(book);
    expect(refs.map(f=>f.path).sort()).toEqual([priv,edited].sort());
    files[dest]=files[book.path];delete files[book.path];
    const redirected=files[edited]=body("Alice").replace("[[书库/《旅途》]]","[[书库/另一本书]]");
    await service.retargetPrivate(refs,book.path,dest);
    expect(files[priv]).toBe(body("Alice").replace("[[书库/《旅途》]]","[[私人笔记/书库/《旅途》]]"));
    expect(files[edited]).toBe(redirected);
    expect(files[pub]).toBe(body("Alice"));
    expect(files[other]).toBe(body("Bob"));
  });
  it("exports only my private and public excerpts in chapter and offset order",()=>{
    const mine = {...note,path:priv,scope:"private" as const,author:"Alice",thought:"起航的想法"};
    const draft=annotationDraft([{...mine,spine:2,chapter:"返航",quote:"码头",thought:""},
      {...mine,author:"Bob",quote:"别人的摘录"},mine,{...mine,path:pub,scope:"public",start:0,quote:"船",thought:"公开"}],"Alice");
    expect(draft).toBe("## 起航\n\n> 船\n\n公开\n\n> 海🌊\n> 风\n\n起航的想法\n\n## 返航\n\n> 码头\n");
    expect(()=>annotationDraft([mine],"Bob")).toThrow("没有你的批注");
    expect(()=>annotationDraft([mine],"")).toThrow("用户名");
  });
  it("preserves UTF-16 ranges, multi-line comments, CRLF and unrelated Markdown on edit/delete",()=>{
    const text = appendAnnotation("开头\r\n",note)+"手写内容\r\n";
    expect(parseAnnotations(text)[0]).toMatchObject(note);
    const edited = changeAnnotation(text,note,"更新");
    const entry = parseAnnotations(edited)[0];
    expect(entry.thought).toBe("更新");
    expect(changeAnnotation(edited,entry,null)).toBe("开头\r\n\r\n手写内容\r\n");
    expect(()=>changeAnnotation(edited,note,null)).toThrow("变化");
  });
  it("isolates damaged markers, unclosed legacy records and duplicate ids",()=>{
    const raw = '## 章\n> 文\n<!-- team-core-loc: {"id":"a","spine":0,"start":1,"end":2} -->\n想法\n\n手写正文\n';
    const bad = raw.replace('"end":2','"end":0')+raw.replace('"id"','xx');
    const parsed = parseAnnotations(bad+raw);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({thought:"想法",color:"yellow"});
    expect(changeAnnotation(bad+raw,parsed[0],null)).toContain("手写正文");
    expect(()=>changeAnnotation(raw+raw,parsed[0],null)).toThrow("变化");
  });
  it("creates privately, moves via file manager, appends publicly and retracts with the same ids",async()=>{
    const {files,service,renameFile}=setup();
    await service.add(book,note,"green");
    expect(files[priv]).toContain('book: "[[书库/《旅途》]]"');
    const first = (await service.collect(book)).notes[0];
    expect(first).toMatchObject({scope:"private",author:"Alice",color:"green"});
    await service.toggle(book,first);
    expect(files[priv]).toBeUndefined();
    await service.add(book,note,"pink","公开");
    const {notes}=await service.collect(book);
    expect(notes).toHaveLength(2);
    expect(notes[0]).toMatchObject({scope:"public",id:first.id,path:pub});
    await service.edit(book,notes[1],null);
    await service.toggle(book,notes[0]);
    expect(renameFile).toHaveBeenCalledTimes(2);
    expect(parseAnnotations(files[priv])).toHaveLength(1);
    expect(files[book.path]).toBe("card");
  });
  it("does not publish a private thought if sharing changed while the form was open",async()=>{
    const {files,service}=setup();
    const original=files[pub]=body("Alice");
    await expect(service.add(book,note,"blue","私密内容",undefined,false)).rejects.toThrow("共享范围已变更");
    await expect(service.add(book,note,"green","[[私人笔记/不公开]]")).rejects.toThrow("公共批注");
    expect(files[pub]).toBe(original);
  });
  it("aggregates only this book's public and own private notes and blocks modifying a teammate",async()=>{
    const {files,service}=setup();
    files[priv]=body("Alice"); files["其他/笔记.md"]=body("Bob");
    files["私人笔记/其他.md"]=body("Bob"); files["错书.md"]=body("Bob").replace("旅途","别的书");
    const {notes}=await service.collect(book);
    expect(notes.map(n=>n.author)).toEqual(["Alice","Bob"]);
    await expect(service.edit(book,notes[1],null)).rejects.toThrow("归属");
    files[priv]=body("Bob");
    await expect(service.toggle(book,notes[0])).rejects.toThrow("归属");
  });
  it("rejects path collisions, stale notes, and ambiguous public/private moves",async()=>{
    const {files,service,renameFile}=setup();
    files[priv]=body("Alice"); files[pub]="handwritten";
    const {sources}=await service.collect(book);
    await expect(service.toggle(book,sources[0])).rejects.toThrow("冲突");
    expect(renameFile).not.toHaveBeenCalled();
    expect(files[pub]).toBe("handwritten");
    expect(annotationPath("../标题","A/B","private")).toBe("私人笔记/读书批注/《.._标题》- A_B.md");
    expect(()=>annotationPath("书"," ","public")).toThrow("用户名");
  });
});
