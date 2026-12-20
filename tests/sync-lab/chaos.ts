import {describe,expect,it} from 'vitest';
import {mkdirSync,rmSync,writeFileSync,utimesSync} from 'node:fs';
import {join} from 'node:path';
import {lab,nightly} from './lab';
import {Ledger,disk,exact,digest,indexOfDav,json,pending,publicTree,references,statePath,transaction,tree,key,oid} from './oracle';
import {annotation,approve,incoming,note} from './accidents';
import {backoff} from './transfers';
import {board,privateRoot as p} from '../device-pair';
import {minimize} from './minimize';

// Consume randomness only at plan time, never inside an async continuation.
function stream(seed:number){
  let x=seed>>>0;if(!x)throw Error('zero seed');
  return ()=>{x^=x<<13;x^=x>>>17;x^=x<<5;return x>>>0;};
}
const anchors=['pull-index','delete-crash','annotation-board','backoff-joint'] as const;
type Anchor=typeof anchors[number];
type Id='a'|'b';
const actions=[...anchors,'write','delete','move','sync','offline','restart','inspect','read','cas','public','joint','team-write','team-delete'] as const;
type Action={id:Id;kind:typeof actions[number];slot:number;value:number;step?:number};
function generate(seed:number,anchor:Anchor,length:number){
  const action=stream(seed),payload=stream(seed^0xa531),order=stream(seed^0x71de);
  const live=new Set<number>();const steps:Action[]=[];
  // A shared slot traverses create -> peer delete -> same-name rewrite.
  // Keep the two transports independent until an explicit joint operation.
  const first=order()%2?'a':'b',peer=first==='a'?'b':'a';
  const schedule=new Map<number,[Action['kind'],Id]>([
    [0,['write',first]],[1,['team-write',first]],[2,['public',first]],[3,['sync',first]],
    [4,['joint',peer]],[5,['delete',peer]],[6,['team-delete',peer]],[7,['joint',peer]],
    [8,['joint',first]],[9,['write',peer]],[10,['team-write',first]],[11,['sync',peer]],
    [12,['joint',first]],[13,['write',first]],[14,['public',peer]],[15,['team-write',anchor==='pull-index'?'a':peer]],
    [16+order()%5,[anchor,first]],[length-3,['joint',peer]],[length-2,['team-write',first]],[length-1,['cas',first]]
  ]);
  for(let i=0;i<length;i++){
    const fixed=schedule.get(i),value=payload();
    if(fixed){steps.push({step:i,kind:fixed[0],id:fixed[1],value,slot:i===15?9:i===length-1?10:8});continue;}
    const slot=action()%8,id=slot%2?'b':'a';
    const choices:Action['kind'][]=['write','write','write','sync','inspect','offline','restart','read','cas'];
    if(live.has(slot))choices.push('delete','move','move');
    const kind=choices[action()%choices.length];
    if(kind==='write'||kind==='cas')live.add(slot);if(kind==='delete')live.delete(slot);
    const device=['sync','inspect','offline','restart'].includes(kind)?(order()%2?'a':'b'):id;
    steps.push({kind,slot,id:device,value,step:i});
  }
  return steps;
}
type Lab=Awaited<ReturnType<typeof lab>>;
async function anchorRun(l:Lab,anchor:Anchor){
  const {a,b}=l;
  switch(anchor){
    case 'pull-index':{
      const head=await incoming(l);await approve(l,head);await l.a.sync.syncPublicNotes();
      const remote=tree(l.bare,'main');publicTree(remote);expect(tree(a.root,':index')).toEqual(remote);return '14:cancel:cancel:approve';
    }
    case 'delete-crash':{
      const root=join(a.root,p,'bulk');mkdirSync(root,{recursive:true});
      const paths=Array.from({length:300},(_,i)=>`bulk/${i}.md`);
      // Unlike a fresh vault, the mixed trace already has an incremental baseline.
      for(const path of paths){
        writeFileSync(join(a.root,p,path),path);
        a.sync.markFileChanged(a.app.vault.getFileByPath(p+path)!);
      }
      await a.sync['flushPrivateStatePersistence']();
      await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();
      for(const path of paths)exact(disk(b.root,p+path),Buffer.from(path),path);
      rmSync(root,{recursive:true});a.sync.markFolderDeleted({path:p+'bulk'} as never);await a.sync.syncPrivateNotes();
      await l.processRun('b','private','remove:after:^私人笔记/bulk/:51');
      expect(json(b.root,transaction).operations).toHaveLength(50);
      const baseline=json(b.root,statePath);expect(paths.filter(path=>baseline.entries[path].deletedAt)).toHaveLength(50);
      await l.restart('b');await l.b.sync.syncPrivateNotes();const final=json(b.root,statePath);
      for(const path of paths){expect(final.entries[path].deletedAt).toBeTruthy();expect(disk(b.root,p+path)).toBeNull();}
      return '300:remove:51:replay';
    }
    case 'annotation-board':{
      const file=p+'board.md';await a.edit(file,board);await a.edit(p+annotation,note(96));await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();
      await a.edit(file,board.replace(':200',':320'));await b.edit(file,board.replace('keep','later'));
      await a.edit(p+annotation,note(113));await b.edit(p+annotation,note(2094));
      await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();await l.restart('b');pending(json(b.root,statePath),annotation);
      exact(disk(b.root,p+annotation),Buffer.from(note(2094)),annotation);exact(disk(a.root,p+annotation),Buffer.from(note(113)),annotation);
      await l.b.edit(p+annotation,note(113));await l.b.sync.syncPrivateNotes();await a.sync.syncPrivateNotes();
      for(const d of [a,l.b])exact(disk(d.root,file),Buffer.from(board.replace(':200',':320').replace('keep','later')),file);
      return '2094:113:resolve:320';
    }
    case 'backoff-joint':{
      const manifest='.team/assets-manifest.json',before=disk(b.root,manifest);
      await backoff(b);
      if(before)writeFileSync(join(b.root,manifest),before);else rmSync(join(b.root,manifest));
      await a.edit(p+'joint.md','PRIVATE_ONLY_joint');l.fault.offline=true;await a.sync.runManual();
      pending(json(a.root,statePath),'joint.md');l.fault.offline=false;await l.restart('a');await l.a.sync.runManual();await b.sync.syncPrivateNotes();
      exact(disk(b.root,p+'joint.md'),Buffer.from('PRIVATE_ONLY_joint'),'joint');return '0:1000:4000:joint';
    }
  }
}

