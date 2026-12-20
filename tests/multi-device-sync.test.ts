import { describe,expect,it,vi,onTestFinished } from "vitest";
import { localFetch } from "./sync-lab/resources";
import { board, pair, plugin, privateRoot as p } from "./device-pair";
import { encode,runGit } from "./sync-fixtures";
import { emptyLedger,ledgerDocument,ledgerName,ledgerPath,readingDocument } from "../src/reading-markdown";

const card='---\ntype: book\nebook: "[[a.epub]]"\n---\n正文';
const layout=board.replace('"A":200','"A":300').replace('[false,false]','[true,false]');
const change=(s:string,kind:string)=>kind==="color"?s.replace(']}\n```','],"team-core-lane-colors":["#112233",null]}\n```'):s.replace('keep','reviewed');
async function personal(path:string,text:string){
  const {a,b}=await pair(false);
  await a.edit(p+path,text);
  await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();
  return {a,b};
}

describe("PC + phone via loopback Smart HTTP and shared private DAV",{timeout:30000},()=>{
  it.each([true,false])("does not resurrect a deleted ledger after a page turn (delete first: %s)",async first=>{
    const {a,b}=await personal(ledgerName,emptyLedger);
    const turn=ledgerDocument(emptyLedger)!.render(new Map([["a.epub",{minutes:1,progress:{spineIndex:1,updatedAt:20,ratio:.4}}]]));
    await a.edit(ledgerPath,null);await b.edit(ledgerPath,turn);
    for(const d of first?[a,b,a]:[b,a,b])await d.sync.syncPrivateNotes();
    for(const d of [a,b])await d.check(ledgerPath,null);
  });
  it.each(["outside","oversize","invalid"])('holds both versions and the ancestor of a ledger: %s',async kind=>{
    const base=kind==='oversize'?emptyLedger+'字'.repeat(2800000):kind==='invalid'?'invalid':emptyLedger;
    const {a,b,root}=await pair(false);
    const fetch=localFetch(root);
    const network=vi.spyOn(globalThis,'fetch').mockImplementation(fetch);
    onTestFinished(()=>{network.mockRestore();});
    await a.edit(ledgerPath,base);await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();
    const ancestor=b.config.privateSyncState.entries[ledgerName];
    for(const [d,label] of [[a,'a'],[b,'b']] as const){
      await d.edit(ledgerPath,base+label);
      if(kind==='invalid')await d.vault.write(ledgerPath,Uint8Array.of(255,label.charCodeAt(0)).buffer);
    }
    await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();await b.restart();await b.sync.syncPrivateNotes();
    for(const [d,label] of [[a,'a'],[b,'b']] as const){
      if(kind==='invalid')expect(new Uint8Array(await d.vault.read(ledgerPath))).toEqual(Uint8Array.of(255,label.charCodeAt(0)));
      else expect(Buffer.from(await d.vault.read(ledgerPath)).equals(Buffer.from(base+label))).toBe(true);
    }
    expect(b.config.privateSyncState.pendingPaths).toContain(ledgerName);expect(b.config.privateSyncState.entries[ledgerName]).toEqual(ancestor);
  });
  it("cancels a background plugin confirmation after pulling new and modified notes, then publishes only that plugin",async()=>{
    const {a,b,bare}=await pair();
    const files=["base.md","new.md","nested/a.md","nested/b.md","nested/c.md"];
    for(const path of files)await a.edit(path,"pc "+path);
    await a.publish();
    await b.edit(plugin,'{"mobile":true}');b.accept=false;
    await b.sync.syncPublicNotes();
    expect(b.confirmations,b.notices.join()).toBe(1);
    expect(b.checkpoints).toBeGreaterThan(0);
    expect(await runGit(["show",`main:${plugin}`],bare)).toBe("{}");
    for(const path of files)await b.check(path,"pc "+path);
    expect((await b.sync.getLocalChangeSnapshot()).publicChanges.map(c=>[c.path,c.status])).toEqual([[plugin,"modified"]]);
    await b.restart();b.accept=true;await b.publish();await a.publish();
    expect(b.deletions).toBe(0);expect(b.confirmations).toBe(2);
    expect(await b.repo.headOid()).toBe(await a.repo.headOid());
    for(const d of [a,b]){
      await d.check(plugin,'{"mobile":true}');
      for(const path of files)await d.check(path,"pc "+path);
      expect((await d.sync.getLocalChangeSnapshot()).publicChanges).toEqual([]);
    }
  });

  it.each(["inspect","sync"])("repairs a previous-release index with both stale and absent entries during %s",async mode=>{
    const {a,b}=await pair();const old=await b.vault.read(".git/index");
    await a.edit("base.md","newer");await a.edit("added.md","added");await a.publish();await b.publish();
    const head=await b.repo.headOid();await b.vault.write(".git/index",old);
    if(mode==="sync")await b.publish();
    else expect((await b.sync.getLocalChangeSnapshot()).publicChanges).toEqual([]);
    expect(await b.repo.listPublicStagedChanges()).toEqual([]);
    expect(await b.repo.headOid()).toBe(head);
    await b.vault.write(".git/index",old);await b.vault.write("added.md",encode("unsent"));
    await expect(b.repo.commitStaged("stale deletion")).rejects.toThrow(/保护新修改/);
    await b.check("added.md","unsent");expect(await b.repo.headOid()).toBe(head);
  });

  it.each(["reading_position","reading_minutes"])("does not resurrect a removed private card for %s",async field=>{
    const {a,b}=await personal("book.md",card);
    await a.edit(p+"book.md",null);
    await b.edit(p+"book.md",readingDocument(card)!.render({minutes:field==="reading_minutes"?5:0,progress:field==="reading_position"?{spineIndex:3,ratio:.4,updatedAt:8}:undefined}));
    await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();await a.sync.syncPrivateNotes();
    for(const d of [a,b])await d.check(p+"book.md",null);
  });

  it.each([card,board])("keeps both conflicting bodies, their base and unrelated transfers after restart: %#",async text=>{
    const {a,b}=await personal("shared.md",text);
    const base=structuredClone(b.config.privateSyncState.entries["shared.md"]);
    for(const [d,tag] of [[a,"pc"],[b,"phone"]] as const){
      await d.edit(p+"shared.md",text.replace(/正文|keep/,tag));await d.edit(p+tag+".md",tag);
    }
    await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();await b.restart();await b.sync.syncPrivateNotes();await a.sync.syncPrivateNotes();
    await a.check(p+"shared.md",text.replace(/正文|keep/,"pc"));await b.check(p+"shared.md",text.replace(/正文|keep/,"phone"));
    expect(b.config.privateSyncState.entries["shared.md"]).toEqual(base);
    expect(b.config.privateSyncState.pendingPaths).toEqual(["shared.md"]);
    await a.check(p+"phone.md","phone");await b.check(p+"pc.md","pc");
  });

  it.each(["edit","delete"])("protects long offline annotation additions against a concurrent %s",async action=>{
    const key="读书批注/me.md",file=p+key,header='---\ntype: book-annotation\nbook: "[[Book]]"\nauthor: me\n---\n';
    const {a,b}=await personal(key,header+"base");const base=b.config.privateSyncState.entries[key];
    const long=header.padEnd(2094,"B"),short=action==="edit"?header.padEnd(113,"A"):null;
    await b.edit(file,long);await a.edit(file,short);await a.edit(p+"pc.md","pc");await b.edit(p+"phone.md","phone");
    await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();await b.restart();await b.sync.syncPrivateNotes();await a.sync.syncPrivateNotes();
    await b.check(file,long);await a.check(file,short);await a.check(p+"phone.md","phone");await b.check(p+"pc.md","pc");
    expect(b.config.privateSyncState.pendingPaths).toEqual([key]);expect(b.config.privateSyncState.entries[key]).toEqual(base);
    expect(b.notices.some(n=>n.includes(key))).toBe(true);
  });

  it.each([card,card.replace('type: book\nebook:', 'type: reading-record\nreading_source:').replace('[[a.epub]]','a.epub')])("keeps a newer backward page turn and the longer offline duration: %#",async text=>{
    const {a,b}=await personal("read.md",text);const file=p+"read.md";
    const doc=readingDocument(text)!;
    const progress={spineIndex:1,spineCount:10,ratio:.2,updatedAt:30};
    await a.edit(file,doc.render({progress,minutes:3}));
    await b.edit(file,doc.render({progress:{...progress,spineIndex:8,updatedAt:10},minutes:9}));
    await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();await a.sync.syncPrivateNotes();
    for(const d of [a,b])await d.check(file,doc.render({progress,minutes:9}));
  });

  it.each(["color","body"])("merges width and collapse with %s for both public and private BOM boards",async kind=>{
    const {a,b}=await pair();await a.edit(p+"board.md",board);await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();
    for(const file of ["board.md",p+"board.md"]){await a.edit(file,layout);await b.edit(file,change(board,kind));}
    for(const d of [a,b,a]){await d.publish();await d.sync.syncPrivateNotes();}
    for(const d of [a,b])for(const file of ["board.md",p+"board.md"])await d.check(file,change(layout,kind));
  });

  it.each(["layout","body"])("resolves a private board deletion vs %s",async kind=>{
    const {a,b}=await personal("board.md",board);const path=p+"board.md";
    const base=b.config.privateSyncState.entries["board.md"];
    await a.edit(path,null);await b.edit(path,kind==="layout"?layout:change(board,kind));
    await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();await a.sync.syncPrivateNotes();
    await a.check(path,null);await b.check(path,kind==="layout"?null:change(board,kind));
    expect(b.config.privateSyncState.pendingPaths).toEqual(kind==="layout"?[]:["board.md"]);
    if(kind==="body")expect(b.config.privateSyncState.entries["board.md"]).toEqual(base);
  });

  it("persists private paths across an interrupted joint sync without republishing the public commit",async()=>{
    const {a,b,fault}=await pair();await a.sync.syncPrivateNotes();
    await a.edit("base.md","published");for(const path of ["one.md","two.md"])await a.edit(p+path,path);
    fault.offline=true;await a.sync.runManual();
    expect(a.sync.snapshot().areas).toMatchObject({public:{state:"synced"},private:{state:"error"}});
    const head=await a.repo.headOid();await a.restart();
    expect((await a.sync.getLocalChangeSnapshot()).publicChanges).toEqual([]);
    expect(a.config.privateSyncState.pendingPaths).toEqual(["one.md","two.md"]);
    fault.offline=false;await a.sync.runManual();await b.sync.runManual();
    expect(await b.repo.headOid()).toBe(head);await b.check("base.md","published");
    for(const path of ["one.md","two.md"])await b.check(p+path,path);
    expect(a.config.privateSyncState.pendingPaths).toEqual([]);
  });

  it.each(["missing branch","unreachable"])("leaves both roots intact on failed public reset: %s",async reason=>{
    const {b,bare}=await pair();const head=await b.repo.headOid();
    await b.edit("base.md","local");await b.edit(p+"x.md","private");
    if(reason==="missing branch")await runGit(["branch","-m","main","other"],bare);
    else b.config.gitUrl=b.config.gitUrl.replace("repo.git","missing.git");
    await expect(b.sync.resetPublicNotes()).rejects.toThrow();
    await b.check("base.md","local");await b.check(p+"x.md","private");expect(await b.repo.headOid()).toBe(head);
  });
});
