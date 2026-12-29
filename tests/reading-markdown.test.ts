import { describe,expect,it,vi } from "vitest";
import { parseYaml, type App } from "obsidian";
import * as obsidian from "obsidian";
import { ReadingState } from "../src/reading-state";
import { syncInboxRoute } from "../src/inbox-routing";
import { uniqueAssetRenames, createEmptyManifest } from "../src/manifest";
import { ReadingStore } from "../src/reading-store";
import { SerializedPluginData } from "../src/persistence";
import { emptyLedger,ledgerDocument,ledgerPath,hasPersonalReading, latestPosition, mergeReading, readingDocument, readingOnlyChange } from "../src/reading-markdown";
import { boardInbox, setBoardInbox, boardOpenMode, layoutOnlyChange, mergeBoard, setBoardLayout, setBoardOpenMode } from "../src/kanban-settings";
import { isKanbanBoardFrontmatter, parseKanbanMarkdown, serializeKanbanMarkdown } from "../src/kanban-parser";

const card="私人笔记/书库/我的书.md",ebook="私人笔记/assets/book.epub";
const note=`---\r\ntype: "book"\r\ntitle: "01" # preserve\r\nebook: "[[${ebook}]]"\r\n---\r\nreading_minutes: 正文\r\n`;
function fixture(resolve: (target:string)=>{path:string}|null=()=>null) {
  const files=new Map([[card,note]]);
  const handles=new Map<string,{path:string;extension:string;stat:{mtime:number}}>();
  const vault={
    configDir:'.obsidian',
    adapter:{exists:async(path:string)=>files.has(path),read:async(path:string)=>files.get(path)!,
      write:async(path:string,text:string)=>files.set(path,text),remove:async(path:string)=>files.delete(path)},
    read:async(file:{path:string})=>files.get(file.path)!,
    getFileByPath:(path:string)=>{
      if (!files.has(path)) return null;
      if (!handles.has(path)) handles.set(path,{path,extension:"md",stat:{mtime:1}});
      return handles.get(path);
    },
    cachedRead:async(file:{path:string})=>files.get(file.path)!,
    getFolderByPath:()=>true,
    getMarkdownFiles:()=>[...files.keys()].filter(path=>path.endsWith(".md")).map(path=>vault.getFileByPath(path)),
    create:async(path:string,text:string)=>{files.set(path,text);return vault.getFileByPath(path);},
    process:async(file:{path:string},apply:(s:string)=>string)=>files.set(file.path,apply(files.get(file.path)!))
  };
  const app={vault,fileManager:{trashFile:async(file:{path:string})=>files.delete(file.path)},metadataCache:{getFirstLinkpathDest:resolve,getFileCache:({path}:{path:string})=>({frontmatter:parseYaml(files.get(path)!.split("---")[1])})}} as unknown as App;
  const start=(data:unknown={},indexed=true)=>{
    const state=new ReadingState(data,new SerializedPluginData(data,vi.fn()));
    state.markdown=new ReadingStore(app,state,async()=>{});
    if (indexed) for (const path of files.keys()) state.markdown.index(app.vault.getFileByPath(path)!,false,files.get(path));
    return state;
  };
  return {files,start,app};
}

