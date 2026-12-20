import {describe,it,expect} from 'vitest';
import {join} from 'node:path';
import {writeFileSync,readdirSync,utimesSync} from 'node:fs';
import {lab} from './sync-lab/lab';
import {gate} from './sync-lab/faults';
import {disk,exact,digest,dir,json,indexOfDav,key,pending,references,statePath,transaction} from './sync-lab/oracle';
import {privateRoot as p} from './device-pair';

const file=p+'base.md';
async function common(){
  const l=await lab(false);
  await l.a.edit(file,'base');await l.a.sync.syncPrivateNotes();await l.b.sync.syncPrivateNotes();
  return l;
}
describe('private disk, conditional writes and replay',{timeout:30000},()=>{
  it.each([-1,0,1])('uses local mtime vs remote publication, offset %i seconds',async offset=>{
    const {a,b,dav}=await common();await a.edit(file,'peer');await a.sync.syncPrivateNotes();
    const stamp=1700000000,remote=JSON.parse(dav.files.get(key)!.toString());
    remote.entries['base.md'].updatedAt=stamp*1000;dav.files.set(key,Buffer.from(JSON.stringify(remote)));
    await b.edit(file,'mine');utimesSync(join(b.root,file),stamp+offset,stamp+offset);
    await b.sync.syncPrivateNotes();await a.sync.syncPrivateNotes();const expected=offset<0?'peer':'mine';
    for(const d of [a,b])exact(disk(d.root,file),Buffer.from(expected),file);
    expect(indexOfDav(dav.files)['base.md'].sha256).toBe(digest(expected));
  });
  it('does not republish a 0.3.3 journal download after two cold starts and an intervening peer edit',async()=>{
    const l=await common(),{a,b,dav}=l;await a.edit(file,'middle');await a.sync.syncPrivateNotes();
    await l.processRun('b','private','rename:after:transaction.json$');
    const {version,operations}=json(b.root,transaction);
    writeFileSync(join(b.root,transaction),JSON.stringify({version,operations}));
    await a.edit(file,'latest');await a.sync.syncPrivateNotes();l.fault.offline=true;
    const d=await l.restart('b');await expect(d.sync.syncPrivateNotes()).rejects.toThrow(/503/);
    exact(disk(d.root,file),Buffer.from('middle'),file);expect(disk(d.root,transaction)).toBeNull();
    expect(json(d.root,statePath).entries['base.md'].sha256).toBe(digest('middle'));
    l.fault.offline=false;await (await l.restart('b')).sync.syncPrivateNotes();
    exact(disk(d.root,file),Buffer.from('latest'),file);expect(dav.history).toHaveLength(3);
  });
  it.each(['remove','rename'] as const)('does not checkpoint an acknowledged but dropped %s',async op=>{
    const l=await common(),{a,b}=l;await a.edit(file,op==='remove'?null:'next');await a.sync.syncPrivateNotes();
    b.plan.add({op,path:/^私人笔记\/base\.md$/,action:'drop'});
    await expect(b.sync.syncPrivateNotes()).rejects.toThrow();b.plan.verify();
    exact(disk(b.root,file),Buffer.from('base'),file);expect(json(b.root,statePath).entries['base.md'].sha256).toBe(digest('base'));
    await (await l.restart('b')).sync.syncPrivateNotes();exact(disk(b.root,file),op==='remove'?null:Buffer.from('next'),file);
  });
  it('does not infer a deletion from a false negative stat on a pending file',async()=>{
    const {b,dav}=await common();await b.edit(file,'fresh');
    b.plan.add({op:'stat',path:/^私人笔记\/base\.md$/,action:'omit'});
    await expect(b.sync.syncPrivateNotes()).rejects.toThrow(/状态/);b.plan.verify();
    expect(dav.history).toHaveLength(1);pending(json(b.root,statePath),'base.md');
    exact(disk(b.root,file),Buffer.from('fresh'),file);
    await b.sync.syncPrivateNotes();expect(indexOfDav(dav.files)['base.md'].sha256).toBe(digest('fresh'));
  });
  it('cannot retire an unsent addition on an inconsistent local inspection',async()=>{
    const l=await common(),{b}=l;await b.edit(p+'draft.md','new');
    b.plan.add({op:'stat',path:/^私人笔记\/draft\.md$/,action:'omit'});
    await expect(b.sync.getLocalChangeSnapshot()).rejects.toThrow(/状态/);b.plan.verify();
    pending(json(b.root,statePath),'draft.md');await (await l.restart('b')).sync.syncPrivateNotes();
    expect(indexOfDav(l.dav.files)['draft.md'].sha256).toBe(digest('new'));
  });
  it('keeps a new user edit made during the final stage hash, even on reset',async()=>{
    const {a,b}=await common();await a.edit(file,'next');await a.sync.syncPrivateNotes();await b.edit(file,'mine');
    b.plan.add({op:'rename',path:/transaction.json$/,when:'after',action:async()=>{
      b.plan.add({op:'read',path:/staging\/target\//,action:async()=>{writeFileSync(join(b.root,file),'late');}});
    }});
    await expect(b.sync.resetPrivateNotes()).rejects.toThrow(/修改/);b.plan.verify();
    exact(disk(b.root,file),Buffer.from('late'),file);pending(json(b.root,statePath),'base.md');
    const folder=dir+'private-reset-backups/';const [copy]=readdirSync(join(b.root,folder));
    exact(disk(b.root,folder+copy+'/base.md'),Buffer.from('mine'),file);
  });
  it('replans after a real concurrent CAS, retaining a newer event during the second publication',async()=>{
    const {a,b,dav,fault}=await common();
    await a.edit(file,null);await b.edit(p+'B.md','one');
    const stop=gate();fault.beforeIndex=stop.pause;
    const run=b.sync.syncPrivateNotes();await stop.entered;
    try{await a.sync.syncPrivateNotes();exact(disk(b.root,file),Buffer.from('base'),file);}
    finally{stop.release();}
    await run;
    const puts=()=>dav.requests.filter(r=>r.method==='PUT'&&r.path===key);
    expect(puts().map(r=>r.condition)).toEqual(['*','"1"','"1"','"2"']);
    expect(disk(b.root,file)).toBeNull();
    await b.edit(p+'B.md','two');const next=gate();fault.beforeIndex=next.pause;
    const again=b.sync.syncPrivateNotes();await next.entered;
    try{await b.edit(p+'B.md','three');}finally{next.release();}
    await again;pending(json(b.root,statePath),'B.md');
    expect(indexOfDav(dav.files)['B.md'].sha256).toBe(digest('two'));
    await b.sync.syncPrivateNotes();await a.sync.syncPrivateNotes();exact(disk(a.root,p+'B.md'),Buffer.from('three'),'B');
    for(const version of dav.history)references(version,dav.files);
  });
  for(const status of [409,412])it.each([1,2,3])(`bounds ${status} after %i lost races`,async conflicts=>{
    const {a,b,dav,fault}=await common();await a.edit(file,'new');await a.sync.syncPrivateNotes();
    await b.edit(p+'local.md','mine');Object.assign(fault,{status,conflicts});const start=dav.requests.length;
    const run=b.sync.syncPrivateNotes();
    if(conflicts===3){await expect(run).rejects.toThrow(/连续更新/);pending(json(b.root,statePath),'local.md');}
    else await run;
    const requests=dav.requests.slice(start).filter(r=>r.path===key);
    expect(requests.map(r=>r.method)).toEqual(Array(Math.min(3,conflicts+1)).fill(['GET','PUT']).flat());
    exact(disk(b.root,file),Buffer.from(conflicts===3?'base':'new'),file);
    expect(indexOfDav(dav.files)['local.md']?.sha256).toBe(conflicts===3?undefined:digest('mine'));
  });
  it('reopens a lost ACK, then rejects absent/weak ETags, missing entries and corrupt data',async()=>{
    const l=await common();const {dav,fault,b}=l;
    await b.edit(file,'new');fault.dropAck=true;await expect(b.sync.syncPrivateNotes()).rejects.toThrow();
    references(dav.history[1],dav.files);pending(json(b.root,statePath),'base.md');
    await l.restart('b');await l.b.sync.syncPrivateNotes();expect(dav.history).toHaveLength(2);
    for(const kind of ['weak','missingTag'] as const){fault[kind]=true;await expect(l.a.sync.syncPrivateNotes()).rejects.toThrow(/ETag/);fault[kind]=false;}
    const object='/'+indexOfDav(dav.files)['base.md'].objectKey;
    dav.files.set(object,Buffer.from('bad'));await expect(l.a.sync.syncPrivateNotes()).rejects.toThrow(/校验/);
    for(const body of ['{',JSON.stringify({...JSON.parse(dav.history[1].toString()),entries:{}})]){
      dav.files.set(key,Buffer.from(body));await expect(l.a.sync.pullPrivateNotes()).rejects.toThrow();
    }
    exact(disk(l.a.root,file),Buffer.from('base'),file);expect(dav.history).toHaveLength(2);
  });
  it('blocks an incomplete list, unavailable root and a silent read error rather than publishing deletion',async()=>{
    const l=await common(),root=l.b.root;
    await l.b.storage.privateState.update({value:{...json(root,statePath),fullScanPending:true}});
    const b=await l.restart('b');b.plan.add({op:'list',path:/^私人笔记$/,action:'omit'});
    await expect(b.sync.syncPrivateNotes()).rejects.toThrow(/不完整/);b.plan.verify();
    b.plan.add({op:'read',path:/base.md$/,action:'deny'});await expect(b.sync.syncPrivateNotes()).rejects.toThrow();b.plan.verify();
    await b.vault.rename('私人笔记','detached');await expect(b.sync.syncPrivateNotes()).rejects.toThrow();
    expect(l.dav.history).toHaveLength(1);exact(disk(root,'detached/base.md'),Buffer.from('base'),file);
  });
  it.each(['syncPrivateNotes','pullPrivateNotes','resetPrivateNotes'] as const)('refuses to retire an omitted pending draft during %s',async command=>{
    const l=await common(),{b}=l;await b.edit(p+'new/draft.md','offline');
    await b.storage.privateState.update({value:{...json(b.root,statePath),fullScanPending:true}});
    const d=await l.restart('b');d.plan.add({op:'list',path:/^私人笔记\/new$/,action:'omit'});
    await expect(d.sync[command]()).rejects.toThrow(/不完整/);d.plan.verify();
    pending(json(d.root,statePath),'new/draft.md');exact(disk(d.root,p+'new/draft.md'),Buffer.from('offline'),'draft');
    expect(l.dav.history).toHaveLength(1);await (await l.restart('b')).sync.syncPrivateNotes();
    expect(indexOfDav(l.dav.files)['new/draft.md'].sha256).toBe(digest('offline'));
  });
  it.each(['deny','short','flip'] as const)('keeps the journal on a %s checkpoint, even if the adapter resolves',async action=>{
    const l=await common(),{a,b}=l;await a.edit(file,'next');await a.sync.syncPrivateNotes();
    b.plan.add({op:'write',path:/private-sync-state\.json(?:\.next)?$/,action});
    await expect(b.sync.syncPrivateNotes()).rejects.toThrow();b.plan.verify();
    expect(json(b.root,transaction).committed['base.md'].sha256).toBe(digest('next'));
    l.fault.offline=true;await l.restart('b');await expect(l.b.sync.syncPrivateNotes()).rejects.toThrow(/503/);
    expect(disk(b.root,transaction)).toBeNull();expect(json(b.root,statePath).entries['base.md'].sha256).toBe(digest('next'));
  });
  it('rejects staged bytes changed after journal publication, before replacing a good file',async()=>{
    const {a,b}=await common();await a.edit(file,'next');await a.sync.syncPrivateNotes();
    b.plan.add({op:'rename',path:/transaction.json$/,when:'after',action:async()=>{
      writeFileSync(join(b.root,json(b.root,transaction).operations[0].target.path),'XXXX');
    }});
    await expect(b.sync.syncPrivateNotes()).rejects.toThrow(/校验/);b.plan.verify();exact(disk(b.root,file),Buffer.from('base'),file);
    expect(json(b.root,statePath).entries['base.md'].sha256).toBe(digest('base'));
  });
  it('rejects damaged committed metadata, retargeting, and a third version on a cold disk',async()=>{
    const l=await common(),{a,b}=l;await a.edit(file,'next');await a.sync.syncPrivateNotes();
    await l.processRun('b','private','rename:after:transaction.json$');const journal=json(b.root,transaction);
    for(const committed of [undefined,{},{'other.md':journal.committed['base.md']},{'base.md':{deletedAt:1}},{'base.md':{...journal.committed['base.md'],size:3}}]){
      writeFileSync(join(b.root,transaction),JSON.stringify({...journal,committed}));
      await expect((await l.restart('b')).sync.syncPrivateNotes()).rejects.toThrow(/日志无效/);exact(disk(b.root,file),Buffer.from('base'),file);
    }
    writeFileSync(join(b.root,transaction),JSON.stringify(journal));
    const other=await l.restart('b'),original=disk(b.root,statePath)!;other.config.privateSyncState.targetId='other';
    await expect(other.sync.syncPrivateNotes()).rejects.toThrow(/目标/);
    writeFileSync(join(b.root,statePath),original);
    writeFileSync(join(b.root,file),'third');await expect((await l.restart('b')).sync.syncPrivateNotes()).rejects.toThrow(/新的本地编辑/);
    exact(disk(b.root,file),Buffer.from('third'),file);expect(json(b.root,transaction)).toEqual(journal);
  });
  it('preserves missed UTF-8 edits on import, refuses corrupt backups, and keeps independent reset generations',async()=>{
    const {a,b,dav}=await common();await a.edit(file,'remote');await a.sync.syncPrivateNotes();
    const bytes=Buffer.from('批注'.repeat(349));expect(bytes.length).toBe(2094);
    writeFileSync(join(b.root,file),bytes);await b.edit(p+'draft.md','draft');await b.sync.pullPrivateNotes();
    expect(json(b.root,statePath).entries['base.md'].sha256).toBe(digest('base'));pending(json(b.root,statePath),'base.md');
    b.plan.add({op:'write',path:/private-reset-backups\/.*base.md$/,action:'flip'});
    await expect(b.sync.resetPrivateNotes()).rejects.toThrow(/校验/);b.plan.verify();exact(disk(b.root,file),bytes,file);
    for(let i=0;i<2;i++){
      writeFileSync(join(b.root,file),bytes);await b.sync.resetPrivateNotes();exact(disk(b.root,file),Buffer.from('remote'),file);
    }
    const folder=dir+'private-reset-backups/';
    const copies=readdirSync(join(b.root,folder)).filter(id=>disk(b.root,folder+id+'/base.md')?.equals(bytes));
    expect(copies).toHaveLength(2);expect(copies.some(id=>disk(b.root,folder+id+'/draft.md')?.toString()==='draft')).toBe(true);
    expect(b.notices.filter(m=>m.includes('重置前已备份'))).toHaveLength(2);await b.sync.syncPrivateNotes();expect(dav.history).toHaveLength(2);
  });
});
