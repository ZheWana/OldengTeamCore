import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TFile } from "obsidian";
import { expect, onTestFinished } from "vitest";
import { GitRepository } from "../src/git";
import { updateSharedPluginsInGitignore } from "../src/shared-plugins";
import { SyncCoordinator } from "../src/sync";
import { NodeVault, coordinatorTestApp, encode, logger, runGit, settings, startGitHttpServer } from "./sync-fixtures";
import {Publications,references} from './sync-lab/oracle';

Object.defineProperty(globalThis,"window",{configurable:true,value:globalThis});
export const plugin = ".obsidian/plugins/calendar/data.json";
export const privateRoot = "私人笔记/";
export const board = '\uFEFF---\nkanban-plugin: board\n---\n## A\n- [ ] example %% kanban:settings\n## B\n- [ ] keep\n%% kanban:settings\n```\n{"lane-widths":{"A":200},"list-collapse":[false,false]}\n```\n%%\n';

/** Loopback only. Exercise the actual WebDAV conditional index publication. */
async function webdav() {
  const files = new Map<string,Buffer>();
  let revision=0;
  const history:Buffer[]=[];
  const requests:{method:string;path:string;condition?:string;range?:string}[]=[];
  const fault={offline:false,conflicts:0,status:412,dropAck:false,weak:false,missingTag:false,
    onDelete:undefined as undefined|(()=>void),
    beforeIndex:undefined as undefined|(()=>Promise<void>),badRange:false};
  const server=createServer(async(req,res)=>{
    const path=req.url!;
    const index=path.endsWith('/index.json');
    requests.push({method:req.method!,path,condition:req.headers['if-match']??req.headers['if-none-match'],range:req.headers.range});
    if (fault.offline) {res.writeHead(503).end();return;}
    if (req.method==="MKCOL") {res.writeHead(201).end();return;}
    if(req.method==='PROPFIND'){
      const items=[...files.keys()].filter(file=>file.startsWith(path)).map(file=>`<response><href>${file}</href><propstat><prop><resourcetype/></prop><status>HTTP/1.1 200 OK</status></propstat></response>`);
      res.writeHead(207,{'Content-Type':'application/xml'}).end(`<multistatus>${items.join('')}</multistatus>`);return;
    }
    if(req.method==='DELETE'){fault.onDelete?.();res.writeHead(files.delete(path)?204:404).end();return;}
    if (req.method==="PUT") {
      const chunks:Buffer[]=[];
      for await(const chunk of req) chunks.push(chunk);
      if (index) {
        const pause=fault.beforeIndex;fault.beforeIndex=undefined;await pause?.();
        if(fault.conflicts>0){fault.conflicts--;res.writeHead(fault.status).end();return;}
        if (revision ? req.headers["if-match"]!==`"${revision}"` : req.headers["if-none-match"]!=="*") {
          res.writeHead(412).end();return;
        }
        revision++;
      }
      const body=Buffer.concat(chunks);
      if(index){
        // Check at the point of publication: later uploads must not be able
        // to repair a dangling reference before the observer sees it.
        try{references(body,files);}catch(error){revision--;res.writeHead(422).end(String(error));return;}
      }
      files.set(path,body);
      if(index){history.push(body);if(fault.dropAck){fault.dropAck=false;res.destroy();return;}}
      res.writeHead(201).end();return;
    }
    const data=files.get(path);
    if (!data) {res.writeHead(404).end();return;}
    const tag=index?`"${revision}"`:`"${path.split('/').pop()}"`;
    if(!fault.missingTag)res.setHeader('ETag',fault.weak?'W/'+tag:tag);
    if(req.headers['if-match']&&req.headers['if-match']!==tag){res.writeHead(412).end();return;}
    const range=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range??'');
    if(range){
      const lo=Number(range[1]),hi=Number(range[2]);
      res.writeHead(206,{'Content-Range':`bytes ${lo+Number(fault.badRange)}-${hi}/${data.length}`}).end(data.subarray(lo,hi+1));return;
    }
    res.writeHead(200,{'Content-Length':data.length}).end(data);
  });
  await new Promise<void>((resolve,reject)=>server.once("error",reject).listen(0,"127.0.0.1",resolve));
  onTestFinished(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
  const address=server.address();
  if (!address||typeof address==="string") throw new Error("Missing loopback port");
  return {fault,files,requests,history,url:`http://127.0.0.1:${address.port}/`};
}