describe("Markdown reading records",()=>{
  it('keeps a local note override and pauses competing boards until explicit selection succeeds',async()=>{
    const {files,app}=fixture(),a='私人笔记/A.md',b='私人笔记/B.md';
    const route=(updatedAt:number)=>setBoardInbox('---\nkanban-plugin: board\n---\n## Inbox\n',{section:'Inbox',feedback:'',updatedAt});
    files.set(b,route(9999));files.set(a,route(1));
    const target={inboxTargetNotePath:card,inboxTargetSection:'My heading',inboxFeedbackSection:''};
    expect(await syncInboxRoute(app,target)).toBe(false);
    expect(target.inboxTargetNotePath).toBe(card);
    const auto={...target,inboxTargetNotePath:''};
    await expect(syncInboxRoute(app,auto)).rejects.toThrow(/A\.md.*B\.md/);
    const write=app.vault.process.bind(app.vault);
    const spy=vi.spyOn(app.vault,'process').mockImplementation(async(f,fn)=>{if(f.path===b)throw Error('denied');return write(f,fn);});
    await expect(syncInboxRoute(app,{...target,inboxTargetNotePath:a},true)).rejects.toThrow('denied');
    await expect(syncInboxRoute(app,auto)).rejects.toThrow(/暂停/);
    spy.mockRestore();
    await syncInboxRoute(app,{...target,inboxTargetNotePath:a},true);
    expect(boardInbox(files.get(b)!)).toBeUndefined();
    expect(await syncInboxRoute(app,auto)).toBe(true);expect(auto.inboxTargetNotePath).toBe(a);
  });
  it('discovers the inbox route on a second device after a move, preserving other board keys',async()=>{
    const {files,app}=fixture();
    const path='私人笔记/board.md', moved='私人笔记/other.md';
    const settings={inboxTargetNotePath:path,inboxTargetSection:'待办',inboxFeedbackSection:'反馈'};
    files.set(path,'---\nkanban-plugin: board\n---\n## 待办\n\n%% kanban:settings\n```\n{"theme":"test"}\n```\n%%\n');
    expect(await syncInboxRoute(app,settings)).toBe(true);
    const content=files.get(path)!;
    expect(content).toContain('"theme":"test"');
    files.set(moved,content);files.delete(path);
    const fresh={inboxTargetNotePath:'',inboxTargetSection:'',inboxFeedbackSection:''};
    expect(await syncInboxRoute(app,fresh)).toBe(true);
    expect(fresh).toEqual({...settings,inboxTargetNotePath:moved});
    expect(files.get(moved)).toEqual(content);
  });

  it('moves ledger rows after a unique remote rename, deferring lazy downloads and ignoring ambiguous copies',async()=>{
    const {files,start}=fixture();
    const a='assets/plain.pdf',b='assets/moved.pdf';
    const before=createEmptyManifest(),after=createEmptyManifest();
    const entry={sha256:'a'.repeat(64),size:100,mime:'application/pdf',uploadedAt:new Date().toISOString(),uploadedBy:'alice'};
    before.files[a]=entry;after.files[b]=entry;
    const state=start();
    await state.savePdf(a,3,.3,10,'');
    await state.recordEbookRenames(uniqueAssetRenames(before,after));
    await state.markdown!.reconcileRenames();
    expect(state.get(b)?.page).toBe(3);
    expect(state.ebookRenameEntries()).toEqual([[a,b]]);
    files.set(b,'pdf');
    await state.markdown!.reconcileRenames();
    expect(start().get(b)?.page).toBe(3);
    expect(start().get(a)).toBeUndefined();
    after.files['assets/copy.pdf']=entry;
    expect(uniqueAssetRenames(before,after).size).toBe(0);
  });
  it('recovers the missing old key on card reopen even without a device rename record',async()=>{
    const {files,start}=fixture();
    const old='assets/old.pdf',next='assets/new.pdf';
    files.set(card,note.replace(ebook,old));
    await start().markdown!.save(old,card,{page:4,pageCount:12,ratio:.3,updatedAt:87},6);
    files.set(card,note.replace(ebook,next));
    files.set(next,'pdf');
    const cold=start();
    expect(cold.ebookRenameEntries()).toEqual([]);
    await cold.markdown!.migrate(next,card);
    await cold.markdown!.migrate(next,card);
    const reopened=start();
    expect(reopened.get(old)).toBeUndefined();
    expect(reopened.get(next)?.page).toBe(4);
    expect(reopened.markdown!.minutes(next)).toBe(6);
  });
  it('waits for resolution before retiring two ambiguous short links on cold startup',async()=>{
    const {files,start,app}=fixture();let resolved=false;
    const other='私人笔记/书库/乙.md',target='私人笔记/乙/book.epub';
    app.metadataCache.getFirstLinkpathDest=(_name,source)=>resolved?app.vault.getFileByPath(source===card?ebook:target):null;
    files.set(ebook,'');files.set(target,'');
    const ready=new Map<string,()=>void>();
    Object.assign(app.metadataCache,{on:(event:string,fn:()=>void)=>ready.set(event,fn)});
    for(const [path,minutes] of [[card,12],[other,7]] as const)files.set(path,readingDocument(note.replace(ebook,'book.epub'))!.render({minutes,progress:{spineIndex:2,ratio:.3,updatedAt:30}}));
    const store=start({},false).markdown!;store.watchResolution();await store.migrateAll();
    expect(files.has(ledgerPath)).toBe(false);expect(files.get(card)).toContain('reading_minutes: 12');
    resolved=true;ready.get('resolved')!();await store.refresh();
    expect(store.minutes(ebook)).toBe(12);expect(store.minutes(target)).toBe(7);expect(store.position(ebook)?.updatedAt).toBe(30);
    expect(store.position('book.epub')).toBeUndefined();expect(files.get(other)).not.toContain('reading_minutes: 7');
  });
  it("recognizes legacy quote stripping but protects altered metadata, comments and prose",()=>{
    const base='\uFEFF---\ntype: "book"\ntitle: "one" # keep\nebook: "[[a.epub]]"\n---\n正文';
    const changed=readingDocument(base)!.render({minutes:3}).replace('"one"','one').replace('"book"','book');
    expect(readingOnlyChange(base,changed)).toBe(true);
    for(const other of [changed+"!",changed.replace("one","two"),changed.replace("# keep","# edited"),base])expect(readingOnlyChange(base,other)).toBe(false);
  });
  it.each(["reading_minutes: 2 # note","reading_minutes: 1\nreading_minutes: 2","title: [\nreading_minutes: 4"])("blocks rewriting and publication of unsafe YAML: %s",line=>{
    const text=`---\ntype: book\nebook: a.epub\n${line}\n---\n`;
    expect(hasPersonalReading(text)).toBe(true);
    expect(readingDocument(text)).toBeUndefined();
    expect(mergeReading(note,note,text)).toBeUndefined();
    expect(readingOnlyChange(note,text)).toBe(false);
  });
  it("keeps the last PDF page on a suffixless resolved link while adding time",async()=>{
    const pdf="assets/book.pdf";
    const {files,start}=fixture(target=>target==="book"?{path:pdf}:null);
    const text=note.replace(ebook,"book");
    const progress={page:7,pageCount:7,ratio:1,updatedAt:99};
    files.set(card,readingDocument(text)!.render({progress,minutes:1}));
    const state=start({},false);
    await state.markdown!.migrate(pdf,card);
    expect(state.get(pdf)).toEqual(progress);
    await state.markdown!.save(pdf,card,undefined,1);
    expect(start().get(pdf)).toEqual(progress);
    expect(start().markdown!.minutes(pdf)).toBe(2);
  });
  it("never removes a quoted continuation that resembles a reading field",()=>{
    const yaml='type: book\nebook: "[[a.epub]]"\ntitle: "第一行\nreading_minutes: 3"\n';
    const indented=`---\n${yaml.replace("\nreading_minutes:","\n  reading_minutes:")}---\n正文`;
    expect(readingDocument(indented)?.render({minutes:2})).toContain('  reading_minutes: 3"\nreading_minutes: 2');
    // Simulate a permissive host parser accepting an unindented continuation.
    const parser=vi.spyOn(obsidian,"parseYaml").mockReturnValueOnce({type:"book",ebook:"[[a.epub]]",title:"第一行 reading_minutes: 3"});
    try {expect(readingDocument(`---\n${yaml}---\n正文`)).toBeUndefined();}
    finally {parser.mockRestore();}
  });
  it("merges BOM PDFs with padded aliases without interpreting newer EPUB positions as pages",()=>{
    const pdf={page:2,pageCount:5,ratio:.5,updatedAt:5};
    const epub={spineIndex:0,spineCount:2,ratio:.1,updatedAt:6};
    expect(latestPosition(pdf,epub)).toEqual(epub);
    expect(latestPosition(epub,pdf)).toEqual(epub);
    const raw='\uFEFF---\ntype: book\nebook: "  [[ foo.PDF | 书 ]]  "\n---\n原文';
    const base=readingDocument(raw)!.render({progress:pdf,minutes:2});
    expect(readingDocument(base)?.record.progress).toEqual(pdf);
    const local=readingDocument(raw)!.render({progress:{...pdf,page:1,updatedAt:8},minutes:3});
    const remote=base.replace("原文","修订").replace("reading_minutes: 2","reading_minutes: 4");
    expect(mergeReading(base,local,remote)).toBe(local.replace("原文","修订").replace("reading_minutes: 3","reading_minutes: 4"));
    expect(mergeReading(base,local.replace("原文","另一改动"),remote)).toBeUndefined();
  });
  it("reindexes short ebook links when the metadata cache resolves",()=>{
    let resolved=false;
    const {files,start,app}=fixture(()=>resolved?{path:ebook}:null);
    const events=new Map<string,()=>void>();
    Object.assign(app.metadataCache,{on:(name:string,listener:()=>void)=>events.set(name,listener)});
    files.set(card,note.replace(ebook,"book.epub").replace("type:","reading_minutes: 12\r\ntype:"));
    const store=start().markdown!;
    expect(store.minutes(ebook)).toBe(0);
    store.watchResolution();
    resolved=true;
    events.get("resolved")!();
    expect(store.minutes(ebook)).toBe(12);
    expect(store.minutes("book.epub")).toBe(0);
  });
  it.each(["fresh","edited","existing"])("keeps the sole private ledger intact on repeated legacy publication (%s)",async kind=>{
    const {files,start}=fixture();
    const store=start().markdown!;
    const text=note.replace(ebook,"assets/book.epub").replace("type:","reading_minutes: 9\r\ntype:");
    if (kind==="existing") await store.save("assets/book.epub",undefined,undefined,12);
    if (kind==="edited") files.set(ledgerPath,emptyLedger+"批注");
    const clean=await store.publish("public.md",text);
    expect(await store.publish("public.md",text)).toBe(clean);
    expect(store.minutes("assets/book.epub")).toBe(kind==="existing"?12:9);
    expect(files.get(ledgerPath)?.endsWith("批注")).toBe(kind==="edited");
    expect(hasPersonalReading(clean)).toBe(false);
    expect(files.get(card)).toBe(note);
  });
  it("restores before Obsidian has populated its metadata cache and ignores retired legacy saves",async()=>{
    const {files,start}=fixture();
    await start().save(ebook,3,.45,6,card);
    const legacy={readingProgress:{[ebook]:{spineIndex:0,ratio:0,updatedAt:1}}};
    const cold=start(legacy,false);
    const before=files.get(card);
    await cold.markdown!.migrate(ebook,card);
    await cold.mergeRemote(legacy);
    expect(cold.get(ebook)).toMatchObject({spineIndex:3,ratio:.45});
    expect(cold.snapshot().readingProgress).toBeUndefined();
    expect(files.get(card)).toBe(before);
    await start().savePdf("assets/test.pdf",4,.3,80);
    const standalone=start({},false);
    await standalone.markdown!.migrate("assets/test.pdf","");
    expect(standalone.get("assets/test.pdf")).toMatchObject({page:4,ratio:.3});
  });
  it("migrates on use, preserves CRLF/quotes/body and reopens from one ledger",async()=>{
    const {files,start}=fixture();
    const legacy={spineIndex:4,ratio:.25,spineCount:8,updatedAt:20};
    const state=start({readingProgress:{[ebook]:legacy}});
    expect(files.get(card)).toBe(note);
    await state.markdown!.migrate(ebook,card);
    expect(state.snapshot().readingProgress).toBeUndefined();
    expect(start().get(ebook)).toEqual(legacy);
    await Promise.all([state.save(ebook,2,.7,8,card),state.markdown!.save(ebook,card,undefined,2)]);
    expect(files.get(card)).toBe(note);
    expect(start().get(ebook)).toMatchObject({spineIndex:2,ratio:.7});
    expect(start().markdown!.minutes(ebook)).toBe(2);
    expect([...files.keys()]).toEqual([card,ledgerPath]);
  });
  it("keeps legacy data when binding changes or a card disappears during migration",async()=>{
    const {files,start}=fixture();
    const state=start({readingProgress:{[ebook]:{spineIndex:2,ratio:0,updatedAt:20}}});
    files.set(card,note.replace(ebook,"other.epub"));
    await expect(state.markdown!.migrate(ebook,card)).rejects.toThrow(/绑定/);
    files.delete(card);
    await expect(state.markdown!.migrate(ebook,card)).rejects.toThrow(/删除/);
    expect(state.snapshot().readingProgress?.[ebook].spineIndex).toBe(2);
    expect(files.size).toBe(0);
  });
  it("keeps public PDF positions private and strips reading data when publishing a book",async()=>{
    const {files,start}=fixture(target=>target==="assets/book.epub"?{path:ebook}:null);
    const state=start();
    await state.savePdf("assets/a.pdf",3,.3,9,"书库/公共.md");
    expect(start().get("assets/a.pdf")).toMatchObject({page:3,ratio:.3});
    await state.save(ebook,1,.2,5,card);
    const moved=files.get(card)!.replace(ebook,"assets/book.epub");
    expect(hasPersonalReading(moved)).toBe(false);
    await state.markdown!.relocate(ebook,"assets/book.epub","书库/共享.md",false);
    const published=moved;
    expect(published).toBe(note.replace(ebook,"assets/book.epub"));
    expect(hasPersonalReading(published)).toBe(false);
    expect(start().get("assets/book.epub")?.spineIndex).toBe(1);
    expect([...files.keys()].every(path=>path.startsWith("私人笔记/"))).toBe(true);
  });
  it("keeps shared, edited or newer records when retracting a public card",async()=>{
    const {files,start}=fixture();
    const publicPath="assets/book.epub";
    const store=start().markdown!;
    const progress={spineIndex:1,ratio:.5,spineCount:5,updatedAt:45};
    await store.save(publicPath,undefined,progress,0,8);
    await store.save(ebook,card,progress,0,8);
    files.set(ledgerPath,files.get(ledgerPath)+"手写批注");
    await store.relocate(publicPath,ebook,card,true);
    expect(store.minutes(publicPath)).toBe(8);
    await store.save(publicPath,undefined,undefined,1);
    await store.relocate(publicPath,ebook,card,false);
    expect(files.get(ledgerPath)).toContain("手写批注");
    expect(store.minutes(ebook)).toBe(9);
    expect(store.position(publicPath)).toBeUndefined();
    expect(start().get(ebook)).toEqual(progress);
  });
  it("upgrades the old table on write, preserving links, order and all surrounding bytes",async()=>{
    const {files,start}=fixture(),store=start().markdown!;
    const prefix="\uFEFF---\r\ntype: reading-ledger\r\ncustom: '01'\r\n---\r\n手写  \r\n",suffix="\r\n尾注  \r\n";
    const legacy=prefix+['<!-- team-core:reading-ledger-start -->','| 书籍 | 进度 |','| --- | --- |','| 旧书 | 25% |',
      '<!-- team-core:reading-ledger-data:v1','{"旧书.pdf":{"page":1,"pageCount":4,"ratio":0,"minutes":6,"updatedAt":9}}','-->','<!-- team-core:reading-ledger-end -->'].join('\r\n')+suffix;
    files.set(ledgerPath,legacy);
    await store.refresh();expect(store.minutes('旧书.pdf')).toBe(6);expect(files.get(ledgerPath)).toBe(legacy);
    await store.save(ebook,card,{spineIndex:4,spineCount:18,ratio:.5,updatedAt:20},135);
    await store.save("assets\\a-->b.pdf",undefined,{page:128,pageCount:304,ratio:.45,updatedAt:30},18);
    const text=files.get(ledgerPath)!;
    expect(text.startsWith(prefix)).toBe(true);expect(text.endsWith(suffix)).toBe(true);
    expect(text.slice(prefix.length,-suffix.length)).toMatch(/^```team-core-reading\r\n\{[^\r\n]+\}\r\n```$/);
    expect(text).not.toMatch(/<!--|\| 书籍/);
    const rows=ledgerDocument(text)!.rows;
    expect([...rows.keys()]).toEqual(['assets/a-->b.pdf',ebook,'旧书.pdf']);
    expect(rows.get(ebook)).toMatchObject({card,title:'01',minutes:135,progress:{spineIndex:4,spineCount:18}});
    expect(rows.get('旧书.pdf')).toEqual(ledgerDocument(legacy)!.rows.get('旧书.pdf'));
    expect(readingOnlyChange(legacy,text)).toBe(true);
    expect(readingOnlyChange(legacy,text+'手记')).toBe(false);
    const other=legacy.replace('"minutes":6','"minutes":12').replace('尾注','新尾注');
    const merged=mergeReading(legacy,text,other)!;
    expect(merged.endsWith(suffix.replace('尾注','新尾注'))).toBe(true);
    expect(ledgerDocument(merged)!.rows.get('旧书.pdf')?.minutes).toBe(12);
    expect(ledgerDocument(merged)!.rows.size).toBe(3);
    expect(ledgerDocument(text+legacy)).toBeUndefined();
    expect(ledgerDocument(text)?.rows.get("assets/a-->b.pdf")?.progress?.ratio).toBe(.45);
    expect(files.get(card)).toBe(note);
  });
  it('fails closed on ambiguous fences but permits other code and literal marker text in book titles',()=>{
    const body=emptyLedger+'```js\n1\n```\n';
    const title='```team-core-reading\n<!-- team-core:reading-ledger-end --> <img src=x>';
    const text=ledgerDocument(body)!.render(new Map([[ebook,{minutes:4,title}]]));
    expect(ledgerDocument(text)?.rows.get(ebook)?.title).toBe(title);
    expect(ledgerDocument(text+'```team-core-reading\n{')).toBeUndefined();
    expect(ledgerDocument(text.replace('\n```\n','\n'))).toBeUndefined();
    expect(hasPersonalReading('```team-core-reading\n{')).toBe(true);
  });
  it.each(["wrong type","duplicate block","invalid row","truncated","silent write"])("never retires sources on %s",async kind=>{
    const {files,start,app}=fixture(),old=readingDocument(note)!.render({minutes:13});files.set(card,old);
    const state=start({readingProgress:{[ebook]:{spineIndex:1,ratio:.5,updatedAt:10}}});
    const bad=kind==="wrong type"?emptyLedger.replace("reading-ledger","book"):kind==="duplicate block"?emptyLedger+emptyLedger:kind==="invalid row"?emptyLedger.replace("{}",'{"a.pdf":{"minutes":-2}}'):kind==="truncated"?emptyLedger.slice(0,-10):emptyLedger;
    files.set(ledgerPath,bad);
    if(kind==="silent write")Object.assign(app.vault,{process:async()=>{}});
    await expect(state.markdown!.migrateAll()).rejects.toThrow(/阅读记录/);
    expect(files.get(card)).toBe(old);expect(files.get(ledgerPath)).toBe(bad);
    expect(state.snapshot().readingProgress?.[ebook].spineIndex).toBe(1);
  });
});

