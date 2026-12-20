import {mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {expect} from 'vitest';
import {privateRoot as p,plugin} from '../device-pair';
import {dir,digest,disk,exact,indexOfDav,json,oid,pending,publicTree,references,statePath,transaction,tree} from './oracle';
import type {lab} from './lab';

type Lab=Awaited<ReturnType<typeof lab>>;
export const annotation='批注/一本书.md';
export function note(size:number){
  const head='---\ntype: book-annotation\nbook: "[[一本书]]"\nauthor: me\n---\n笔记🛶\n';
  return head+'a'.repeat(size-Buffer.byteLength(head));
}

export async function incomingBatch(l:Lab){
  const paths=Array.from({length:14},(_,i)=>i?`嵌套/en/笔记${i}.md`:'base.md');
  for(const path of paths)await l.a.edit(path,'\uFEFF远端 '+path+'  \r\n');
  await l.a.sync.syncPublicNotes();const head=oid(l.bare,'main');
  await l.b.edit(plugin,'{"local":1}');l.b.control.accept=false;
  return {head,paths};
}

export async function incoming(l:Lab){
  const old=disk(l.b.root,'.git/index')!;
  const prior=l.b.changes.length;
  const {head,paths}=await incomingBatch(l);
  for(let pass=0;pass<2;pass++){
    await l.b.sync.runManual();
    expect(l.b.changes.slice(prior)).toEqual(Array.from({length:pass+1},()=>[plugin]));expect(l.b.prompts).toEqual([]);
    expect(oid(l.bare,'main')).toBe(head);expect(oid(l.b.root)).toBe(head);
    const index=tree(l.b.root,':index');
    for(const path of paths){
      const bytes=Buffer.from('\uFEFF远端 '+path+'  \r\n');
      exact(index.get(path),bytes,path);exact(disk(l.b.root,path),bytes,path);
    }
    exact(disk(l.b.root,plugin),Buffer.from('{"local":1}'),plugin);
  }
  expect(l.b.phases).toEqual(expect.arrayContaining(['stashed','integrating','restoring','restored']));
  l.b.sync.stop();writeFileSync(join(l.b.root,'.git/index'),old);
  await l.restart('b');return head;
}

export async function approve(l:Lab,head:string){
  await l.b.sync.syncPublicNotes();expect(l.b.prompts).toEqual([]);expect(l.b.changes).toEqual([[plugin]]);
  const current=tree(l.bare,'main');publicTree(current);const expected=tree(l.bare,head);
  expected.set(plugin,Buffer.from('{"local":1}'));expect(current).toEqual(expected);
  expect(oid(l.bare,'main^')).toBe(head);expect(tree(l.b.root,':index')).toEqual(expected);
}

/** The large case is a single real deletion event for the entire folder. */
export async function deletion(l:Lab,count:number,joint=false){
  const {a,b,dav}=l,folder=p+'batch';
  mkdirSync(join(a.root,folder),{recursive:true});
  const paths=Array.from({length:count},(_,i)=>'batch/'+String(i).padStart(4,'0')+(count===562&&i<2?(i?'.epub':'.pdf'):'.md'));
  for(const [i,path] of paths.entries()){
    const data=path.endsWith('.pdf')?Buffer.alloc(45_000_000,0x80):path.endsWith('.epub')?Buffer.alloc(9_800_000,0xad):Buffer.from('中文 '+i+'\n');
    writeFileSync(join(a.root,p+path),data);
  }
  await a.edit(p+annotation,note(96));await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();
  const initial=indexOfDav(dav.files);
  expect(Object.keys(initial)).toHaveLength(count+1);
  for(const path of paths){const bytes=disk(a.root,p+path)!;exact(disk(b.root,p+path),bytes,path);expect(initial[path].sha256).toBe(digest(bytes));}
  if(count===562){expect(l.resources.length).toBeGreaterThan(0);expect(dav.requests.some(r=>r.range&&r.condition)).toBe(true);}
  const head=joint?await incoming(l):undefined;
  await l.b.edit(p+annotation,note(2094));await l.b.edit(p+'draft.md','PRIVATE_ONLY_draft');
  rmSync(join(a.root,folder),{recursive:true});a.sync.markFolderDeleted({path:folder} as never);
  await a.edit(p+annotation,note(113));await a.sync.syncPrivateNotes();
  const remote=indexOfDav(dav.files);for(const path of paths)expect(remote[path].deletedAt).toBeGreaterThan(0);
  const plan=l.b.plan;
  const batches:string[][]=[];
  const capture=async()=>{
    const {operations}=json(b.root,transaction);
    const bytes=operations.reduce((n:number,op:{before:{size:number}})=>n+op.before.size,0);
    expect(operations.length).toBeLessThanOrEqual(50);
    if(bytes>16*1024*1024)expect(operations).toHaveLength(1);
    batches.push(operations.map((op:{path:string})=>op.path));
  };
  plan.add({op:'rename',path:/transaction.json$/,when:'after',action:capture});
  plan.add({op:'write',path:/staging\/before\//,nth:51,times:4,action:'short'});
  if(joint)await l.b.sync.runManual();else await expect(l.b.sync.syncPrivateNotes()).rejects.toThrow(/暂存/);
  plan.verify();
  const published=joint?oid(l.bare,'main'):undefined;
  if(joint){
    expect(oid(l.bare,'main^')).toBe(head);expect(l.b.prompts).toEqual([]);expect(l.b.changes).toEqual([[plugin]]);
    const actual=tree(l.bare,'main'),expected=tree(l.bare,head);publicTree(actual);
    expected.set(plugin,Buffer.from('{"local":1}'));expect(actual).toEqual(expected);
  }
  const state=json(b.root,statePath),done=paths.filter(path=>state.entries[path].deletedAt);
  expect(done).toHaveLength(count===562?1:50);
  for(const path of paths){
    if(done.includes(path))expect(disk(b.root,p+path)).toBeNull();
    else exact(disk(b.root,p+path),dav.files.get('/'+initial[path].objectKey)!,path);
  }
  pending(state,annotation);exact(disk(b.root,p+annotation),Buffer.from(note(2094)),annotation);
  await l.processRun('b','private','checkpoint:after:^private$');
  const interrupted=json(b.root,transaction);expect(interrupted.operations).toHaveLength(50);
  await capture();
  for(const op of interrupted.operations)expect(json(b.root,statePath).entries[op.path].deletedAt).toBeTruthy();
  l.fault.offline=true;await l.restart('b');await expect(l.b.sync.syncPrivateNotes()).rejects.toThrow(/503/);
  expect(disk(b.root,transaction)).toBeNull();
  l.fault.offline=false;
  l.b.plan.add({op:'write',path:/staging\/before\//,nth:49,action:'zero'});
  l.b.plan.add({op:'rename',path:/transaction.json$/,when:'after',times:Math.ceil((count-done.length-50)/50),action:capture});
  if(joint)await l.b.sync.runManual();else await l.b.sync.syncPrivateNotes();
  expect(l.b.plan.rules[0].hit,JSON.stringify([l.b.notices,l.b.sync.snapshot().areas])).toBe(1);
  l.b.plan.verify();const settled=json(b.root,statePath);
  expect(batches.flat()).toEqual(paths);
  for(const path of paths){expect(disk(b.root,p+path)).toBeNull();expect(settled.entries[path]).toEqual(remote[path]);}
  exact(disk(b.root,p+annotation),Buffer.from(note(2094)),annotation);pending(settled,annotation);
  expect(settled.entries[annotation]).toEqual(initial[annotation]);expect(l.b.notices.join()).toContain(annotation);
  const bad=dir+'.downloads/'+crypto.randomUUID()+'.install',good=dir+'.downloads/'+crypto.randomUUID()+'.install';
  await l.b.edit(bad,'{');await l.b.edit(good,JSON.stringify({version:1,scope:'old',path:'assets/restored.pdf',original:{size:3,sha256:digest('old')}}));
  await l.b.edit(good+'.backup','old');await l.restart('b');
  expect(disk(b.root,bad)?.toString()).toBe('{');exact(disk(b.root,'assets/restored.pdf'),Buffer.from('old'),'restored');
  await l.b.edit(p+annotation,note(113));await l.b.sync.syncPrivateNotes();await a.sync.syncPrivateNotes();
  expect(json(b.root,statePath).pendingPaths).toEqual([]);exact(disk(a.root,p+'draft.md'),Buffer.from('PRIVATE_ONLY_draft'),'draft');
  if(joint)expect(oid(l.bare,'main')).toBe(published);
  for(const index of dav.history)references(index,dav.files);
}
