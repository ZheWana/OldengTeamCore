import {it,expect} from 'vitest';
import {mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {lab,nightly} from './sync-lab/lab';
import {deletion} from './sync-lab/accidents';
import {privateRoot as p} from './device-pair';
import {disk,exact,references,json,transaction,statePath,digest} from './sync-lab/oracle';

const ranges = ['bytes=0-2097151','bytes=2097152-4194303','bytes=4194304-6291455','bytes=6291456-8388607','bytes=8388608-8388608'];

it.each([-1,0,1])('measures 8 MiB chunk and 16 MiB batch boundaries at offset %i',async offset=>{
  const {a,b,dav,resources}=await lab(false),chunk=8*1024*1024;
  const payload=[Buffer.alloc(chunk,65),Buffer.alloc(chunk+offset,66),Buffer.from('!')];
  const paths=['a.pdf','b.epub','c.md'];
  for(const [i,path] of paths.entries())await a.edit(p+path,payload[i].toString());
  await a.sync.syncPrivateNotes();const batches:string[][]=[];
  // The one-byte tail fits only when the first two are one byte below the cap.
  b.plan.add({op:'rename',path:/transaction.json$/,when:'after',times:offset===-1?1:2,action:async()=>{
    const {operations}=json(b.root,transaction);batches.push(operations.map((op:{path:string})=>op.path));
  }});
  await b.sync.syncPrivateNotes();b.plan.verify();
  expect(batches).toEqual(offset===-1?[paths]:offset===0?[paths.slice(0,2),paths.slice(2)]:[paths.slice(0,1),paths.slice(1)]);
  expect(dav.requests.filter(r=>r.range).map(r=>r.range)).toEqual(offset>0?ranges:[]);
  expect(resources.length>0).toBe(offset>0);
  for(const [i,path] of paths.entries())exact(disk(b.root,p+path),payload[i],path);
},60000);

if(nightly)it('500 nested replacements and deletions with a second kill during recovery',async()=>{
  const l=await lab(false),{a,b}=l,paths=Array.from({length:500},(_,i)=>`mixed/${i%4}/${i}.md`);
  for(let i=0;i<4;i++)mkdirSync(join(a.root,p,'mixed',String(i)),{recursive:true});
  for(const path of paths)writeFileSync(join(a.root,p,path),'old '+path);
  await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();
  for(const [i,path] of paths.entries()){
    if(i%2)rmSync(join(a.root,p,path));else writeFileSync(join(a.root,p,path),'new '+path);
  }
  a.sync.markFolderDeleted({path:p+'mixed'} as never);await a.sync.syncPrivateNotes();
  await l.processRun('b','private','remove:after:^私人笔记/mixed/:126');
  const journal=json(b.root,transaction);expect(journal.operations).toHaveLength(50);
  await l.processRun('b','private','checkpoint:before:^private$');expect(json(b.root,transaction)).toEqual(journal);
  await l.restart('b');await l.b.sync.syncPrivateNotes();const state=json(b.root,statePath);
  for(const [i,path] of paths.entries()){
    exact(disk(b.root,p+path),i%2?null:Buffer.from('new '+path),path);
    if(i%2)expect(state.entries[path].deletedAt).toBeTruthy();else expect(state.entries[path].sha256).toBe(digest('new '+path));
  }
  expect(disk(b.root,transaction)).toBeNull();for(const raw of l.dav.history)references(raw,l.dav.files);
},180000);

it('J3: 14-note cancellation, old index, public commit, private short write, kill, offline replay and resolution',async()=>{
  await deletion(await lab(),300,true);
},150000);

if(nightly)it('D3: 562 paths including a 45 MB PDF and 9.8 MB EPUB',async()=>{
  await deletion(await lab(false),562);
},240000);

it('rejects a shifted DAV range and retries a dropped Capacitor tail from byte zero',async()=>{
  const l=await lab(false),path=p+'odd.epub',data='A'.repeat(8*1024*1024)+'B';
  await l.a.edit(path,data);await l.a.sync.syncPrivateNotes();references(l.dav.history[0],l.dav.files);
  l.fault.badRange=true;await expect(l.b.sync.syncPrivateNotes()).rejects.toThrow(/分片/);expect(disk(l.b.root,path)).toBeNull();
  l.fault.badRange=false;l.b.plan.add({op:'append',path:/staging\/target\//,action:'drop'});
  const start=l.dav.requests.length;await l.b.sync.syncPrivateNotes();l.b.plan.verify();
  const reads=l.dav.requests.slice(start).filter(r=>r.range);
  expect(reads.map(r=>r.range)).toEqual([...ranges,...ranges]);
  expect(reads[1].condition).toBeTruthy();expect(l.resources.length).toBeGreaterThan(0);exact(disk(l.b.root,path),Buffer.from(data),path);
},60000);