export class Device {
  accept=true;
  confirmations=0;
  deletions=0;
  checkpoints=0;
  notices:string[]=[];
  private persisted:ReturnType<typeof settings>["privateSyncState"] | undefined;
  sync:SyncCoordinator;
  repo:GitRepository;
  constructor(readonly vault:NodeVault,readonly config:ReturnType<typeof settings>){
    this.repo=new GitRepository(vault,config,logger,".obsidian");
    this.sync=this.start();
  }
  private start(){
    return new SyncCoordinator(coordinatorTestApp(this.vault),()=>this.config,{
      onSnapshot(){},onRestartRequired(){},onNotice:message=>this.notices.push(message),
      onPrivateSyncState:state=>{this.persisted=structuredClone(state);},
      onPublicSyncTransaction:transaction=>{if(transaction)this.checkpoints++;},
      confirmPublicConfigurationChanges:async()=>{this.confirmations++;return this.accept;},
      confirmRemoteDeletions:async()=>{this.deletions++;return {confirmed:this.accept,restorePaths:[]};}
    },logger);
  }
  async restart(){
    this.sync.stop();
    if(this.persisted)this.config.privateSyncState=structuredClone(this.persisted);
    this.sync=this.start();await this.sync.refreshState();
  }
  async edit(path:string,text:string|null){
    if(text===null) await this.vault.remove(path);
    else await this.vault.write(path,encode(text));
    if(path===plugin)return; // Community plugins bypass the Vault event stream.
    const file={path,extension:"md",stat:{size:encode(text??"").byteLength}} as TFile;
    if(text===null)this.sync.markFileDeleted(file);else this.sync.markFileChanged(file);
    await this.sync.awaitStaging();
  }
  async publish(){
    await this.sync.syncPublicNotes();
    expect(this.sync.snapshot().areas?.public.state,this.notices.join("\n")).toBe("synced");
  }
  async check(path:string,text:string|null){
    if(text===null)expect(await this.vault.exists(path),path).toBe(false);
    else expect(new Uint8Array(await this.vault.read(path)),path).toEqual(new Uint8Array(encode(text)));
  }
}

export async function pair(withGit=true, Vault=NodeVault){
  const root=await mkdtemp(join(tmpdir(),"tc-pair-"));
  onTestFinished(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  const dav=await webdav();
  const bare=join(root,"repo.git");
  const publications=new Publications(bare,dav.files);
  let gitUrl="";
  let account:{admin:boolean}|undefined;
  if(withGit){
    await runGit(["init","--bare","--initial-branch=main",bare]);
    await runGit(["config","http.receivepack","true"],bare);
    const server=await startGitHttpServer(root,async()=>{},()=>publications.receive());
    account=server.account;
    onTestFinished(server.close);
    onTestFinished(()=>publications.verify());
    gitUrl=server.url;
  }
  const make=(name:string)=>new Device(new Vault(join(root,name)),settings({gitUrl,autoSync:false,
    privateSyncEnabled:true,privateSyncWithTeam:true,privateWebdavUrl:dav.url,privateSyncState:{version:1,entries:{}}}));
  const a=make("pc"),b=make("phone");
  onTestFinished(()=>{a.sync.stop();b.sync.stop();});
  if(withGit){
    await a.vault.write(".gitignore",encode(updateSharedPluginsInGitignore("assets/\n私人笔记/\n",".obsidian",["calendar"])));
    await a.vault.write(plugin,encode("{}"));
    await a.vault.write("base.md",encode("base"));
    await a.vault.write("board.md",encode(board));
    await a.sync.initializeEmptyRemote();
    await b.vault.mkdir("");
    await b.sync.cloneRemote();
  }
  return {a,b,bare,fault:dav.fault,dav,root,account,publications};
}
