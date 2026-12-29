import { expect, it, vi } from "vitest";
import { openLocalState } from "../src/local-state";
import { mergeSettings, updatePrivateSettings } from "../src/config";
import { ReadingState, mergeProgress } from "../src/reading-state";
import { isManagedPath } from "../src/vault";

const root = ".custom/plugins/team-core/";
const old = {
  gitUsername:"Alice", readingPreferences:{fontSize:22},
  diagnosticLogs:[{message:"before"}], privateSyncState:{version:1,entries:{},pendingPaths:["A.md"]},
  readingProgress:{"甲.epub":{spineIndex:2,ratio:.25,updatedAt:100}}, inboxReceipts:{token:"seen"}
};

function fixture() {
  const files = new Map<string,string>([[root+"inbox-board.json",'{"cards":[1,2]}'],[root+"ai-bridge-seq.json",'{"sequence":42}']]);
  const adapter = {
    exists:async (path:string)=>files.has(path), read:async (path:string)=>files.get(path)!,
    remove:async (path:string)=>{files.delete(path);},
    rename:async (path:string,target:string)=>{files.set(target,files.get(path)!);files.delete(path);},
    write:vi.fn(async (path:string,text:string)=>{files.set(path,text);})
  };
  const get = (name:string)=>JSON.parse(files.get(root+name)!);
  const save = vi.fn(async (config:Record<string,unknown>)=>{files.set(root+"data.json",JSON.stringify(config));});
  return {files,adapter,get,save,open:(data:unknown)=>openLocalState(adapter,".custom",data,save)};
}

it('keeps distinct unsynced cards from restored plugin data, local state and the legacy file',async()=>{
  const {files,open,get}=fixture();
  files.set(root+'local-state.json',JSON.stringify({inboxBoard:{cards:[3]}}));
  await open({inboxBoard:{cards:[4]}});
  expect(get('local-state.json')).toMatchObject({inboxBoard:{cards:[3]},archivedInboxBoard_legacyFile:{cards:[1,2]},archivedInboxBoard_pluginData:{cards:[4]}});
  expect(get('data.json')).not.toHaveProperty('inboxBoard');
  expect(files.has(root+'inbox-board.json')).toBe(false);
});

it("migrates all three legacy sources once and keeps concurrent device writes independent of config",async()=>{
  const {files,adapter,get,save,open}=fixture();
  const stores=await open(old);
  expect(get("data.json")).toEqual({gitUsername:"Alice",readingPreferences:old.readingPreferences});
  expect(get("diagnostic-logs.json")).toEqual(old.diagnosticLogs);
  expect(get("private-sync-state.json")).toEqual(old.privateSyncState);
  expect(get("local-state.json")).toEqual({readingProgress:old.readingProgress,inboxBoard:{cards:[1,2]},aiBridgeSeq:42,inboxReceipts:old.inboxReceipts});
  expect(files.has(root+"inbox-board.json")).toBe(false);
  expect(files.has(root+"ai-bridge-seq.json")).toBe(false);
  for(const file of files.keys()) expect(isManagedPath(file,".custom",["team-core"])).toBe(false);
  const reading=new ReadingState(stores.local,stores.state,stores.settings);
  await Promise.all([reading.savePdf("私人笔记/乙.pdf",3,.1,10),stores.state.update({aiBridgeSeq:43}),stores.diagnostics.update({entries:[]})]);
  expect(save).toHaveBeenCalledTimes(1);
  await reading.configure({fontSize:20});
  expect(get("data.json").readingPreferences.fontSize).toBe(20);
  adapter.write.mockClear();
  const again=await open(get("data.json"));
  expect(adapter.write).not.toHaveBeenCalled();
  expect(again.local).toMatchObject({aiBridgeSeq:43,readingProgress:{...old.readingProgress,"私人笔记/乙.pdf":{page:3}}});
  expect(again.local).not.toHaveProperty("readingPreferences");
});

