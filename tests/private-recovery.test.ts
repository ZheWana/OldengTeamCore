import {describe,expect,it,vi} from "vitest";
import {pair,privateRoot as p} from "./device-pair";
import {ChunkingPrivateRemote,encode,logger,settings} from "./sync-fixtures";
import {PrivateNotesSynchronizer} from "../src/private-sync";
import {isManagedPath,VAULT_TRANSFER_CHUNK_SIZE} from "../src/vault";

const backups=".obsidian/plugins/team-core/private-reset-backups";
const transaction=".obsidian/plugins/team-core/private-sync-transaction.json";
async function shared(){
  const {a,b}=await pair(false);
  await a.edit(p+"book.md","remote");await a.edit(p+"same.md","unchanged");
  await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();
  return {a,b};
}

describe("private transaction recovery",{timeout:30000},()=>{
  it.each(["before","target","journal"])("retries an Android silent short %s write without applying partial bytes",async kind=>{
    const {a,b}=await shared();
    await a.edit(p+"book.md","replacement");await a.sync.syncPrivateNotes();
    const write=b.vault.write.bind(b.vault);
    let attempts=0;
    vi.spyOn(b.vault,"write").mockImplementation(async(path,data)=>{
      if(path.includes(`.staging/${kind}`)&&++attempts<=2)data=data.slice(0,attempts-1);
      await write(path,data);
    });
    await b.sync.syncPrivateNotes();
    expect(attempts).toBe(3);await b.check(p+"book.md","replacement");
    expect(await b.vault.exists(transaction)).toBe(false);
  });

  it.each(["before","target","journal"])("rejects same-size corruption in %s before replacing any original",async kind=>{
    const {a,b}=await shared();
    const baseline=structuredClone(b.config.privateSyncState.entries);
    await a.edit(p+"book.md","replacement");await a.sync.syncPrivateNotes();
    const write=b.vault.write.bind(b.vault);
    vi.spyOn(b.vault,"write").mockImplementation((path,data)=>write(path,path.includes(`.staging/${kind}`)?new ArrayBuffer(data.byteLength):data));
    await expect(b.sync.syncPrivateNotes()).rejects.toThrow(/校验失败/);
    await b.check(p+"book.md","remote");
    expect(b.config.privateSyncState.entries).toEqual(baseline);
    expect(await b.vault.exists(transaction)).toBe(false);
  });

  it("restarts a large before-image and download from byte zero after a lost append",async()=>{
    const {a,b}=await pair(false);
    const sync=new PrivateNotesSynchronizer(settings(),logger,new ChunkingPrivateRemote());
    const path=p+"book.epub",bytes=new Uint8Array(VAULT_TRANSFER_CHUNK_SIZE+7).fill(13);
    await a.vault.write(path,bytes.buffer);await b.vault.write(path,bytes.buffer);
    const initial=(await sync.sync(a.vault,{version:1,entries:{}})).state;
    bytes[bytes.length-1]=55;await a.vault.write(path,bytes.buffer);
    await sync.sync(a.vault,initial,undefined,true);
    const append=b.vault.append.bind(b.vault),failed=new Set<string>();
    vi.spyOn(b.vault,"append").mockImplementation(async(path,chunk)=>{
      if(!failed.has(path)){failed.add(path);return;}
      await append(path,chunk);
    });
    await sync.sync(b.vault,initial);
    expect(failed.size).toBe(2);
    expect(Buffer.from(await b.vault.read(path)).equals(bytes)).toBe(true);
  });

  it("keeps the first 50 deletions committed, rolls back only the failing batch and resumes on reload",async()=>{
    const {a,b}=await pair(false);
    const names=Array.from({length:54},(_,i)=>`${String(i).padStart(2,"0")}.md`);
    for(const name of names)await a.vault.write(p+name,encode(name));
    await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();
    for(const name of names)await a.edit(p+name,null);
    await a.sync.syncPrivateNotes();
    const remove=b.vault.remove.bind(b.vault);
    const failure=vi.spyOn(b.vault,"remove").mockImplementation(async path=>{
      if(path===p+names[52])throw Error("disk full");
      await remove(path);
    });
    await expect(b.sync.syncPrivateNotes()).rejects.toThrow("disk full");
    failure.mockRestore();await b.restart();
    for(const [i,name] of names.entries()){
      expect(!!b.config.privateSyncState.entries[name].deletedAt).toBe(i<50);
      await b.check(p+name,i<50?null:name);
    }
    const reads=vi.spyOn(b.vault,"read");
    await b.sync.syncPrivateNotes();
    expect(reads.mock.calls.filter(([path])=>path===p+names[0])).toHaveLength(0);
    expect((await b.vault.list("私人笔记")).files).toEqual([]);
    expect(b.config.privateSyncState.entries).toEqual(a.config.privateSyncState.entries);
  });

  it("caps before-images by bytes and stops after three retries while retaining user originals",async()=>{
    const {a,b}=await pair(false);
    const sync=new PrivateNotesSynchronizer(settings(),logger,new ChunkingPrivateRemote());
    const names=["a.bin","b.bin","c.bin"],bytes=new Uint8Array(6*1024*1024).fill(3);
    for(const name of names)await a.vault.write(p+name,bytes.buffer);
    const first=(await sync.sync(a.vault,{version:1,entries:{}})).state;
    await sync.sync(b.vault,{version:1,entries:{}});
    for(const name of names)await a.vault.remove(p+name);
    await sync.sync(a.vault,first,undefined,true);
    const write=b.vault.write.bind(b.vault);
    let attempts=0;
    vi.spyOn(b.vault,"write").mockImplementation(async(path,data)=>{
      if(path.includes(".staging/before/")&&++attempts>2)data=new ArrayBuffer(0);
      await write(path,data);
    });
    await expect(sync.sync(b.vault,first)).rejects.toThrow(/暂存文件无效/);
    expect(attempts).toBe(6);
    for(const name of names.slice(0,2))await b.check(p+name,null);
    expect(Buffer.from(await b.vault.read(p+names[2])).equals(bytes)).toBe(true);
  });

  it.each([1,51])("recovers an interrupted swap before the durable baseline with %i replacements",async count=>{
    const {a,b,fault}=await pair(false);
    const names=Array.from({length:count},(_,i)=>`${String(i).padStart(2,"0")}.md`);
    const last=names[count-1];
    for(const name of names)await a.vault.write(p+name,encode("first"));
    await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();
    for(const name of names)await a.edit(p+name,"second");
    await a.sync.syncPrivateNotes();
    const rename=b.vault.rename.bind(b.vault);
    const crash=vi.spyOn(b.vault,"rename").mockImplementation(async(from,to)=>{
      if(to===p+last)throw Error("interrupted swap");
      await rename(from,to);
    });
    await expect(b.sync.syncPrivateNotes()).rejects.toThrow(/回滚未完成/);
    crash.mockRestore();await b.restart();
    expect(await b.vault.exists(transaction)).toBe(true);
    if(count>1)expect(b.config.privateSyncState.entries[names[49]]).toEqual(a.config.privateSyncState.entries[names[49]]);
    expect(b.config.privateSyncState.entries[last]).not.toEqual(a.config.privateSyncState.entries[last]);
    fault.offline=true;
    await expect(b.sync.syncPrivateNotes()).rejects.toThrow(/503/);
    await b.restart();fault.offline=false;
    expect(b.config.privateSyncState.entries).toEqual(a.config.privateSyncState.entries);
    await b.sync.syncPrivateNotes();
    for(const name of names)await b.check(p+name,"second");
    expect(await b.vault.exists(transaction)).toBe(false);
  });

  it("backs up changed and untracked files outside both sync roots and skips unchanged pending notes",async()=>{
    const {a,b}=await shared();
    await b.edit(p+"book.md","unsent");await b.edit(p+"same.md","unchanged");
    await b.vault.write(p+"drafts/new.md",encode("missed event"));
    await b.sync.resetPrivateNotes();
    const folders=(await b.vault.list(backups)).folders;
    expect(folders).toHaveLength(1);
    const folder=folders[0].replaceAll("\\","/");
    expect(b.notices.some(message=>message.includes(folder))).toBe(true);
    expect(isManagedPath(folder+"/book.md",".obsidian",["team-core"])).toBe(false);
    await b.check(folder+"/book.md","unsent");await b.check(folder+"/drafts/new.md","missed event");
    await b.check(folder+"/same.md",null);await b.check(p+"book.md","remote");await b.check(p+"drafts/new.md",null);
    await b.restart();await b.sync.syncPrivateNotes();await a.sync.syncPrivateNotes();
    expect(Object.keys(a.config.privateSyncState.entries)).toEqual(["book.md","same.md"]);
    await b.check(folder+"/book.md","unsent");
  });

  it("fails closed before any reset when a backup has the right length but wrong bytes",async()=>{
    const {b}=await shared();await b.edit(p+"book.md","unsent");await b.edit(p+"draft.md","draft");
    const write=b.vault.write.bind(b.vault);
    vi.spyOn(b.vault,"write").mockImplementation((path,data)=>write(path,path.startsWith(backups)?new ArrayBuffer(data.byteLength):data));
    await expect(b.sync.resetPrivateNotes()).rejects.toThrow(/备份校验失败/);
    await b.check(p+"book.md","unsent");await b.check(p+"draft.md","draft");
    expect(b.config.privateSyncState.pendingPaths).toEqual(["book.md","draft.md"]);
  });
});