async function replay(seed:number,steps:Action[]){
  const l=await lab();
  const ledger=new Ledger(),names=new Map<number,string>(),projection:string[]=[];
  const published=new Map<string,string>(),readings=new Map<number,number>();
  let cursor=0,index=0,commitCursor=l.publications.commits.length;
  const team=new Map<string,string>();
  const retries:{index:number;status:number;count:number}[]=[];
  const snapshot=(id:Id)=>{
    const root=l[id].root;
    return Object.fromEntries([statePath,transaction,'.git/index','.git/refs/heads/main'].map(path=>{
      const bytes=disk(root,path);return [path,bytes?digest(bytes):null];
    }));
  };
  function check(actor?:Id){
    ledger.verify('a',l.a.root);ledger.verify('b',l.b.root);
    l.publications.verify();
    for(;commitCursor<l.publications.commits.length;commitCursor++){
      const {blobs}=l.publications.commits[commitCursor];
      for(const path of new Set([...team.keys(),...[...blobs.keys()].filter(path=>path.startsWith('team-model/'))])){
        const bytes=blobs.get(path)??null,hash=bytes?digest(bytes):'';
        if(team.get(path)===hash)continue;
        const w=ledger.latest.get(path);expect(w,path).toBeDefined();
        if(actor)expect(w!.device).toBe(actor);
        ledger.retire(w!,bytes);team.set(path,hash);
      }
    }
    for(;cursor<l.dav.history.length;cursor++){
      const raw=l.dav.history[cursor];references(raw,l.dav.files);
      const entries=JSON.parse(raw.toString()).entries;
      for(const path of published.keys())expect(entries[path],path).toBeDefined();
      for(const path of Object.keys(entries).filter(x=>x.startsWith('model/'))){
        const w=ledger.latest.get(p+path)!;
        const e=entries[path],hash=e.sha256??'';
        // Another writer may legitimately retain an earlier version while
        // the owner is offline. Only a publication by the owner can retire it.
        if(published.get(path)!==hash){
          if(actor)expect(w.device).toBe(actor);
          if(!hash)expect(e.deletedAt).toBeGreaterThan(0);
          ledger.retire(w,hash?l.dav.files.get('/'+e.objectKey)!:null);
        }
        published.set(path,hash);
      }
    }
    const observation=(id:Id)=>{
      const state=json(l[id].root,statePath);
      for(const w of ledger.writes.values())if(w.device===id&&w.path.startsWith(p)){
        const rel=w.path.slice(p.length),entry=state.entries[rel];
        if(w.bytes?entry?.sha256!==digest(w.bytes):entry?.sha256)pending(state,rel);
        // A create cancelled before the first publication is a local no-op.
        else if(!w.bytes&&!state.pendingPaths?.includes(rel)&&!published.get(rel))ledger.retire(w,null);
      }
      return [state.pendingPaths??[],l[id].changes,l[id].prompts,!!disk(l[id].root,transaction)];
    };
    projection.push(JSON.stringify([cursor,commitCursor,observation('a'),observation('b'),[...published].sort(),[...team].sort(),ledger.retired,l.cuts,retries]));
  }
  async function transport(id:Id,joint:boolean){
    const d=l[id],n=l.dav.history.length;
    if(joint)await d.sync.runManual();else await d.sync.syncPublicNotes();
    expect(d.sync.snapshot().areas?.public.state,d.notices.join()).toBe('synced');
    if(joint)expect(d.sync.snapshot().areas?.private?.state,d.notices.join()).toBe('synced');
    else expect(l.dav.history).toHaveLength(n);
  }
  try{
    for(const step of steps){
      const {kind,slot,id,value}=step,d=l[id];const path=names.get(slot)??`model/${slot}.md`;
      const seq=step.step??index,stamp=1700000000+seq;
      switch(kind){
        case 'public':case 'joint':await transport(id,kind==='joint');break;
        case 'team-write':case 'team-delete':{
          const name=`team-model/${slot}.md`,text=kind==='team-delete'?null:`public ${seed} ${seq} ${value}\n`;
          await d.edit(name,text);ledger.record(id,name,text===null?null:Buffer.from(text),text===null?'single-delete':'event');break;
        }
        case 'write':case 'cas':{
          const text=`PRIVATE_ONLY_${seed}_${seq}_${value}  \r\n正文🛶`;
          await d.edit(p+path,text);utimesSync(join(d.root,p+path),stamp,stamp);names.set(slot,path);ledger.record(id,p+path,Buffer.from(text));
          if(kind==='cas'){
            l.fault.status=value%2?409:412;l.fault.conflicts=1+value%2;
            const count=l.fault.conflicts,start=l.dav.requests.length;
            await d.sync.syncPrivateNotes();expect(l.fault.conflicts).toBe(0);
            expect(l.dav.requests.slice(start).filter(r=>r.path===key&&r.method==='PUT')).toHaveLength(count+1);
            retries.push({index,status:l.fault.status,count});
          }break;
        }
        case 'delete':await d.edit(p+path,null);ledger.record(id,p+path,null);break;
        case 'move':{
          const next=`model/${slot}-${seq}.md`,bytes=disk(d.root,p+path)!;expect(bytes).toBeTruthy();await d.move(p+path,p+next);
          ledger.record(id,p+path,null,`move:${seq}`);ledger.record(id,p+next,bytes);names.set(slot,next);break;
        }
        case 'read':{
          const ebook=`assets/${slot}.epub`;readings.set(slot,seq);
          await d.reading.markdown!.save(ebook,undefined,{spineIndex:seq,spineCount:100,ratio:0.5,updatedAt:stamp});
          await d.sync['flushPrivateStatePersistence']();break;
        }
        case 'sync':await d.sync.syncPrivateNotes();break;
        case 'restart':await l.restart(id);break;
        case 'offline':{
          const n=l.dav.history.length;l.fault.offline=true;try{await expect(d.sync.syncPrivateNotes()).rejects.toThrow(/503/);}finally{l.fault.offline=false;}
          expect(l.dav.history).toHaveLength(n);break;
        }
        case 'inspect':await d.sync.getLocalChangeSnapshot();break;
        default:projection.push(await anchorRun(l,kind));
      }
      check(anchors.some(a=>a===kind)?undefined:id);index++;
    }
    for(let round=0;round<3;round++){
      const before=[cursor,commitCursor],tip=oid(l.bare,'main'),manifest=l.dav.files.get(key);
      for(const id of seed%2?['a','b'] as const:['b','a'] as const){await transport(id,true);check(id);}
      if(round===2){
        expect([cursor,commitCursor]).toEqual(before);expect(oid(l.bare,'main')).toBe(tip);
        expect(l.dav.files.get(key)).toEqual(manifest);
      }
      if(round===0)continue;
      const entries=indexOfDav(l.dav.files);
      expect(ledger.writes.size).toBe(0);const remote=tree(l.bare,'main');
      for(const w of ledger.latest.values()){
        const e=entries[w.path.slice(p.length)];
        exact(w.path.startsWith(p)?(e?.objectKey?l.dav.files.get('/'+e.objectKey):null):remote.get(w.path)??null,w.bytes,w.path);
        for(const d of [l.a,l.b])exact(disk(d.root,w.path),w.bytes,w.path);
      }
      for(const d of [l.a,l.b]){
        expect(oid(d.root)).toBe(oid(l.bare,'main'));expect(tree(d.root,':index')).toEqual(remote);
        for(const [path,bytes] of remote)exact(disk(d.root,path),bytes,path);
        expect(json(d.root,statePath).pendingPaths).toEqual([]);expect(disk(d.root,transaction)).toBeNull();
        d.resolve(true);
        if(readings.size){
          const path=p+'阅读记录.md',bytes=disk(d.root,path)!;
          exact(bytes,l.dav.files.get('/'+entries['阅读记录.md'].objectKey)!,path);
          const rows=JSON.parse(bytes.toString().split('reading-ledger-data:v1\n')[1].split('\n-->')[0]);
          for(const [slot,position] of readings){
            const key=`assets/${slot}.epub`;
            expect(d.reading.get(key)?.spineIndex).toBe(position);expect(rows[key].spineIndex).toBe(position);
          }
          expect(Object.keys(entries).filter(k=>k.startsWith('阅读记录/'))).toEqual([]);
        }
      }
    }
    return projection;
  }catch(error){
    const trace={version:2,seed,index,steps,clock:1700000000+(steps[index]?.step??index),ledger:ledger.history,before:projection.at(-1),
      after:{a:snapshot('a'),b:snapshot('b')},confirmations:[l.a.changes,l.a.prompts,l.b.changes,l.b.prompts],
      versions:l.dav.history.map(v=>digest(v)),cuts:l.cuts,retries,faults:[...l.a.plan.trace,...l.b.plan.trace]};
    throw Error('TC_SYNC_TRACE='+JSON.stringify(trace),{cause:error});
  }finally{l.stop();}
}