describe("board settings",()=>{
  it("only reads the final settings block, preserves BOM and fails closed on a broken footer",()=>{
    const body='\uFEFF---\nteam-core-board: list\n---\n## A\n- [ ] 示例 %% kanban:settings\n%% kanban:settings\n```\n{"list-collapse":[true]}\n```\n%%\n## B\n- [ ] 保留\n';
    expect(isKanbanBoardFrontmatter(body)).toBe(true);
    expect(parseKanbanMarkdown(body).lanes.map(l=>l.title)).toEqual(["A","B"]);
    expect(parseKanbanMarkdown(body).lanes[0].collapsed).toBe(false);
    const final=setBoardOpenMode(body,"markdown");
    expect(final.startsWith(body)).toBe(true);
    expect(serializeKanbanMarkdown(parseKanbanMarkdown(final))).toMatch(/^\uFEFF---\nteam-core-board: list/);
    const broken=final.replace('{"team-core-open-mode"','{oops');
    expect(()=>setBoardLayout(broken,parseKanbanMarkdown(broken))).toThrow();
    expect(()=>serializeKanbanMarkdown(parseKanbanMarkdown(broken))).toThrow();
    expect(boardOpenMode(broken)).toBeUndefined();
  });
  it("merges different lane widths but not ambiguous scalar replacements",()=>{
    const doc=(widths:unknown)=>`---\nkanban-plugin: board\n---\n## A\n## B\n%% kanban:settings\n\`\`\`\n${JSON.stringify({"lane-widths":widths})}\n\`\`\`\n%%\n`;
    expect(mergeBoard(doc({A:100,B:100}),doc({A:200,B:100}),doc({A:100,B:300}))).toBe(doc({A:200,B:300}));
    for(const value of [false,0,""])expect(mergeBoard(doc(value),doc({A:200}),doc({B:300}))).toBeUndefined();
  });
  it("merges independent collapse bits but never transfers positions across a column reorder",()=>{
    const base='---\nkanban-plugin: board\n---\n## A\n## B\n%% kanban:settings\n```\n{"list-collapse":[false,false]}\n```\n%%\n';
    const left=base.replace("[false","[true"),right=base.replace("false]","true]");
    expect(mergeBoard(base,left,right)).toBe(left.replace("false]","true]"));
    expect(mergeBoard(base,left,right.replace("## A\n## B","## B\n## A"))).toBeUndefined();
  });
  it("keeps bare markers in prose and marker strings inside the real footer",()=>{
    const body="---\nkanban-plugin: board\n---\n%% kanban:settings\n## A\n- [ ] keep\n";
    expect(parseKanbanMarkdown(body).lanes[0].cards[0].rawText).toBe("keep");
    const raw=body+'%% kanban:settings\n```\n{"example":"%% kanban:settings"}\n```\n%%\n';
    const updated=setBoardOpenMode(raw,"markdown");
    expect(updated.startsWith(body)).toBe(true);
    expect(parseKanbanMarkdown(updated).settingsJson).toEqual({example:"%% kanban:settings","team-core-open-mode":"markdown"});
  });
  it("preserves nonstandard Markdown and refuses to replace a malformed settings block",()=>{
    const raw="---\nkanban-plugin: board\n---\n## A\n\n\n\n- [ ] 正文\n";
    const board=setBoardOpenMode(raw,"markdown");
    expect(board.startsWith(raw)).toBe(true);
    expect(boardOpenMode(board)).toBe("markdown");
    const parsed=parseKanbanMarkdown(board);
    parsed.lanes[0].width=320;
    const resized=setBoardLayout(board,parsed);
    expect(resized.startsWith(raw)).toBe(true);
    expect(layoutOnlyChange(raw,resized)).toBe(true);
    expect(parseKanbanMarkdown(resized).lanes[0].width).toBe(320);
    expect(()=>setBoardOpenMode(board.replace("{","?"),"kanban")).toThrow();
    expect(mergeBoard(board,board.replace("## A","## B"),setBoardOpenMode(board,"kanban"))).toBeUndefined();
  });
});