it.each(["{", "null", JSON.stringify({version:1,entries:{"lost.md":{sha256:"bad"},"valid.md":{deletedAt:2}}})])(
  "keeps a damaged private journal intact and public settings usable: %s", async raw => {
    const {files, open, get} = fixture();
    files.set(root+"private-sync-state.json", raw);
    const stores = await open({gitUsername:"Alice", privateSyncEnabled:true, privateSyncTargetId:"new"});
    const settings = mergeSettings({...stores.config, privateSyncState:stores.privateSyncState});
    expect(settings).toMatchObject({gitUsername:"Alice", privateSyncEnabled:false, privateSyncState:{unavailable:true}});
    expect(() => updatePrivateSettings(settings, {privateSyncEnabled:true})).toThrow(/暂停私人同步/);
    await stores.settings.update({gitUsername:"Bob"});
    expect(get("data.json")).toMatchObject({gitUsername:"Bob",privateSyncEnabled:true});
    expect(files.get(root+"private-sync-state.json")).toBe(raw);
  });

it.each(['zero','short','flip'])('preserves unrelated local fields when retiring progress suffers a %s write',async fault=>{
  const {open,get,adapter,files}=fixture(),stores=await open(old);
  const state=new ReadingState(stores.local,stores.state),before=get('local-state.json');
  adapter.write.mockImplementationOnce(async(path,text)=>{files.set(path,fault==='zero'?'':fault==='short'?text.slice(0,-1):text.replace('seen','seem'));});
  await expect(state.retireLegacy('甲.epub',100)).rejects.toThrow(/校验/);
  expect((await open(get('data.json'))).local).toEqual(before);
});

it("keeps temporary PDF history and positions out of config and remote personalState",async()=>{
  const {open,get}=fixture();
  const stores=await open(old);
  const state=new ReadingState(stores.local,stores.state,stores.settings);
  const synced=state.snapshot(), listener=vi.fn();
  state.subscribe(listener);
  const paths=Array.from({length:10},(_,i)=>`C:\\下载\\${i}.pdf`);
  for (const path of paths) await state.saveExternal(path,3,.6,12);
  await state.saveExternal(paths[4],5,.2,12);
  expect(state.recentExternalPdfs).toEqual([4,9,8,7,6,5,3,2].map(i=>paths[i]));
  const epub="C:\\下载\\临时.EPUB";
  await state.saveExternal(epub,2,.42,6);
  expect(state.recentExternalPdfs).toEqual([epub,...[4,9,8,7,6,5,3].map(i=>paths[i])]);
  expect(listener).not.toHaveBeenCalled();
  expect(state.snapshot()).toEqual(synced);
  expect(mergeProgress(get("local-state.json"))).toEqual(synced);
  expect(JSON.stringify(get("data.json"))).not.toContain("下载");
  const stores2=await open(get("data.json"));
  const reload=new ReadingState(stores2.local,stores2.state);
  expect(reload.recentExternalPdfs).toEqual(state.recentExternalPdfs);
  expect(reload.externalProgress(epub)).toMatchObject({spineIndex:2,ratio:.42,spineCount:6});
  expect(JSON.stringify(reload.snapshot())).not.toContain("临时.EPUB");
  expect(reload.externalProgress(paths[4])).toMatchObject({page:5,ratio:.2});
  await reload.removeExternal(paths[4]);
  expect(reload.recentExternalPdfs).not.toContain(paths[4]);
  expect(get("local-state.json").externalReadingProgress[paths[4]]).toBeUndefined();
  expect(reload.snapshot()).toEqual(synced);
});

it("retains sources on an interrupted migration and retries without reverting the newer counter",async()=>{
  const {open,files,save,get}=fixture();
  save.mockRejectedValueOnce(new Error("disk full"));
  await expect(open(old)).rejects.toThrow("disk full");
  expect(files.has(root+"inbox-board.json")).toBe(true);
  files.set(root+"ai-bridge-seq.json",'{"sequence":50}');
  await open(old);
  expect(get("local-state.json")).toMatchObject({aiBridgeSeq:50,readingProgress:old.readingProgress});
  expect(get("data.json")).not.toHaveProperty("privateSyncState");
});

it("a strictly newer tombstone wins; equal timestamps keep the position and merge deterministically",()=>{
  const a={readingProgress:old.readingProgress};
  const b={readingProgressDeleted:{"甲.epub":100}};
  expect(mergeProgress(a,b)).toEqual(a);
  b.readingProgressDeleted["甲.epub"]++;
  expect(mergeProgress(b,a)).toEqual(b);
  const c={readingProgress:{"甲.epub":{spineIndex:4,ratio:.3,updatedAt:100}}};
  expect(mergeProgress(a,c)).toEqual(mergeProgress(c,a));
});