const seeds=[0x033014,0x056209,0x209411,0x040503];const next=stream(0x034000);
if(nightly)while(seeds.length<32)seeds.push(next());
const trace=process.env.TC_SYNC_TRACE?JSON.parse(process.env.TC_SYNC_TRACE) as {version:number;seed:number;steps:Action[]}:undefined;
export function chaosShard(shard:number){
if(trace&&shard!==0){it.skip('explicit trace runs on shard 0',()=>{});return;}
describe('xorshift32 v2, two rounds to converge and one idle round',{timeout:240000},()=>{
  if(trace)it('replays explicit synthetic actions',async()=>{
    expect([1,2]).toContain(trace.version);expect(trace.steps.length).toBeGreaterThan(0);
    for(const action of trace.steps){
      expect(['a','b']).toContain(action.id);expect(Number.isSafeInteger(action.slot)).toBe(true);
      expect(actions).toContain(action.kind);
    }
    if(process.env.TC_SYNC_SHRINK==='1'){
      const steps=await minimize(trace.steps,async candidate=>{await replay(trace.seed,candidate);});
      console.info('TC_SYNC_MIN='+JSON.stringify({version:2,seed:trace.seed,steps}));
    }else await replay(trace.seed,trace.steps);
  },1800000);
  else seeds.forEach((seed,i)=>{if(i%4===shard)it('0x'+seed.toString(16)+' '+anchors[i%4],async()=>{
    const plan=generate(seed,anchors[i%4],nightly?40:32);
    const first=await replay(seed,plan);
    if(i<4)for(let run=1;run<=2;run++){
      const repeat=generate(seed,anchors[i%4],plan.length);expect(repeat).toEqual(plan);
      expect(await replay(seed,repeat)).toEqual(first);
    }
  });});
});
}
