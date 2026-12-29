import {existsSync,readFileSync,readdirSync,statSync} from 'node:fs';
import {join,basename,extname} from 'node:path';
import {TFile,TFolder,parseYaml} from 'obsidian';
import {mergeSettings} from '../../src/config';
import {openLocalState} from '../../src/local-state';
import {ReadingState} from '../../src/reading-state';
import {ReadingStore} from '../../src/reading-store';
import {normalizeAppliedSharedPlugins} from '../../src/shared-plugins-v2';
import {SyncCoordinator} from '../../src/sync';
import type {SyncCallbacks} from '../../src/sync-callbacks';
import type {RemoteDeletionGroups} from '../../src/sync-policy';
import {coordinatorTestApp,encode,logger} from '../sync-fixtures';
import {FaultInjectingVault,FaultPlan} from './faults';
import {dir} from './oracle';

Object.defineProperty(globalThis,'window',{configurable:true,value:globalThis});

export async function boot(root:string,plan=new FaultPlan(),expectedStartupError?:RegExp,withoutStartupEvents=false){
  const vault=new FaultInjectingVault(root,plan),app=coordinatorTestApp(vault);
  const read=async(path:string)=>Buffer.from(await vault.read(path)).toString();
  app.vault.read=f=>read(f.path);
  const write=(path:string,text:string)=>vault.write(path,encode(text));
  const textAdapter=Object.assign(app.vault.adapter,{read,write});
  const data=dir+'data.json';
  const storage=await openLocalState(textAdapter,'.obsidian',JSON.parse(await read(data)),next=>write(data,JSON.stringify(next)));
  const config=mergeSettings({...storage.config,privateSyncState:storage.privateSyncState});
  const reading=new ReadingState(storage.local,storage.state,storage.settings);
  const handles=new Map<string,TFile>();
  function file(path:string){
    const target=join(root,path);
    if(!existsSync(target))return null;
    const stat=statSync(target);if(!stat.isFile())return null;
    const extension=extname(path).slice(1);
    const handle=Object.assign(handles.get(path)??new TFile(),{path,extension,name:basename(path),basename:basename(path,extname(path)),stat:{size:stat.size,mtime:stat.mtimeMs,ctime:stat.ctimeMs}});
    handles.set(path,handle);return handle;
  }
  function enumerate(base=''):TFile[]{
    return readdirSync(join(root,base),{withFileTypes:true}).filter(e=>!e.name.startsWith('.')).flatMap(e=>{
      const path=base?base+'/'+e.name:e.name;
      return e.isDirectory()?enumerate(path):[file(path)!];
    });
  }
  let resolved=true;
  const listeners=new Set<()=>void>();
  const leaves:string[]=[];
  Object.assign(app.workspace,{iterateAllLeaves:(fn:(leaf:unknown)=>void)=>leaves.forEach(path=>fn({getViewState:()=>({state:{file:path}}),view:{file:file(path)}}))});
  Object.assign(app,{fileManager:{trashFile:async(f:TFile)=>{await vault.remove(f.path);handles.delete(f.path);if(!withoutStartupEvents)sync.markFileDeleted(f);}},metadataCache:{
    on:(event:string,fn:()=>void)=>{if(event==='resolved')listeners.add(fn);},
    getFileCache:(f:TFile)=>{
      if(!resolved)return null;
      const body=/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(join(root,f.path),'utf8'));
      try{return body?{frontmatter:parseYaml(body[1])}:{};}catch{return {};}
    },getFirstLinkpathDest:(path:string)=>file(path)??enumerate().find(f=>f.basename===path)??null
  }});
  const folder=(path:string)=>existsSync(join(root,path))?Object.assign(new TFolder(),{path}):null;
  Object.assign(app.vault,{getFiles:()=>enumerate(),getMarkdownFiles:()=>enumerate().filter(f=>f.extension==='md'),
    getAbstractFileByPath:(path:string)=>file(path)??folder(path),getFileByPath:file,getFolderByPath:folder,
    createFolder:(path:string)=>vault.mkdir(path),cachedRead:(f:TFile)=>read(f.path),
    rename:async(f:TFile,path:string)=>{await vault.rename(f.path,path);handles.delete(f.path);handles.set(path,f);file(path);},
    createBinary:async(path:string,bytes:ArrayBuffer)=>{if(file(path))throw Error('EEXIST');await vault.write(path,bytes);sync.markFileChanged(file(path)!);return file(path);},
    process:async(f:TFile,transform:(text:string)=>string)=>{const text=transform(await read(f.path));await write(f.path,text);if(!withoutStartupEvents)sync.markFileChanged(file(f.path)!,reading.markdown!.isWriting(f.path));return text;},
    create:async(path:string,text:string)=>{if(file(path))throw Error('EEXIST');await write(path,text);if(!withoutStartupEvents)sync.markFileChanged(file(path)!,reading.markdown!.isWriting(path));return file(path);}});
  reading.markdown=new ReadingStore(app,reading,()=>vault.mkdir('私人笔记'));
  reading.markdown.watchResolution();reading.markdown.reindex(false);
  const prompts:RemoteDeletionGroups[]=[],changes:string[][]=[],notices:string[]=[],phases:string[]=[];
  const control={accept:true,restorePaths:[] as string[],beforeConfirm:async()=>{}};
  let applied=normalizeAppliedSharedPlugins(storage.local.sharedPluginsApplied);
  const callbacks:SyncCallbacks={reading,onSnapshot(){},onRestartRequired(){},onNotice:m=>notices.push(m),
    getSharedPluginsApplied:()=>applied,
    onSharedPluginsApplied:async next=>{await storage.state.update({sharedPluginsApplied:next});applied=next;},
    onPrivateSettings:fields=>storage.settings.update(fields),
    onPrivateSyncState:async state=>{
      await plan.fire({op:'checkpoint',path:'private',when:'before'});
      await storage.privateState.update({value:state});
      await plan.fire({op:'checkpoint',path:'private',when:'after'});
    },
    onPendingDeletionPaths:paths=>storage.settings.update({pendingDeletionPaths:paths}),
    onPendingDeletionFolders:folders=>storage.settings.update({pendingDeletionFolders:folders}),
    onPendingPublicMoves:moves=>storage.settings.update({pendingPublicMoves:moves}),
    onPublicSyncTransaction:async transaction=>{
      const path=transaction?.phase??'clear';phases.push(path);
      await plan.fire({op:'checkpoint',path,when:'before'});
      await storage.settings.update({publicSyncTransaction:transaction});
      await plan.fire({op:'checkpoint',path,when:'after'});
    },
    confirmRemoteDeletions:async groups=>{prompts.push(structuredClone(groups));await control.beforeConfirm();return {confirmed:control.accept,restorePaths:control.restorePaths};},
    confirmPublicConfigurationChanges:async items=>{changes.push(items.map(i=>i.path));await control.beforeConfirm();return control.accept;}
  };
  const sync=new SyncCoordinator(app,()=>config,callbacks,logger);
  async function edit(path:string,text:string|null,progress=false){
    if(text===null){const old=file(path);if(!old)throw Error('missing '+path);await vault.remove(path);handles.delete(path);sync.markFileDeleted(old);}
    else{await write(path,text);if(!path.startsWith('.obsidian/'))sync.markFileChanged(file(path)!,progress);}
    await sync.awaitStaging();await sync['flushPrivateStatePersistence']();
  }
  async function move(from:string,to:string){
    await app.vault.rename(file(from)!,to);sync.markFileRenamed(file(to)!,from);await sync.awaitStaging();await sync['flushPrivateStatePersistence']();
  }
  let failed=false;
  try{await sync.prepareLocalVault();await sync.recoverPublicSyncTransaction();await sync.refreshState();}
  catch(error){
    if(!expectedStartupError?.test(String(error)))throw error;
    failed=true;notices.push(String(error));
  }
  if(expectedStartupError&&!failed)throw Error('expected startup rejection');
  withoutStartupEvents=false;
  sync.start();
  try{await sync.awaitStaging();}catch(error){sync.stop();throw error;}
  return {root,vault,app,sync,storage,config,reading,edit,move,control,prompts,changes,notices,phases,leaves,plan,
    resolve:(ready:boolean)=>{resolved=ready;for(const fn of listeners)fn();}};
}
export type DiskDevice=Awaited<ReturnType<typeof boot>>;
