import {describe,it,expect} from 'vitest';
import {readdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {lab,nightly} from './sync-lab/lab';
import {Ledger,Publications,git,disk,dir,statePath,transaction,json,exact,pending,references,timeline,tree,oid,publicTree,digest} from './sync-lab/oracle';
import {plugin,privateRoot as p} from './device-pair';
import {annotation,note} from './sync-lab/accidents';

describe('observer negative controls',()=>{
  it('catches a public ledger object even without a manifest reference',async()=>{
    const {b}=await lab(false),objects=new Map([['/public/objects/unused',Buffer.from('<!-- team-core:reading-ledger-start -->')]]);
    git(b.root,['init','--bare','--initial-branch=main','objects.git']);
    const audit=new Publications(join(b.root,'objects.git'),objects),finish=audit.receive();
    objects.clear();finish();expect(()=>audit.verify()).toThrow('cross-area');
  });
  it.each(['leak','ledger','dangling'])('rejects an intermediate %s even with a clean tip and a late object upload',async fault=>{
    const {b}=await lab(false),root=b.root,objects=new Map<string,Buffer>();
    git(root,['init','--bare','--initial-branch=main','history.git']);
    const bare=join(root,'history.git'),audit=new Publications(bare,objects),finish=audit.receive();
    const sha256=digest('PDF'),path=fault==='dangling'?'.team/assets-manifest.json':'intermediate.md';
    const text=fault==='ledger'?'<!-- team-core:reading-ledger-data:v1 -->':fault==='leak'?'PRIVATE_ONLY_intermediate':JSON.stringify({files:{'assets/a.pdf':{sha256,size:3}}});
    const commit='commit refs/heads/main\ncommitter Lab <lab@example.test> 1700000000 +0000\ndata 2\nOK\n';
    git(bare,['fast-import','--quiet'],Buffer.from(`${commit}M 100644 inline ${path}\ndata ${text.length}\n${text}\n\n${commit}D ${path}\n\ndone\n`));
    objects.set('/public/oldeng-team-core-attachments/v1/sha256/'+sha256,Buffer.from('PDF'));finish();
    expect(tree(bare,'main').size).toBe(0);expect(()=>audit.verify()).toThrow(fault==='dangling'?/bad public reference/:/cross-area/);
  });
  it('detects a fabricated deletion, truncated UTF-8, dangling reference, lost event and early request',()=>{
    const ledger=new Ledger(),content=Buffer.from('末尾🛶');
    const original=ledger.record('a','doc',content);
    expect(()=>ledger.deletion(original)).toThrow('false deletion');
    expect(()=>ledger.retire(original,content.subarray(0,-1))).toThrow('byte mismatch');
    const old=ledger.record('a','doc',null,'move-1');ledger.record('a','doc',content);
    const next=ledger.record('a','doc',null,'move-2');
    for(const wrong of [old,{...next,device:'b'},{...next,path:'other'},{...next,confirmation:'move-1'}]){
      expect(()=>ledger.retire(wrong,null)).toThrow('unauthorized generation');
    }
    ledger.retire(next,null);expect(()=>ledger.deletion(next)).toThrow('unauthorized generation');
    const index=Buffer.from(JSON.stringify({entries:{doc:{objectKey:'bad',sha256:digest(content),size:content.length}}}));
    expect(()=>references(index,new Map([['/bad',Buffer.alloc(content.length)]]))).toThrow('bad reference');
    expect(()=>pending({pendingPaths:['other']},'doc')).toThrow('lost pending');
    expect(()=>timeline([5,1005,4004],[0,1000,4000])).toThrow('retry timeline');
    expect(()=>publicTree(new Map([['public.md',Buffer.from('PRIVATE_ONLY_')]]))).toThrow('cross-area');
  });
});

describe('cold device after parent SIGKILL',{timeout:90000},()=>{
  it('kills halfway through replay and again inside cold recovery before the index catches up',async()=>{
    const l=await lab(),{a,b,bare}=l,root=b.root,config=dir+'data.json';
    await a.edit('incoming.md','incoming');await a.sync.syncPublicNotes();const head=oid(bare,'main');
    const paths=['mine-a.md','mine-b.md','mine-c.md','mine-d.md'];
    for(const path of paths)await b.edit(path,'draft '+path);
    const expected=tree(bare,head);for(const path of paths)expected.set(path,Buffer.from('draft '+path));
    let stash:string|undefined;
    for(const [command,n] of [['public',2],['boot',3]] as const){
      await l.processRun('b',command,`write:after:^mine-${n===2?'b':'c'}.md$`);
      const journal=json(root,config).publicSyncTransaction;expect(journal.phase).toBe('restoring');
      stash??=journal.stashOid;expect(journal.stashOid).toBe(stash);expect(tree(root,journal.mergedOid)).toEqual(expected);
      const saved=tree(root,journal.stashOid);
      for(const [i,path] of paths.entries()){
        exact(saved.get(path),expected.get(path)!,path);exact(disk(root,path),i<n?expected.get(path)!:null,path);
      }
      expect(tree(root,':index')).toEqual(tree(bare,head));expect(oid(bare,'main')).toBe(head);
    }
    await l.processRun('b','boot');expect(json(root,config).publicSyncTransaction).toBeUndefined();
    expect(oid(bare,'main')).toBe(head);expect(tree(root,':index')).toEqual(expected);
    for(const path of [...paths,'incoming.md'])exact(disk(root,path),expected.get(path)!,path);
    await (await l.restart('b')).sync.syncPublicNotes();expect(oid(bare,'main^')).toBe(head);expect(tree(bare,'main')).toEqual(expected);
  });
  it('retains the selected undo baseline without a committed map and leaves the next edit pending',async()=>{
    const l=await lab(false),{a,b,dav}=l,file=p+'base.md';
    await a.edit(file,'base');await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();
    await b.edit(file,'mine');await b.edit(p+'other.md','pending');
    await l.processRun('b','undo','remove:after:私人笔记/base.md$');
    expect(disk(b.root,file)).toBeNull();const journal=json(b.root,transaction);
    expect(journal.binding).toBeDefined();expect(journal.committed).toBeUndefined();
    expect(journal.operations.map((op:{path:string})=>op.path)).toEqual(['base.md']);
    l.fault.offline=true;await expect((await l.restart('b')).sync.syncPrivateNotes()).rejects.toThrow(/503/);
    exact(disk(b.root,file),Buffer.from('base'),file);pending(json(b.root,statePath),'other.md');
    l.fault.offline=false;await a.edit(file,'peer');await a.sync.syncPrivateNotes();
    await (await l.restart('b')).sync.syncPrivateNotes();await a.sync.syncPrivateNotes();
    exact(disk(b.root,file),Buffer.from('peer'),file);exact(disk(a.root,p+'other.md'),Buffer.from('pending'),'other');
    expect(dav.history).toHaveLength(3);expect(json(b.root,statePath).pendingPaths).toEqual([]);
  });
  if(nightly)it('resumes after independent kills at conflict and halfway through manual resolution',async()=>{
    const l=await lab(),{a,b,bare}=l,config=dir+'data.json';
    await a.edit('base.md','remote\n');await a.sync.syncPublicNotes();const head=oid(bare,'main');
    await b.edit('base.md','local\n');await l.processRun('b','public','checkpoint:after:^conflict$');
    const journal=json(b.root,config).publicSyncTransaction;expect(journal.phase).toBe('conflict');
    exact(tree(b.root,journal.stashOid).get('base.md'),Buffer.from('local\n'),'stash');
    await l.restart('b');await l.b.sync.syncPublicNotes();expect(oid(bare,'main')).toBe(head);
    expect((await l.b.sync.getConflictEditorSession()).files).toEqual([{path:'base.md',base:'base',local:'local\n',remote:'remote\n'}]);
    await l.processRun('b','resolve','checkpoint:after:^restoring$');
    const restoring=json(b.root,config).publicSyncTransaction;expect(restoring.stashOid).toBe(journal.stashOid);
    const bytes=Buffer.from('local + remote\n');exact(tree(b.root,restoring.mergedOid).get('base.md'),bytes,'resolution');
    await l.processRun('b','boot');await l.restart('b');expect(oid(bare,'main')).toBe(head);
    exact(disk(b.root,'base.md'),bytes,'resolved');expect(json(b.root,config).publicSyncTransaction).toBeUndefined();
    await l.b.sync.syncPublicNotes();await a.sync.syncPublicNotes();expect(oid(bare,'main^')).toBe(head);
    exact(disk(a.root,'base.md'),bytes,'peer');exact(tree(bare,'main').get('base.md'),bytes,'published');
  });
  it('isolates a damaged public checkpoint, retaining exact stash bytes and blocking publication',async()=>{
    const l=await lab(),{a,b,bare,dav}=l,config=dir+'data.json';
    await a.edit('peer.md','peer');await a.sync.syncPublicNotes();const head=oid(bare,'main');
    await b.edit('mine.md','work  \r\n');await b.edit(p+'secret.md','PRIVATE_ONLY_local');
    await l.processRun('b','public','checkpoint:after:^stashed$');const saved=json(b.root,config),journal=saved.publicSyncTransaction;
    const index=disk(b.root,'.git/index');
    for(const [id,error] of [['bad',/事务记录损坏/],['0'.repeat(24),/暂存不存在/]] as const){
      const damaged={...journal,id};writeFileSync(join(b.root,config),JSON.stringify({...saved,publicSyncTransaction:damaged}));
      const d=await l.restart('b',undefined,error);await d.sync.runManual();expect(oid(bare,'main')).toBe(head);
      await d.sync.syncPrivateNotes();expect(dav.history).toHaveLength(1);references(dav.history[0],dav.files);
      expect(json(d.root,config).publicSyncTransaction).toEqual(damaged);exact(disk(d.root,'.git/index'),index,'index');
      exact(tree(d.root,journal.stashOid).get('mine.md'),Buffer.from('work  \r\n'),'stash');
      expect(d.sync.snapshot().areas).toMatchObject({public:{state:'error'},private:{state:'synced'}});
    }
    writeFileSync(join(b.root,config),JSON.stringify(saved));await (await l.restart('b')).sync.syncPublicNotes();
    const remote=tree(bare,'main');publicTree(remote);exact(remote.get('mine.md'),Buffer.from('work  \r\n'),'mine');
  });
  it('keeps reset backups through a mid-swap kill, an offline recovery and a second boot',async()=>{
    const l=await lab(false),{a,b,dav}=l,path=p+annotation,folder=dir+'private-reset-backups/';
    await a.edit(path,note(113));await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();
    await b.edit(path,note(2094));await b.edit(p+'草稿.md','PRIVATE_ONLY_draft');
    await l.processRun('b','reset','remove:after:一本书.md$');
    expect(disk(b.root,path)).toBeNull();const copies=readdirSync(join(b.root,folder));expect(copies).toHaveLength(1);
    const backup=folder+copies[0]+'/';
    const verify=()=>{
      exact(disk(b.root,backup+annotation),Buffer.from(note(2094)),annotation);
      exact(disk(b.root,backup+'草稿.md'),Buffer.from('PRIVATE_ONLY_draft'),'草稿');
    };
    verify();l.fault.offline=true;await l.restart('b');
    await expect(l.b.sync.configurePrivateSync({privateWebdavUrl:dav.url+'other/'})).rejects.toThrow(/未完成/);
    await expect(l.b.sync.syncPrivateNotes()).rejects.toThrow(/503/);verify();
    l.fault.offline=false;await (await l.restart('b')).sync.syncPrivateNotes();verify();
    exact(disk(b.root,path),Buffer.from(note(113)),annotation);expect(disk(b.root,p+'草稿.md')).toBeNull();
    expect(dav.history).toHaveLength(1);expect(json(b.root,statePath).pendingPaths).toEqual([]);
  });
  const refCut='rename:after:^\\.git/refs/team-core/sync/[a-f0-9]{24}$';
  const publicCuts=nightly?['checkpoint:after:^preparing$',refCut,'checkpoint:before:^stashed$','checkpoint:after:^stashed$',
    'checkpoint:after:^integrating$','write:after:^incoming.md$','checkpoint:before:^remote-merged$',
    'checkpoint:after:^remote-merged$','checkpoint:after:^restoring$','checkpoint:after:^restored$','checkpoint:before:^clear$']:
    ['checkpoint:after:^integrating$','checkpoint:after:^restoring$'];
  it.each(publicCuts)('restores the real public stash without publishing at %s',async cut=>{
    const l=await lab(),root=l.b.root,base=oid(root);
    await l.a.edit('incoming.md','incoming\r\n');await l.a.sync.syncPublicNotes();
    const before=oid(l.bare,'main');expect(tree(l.bare,'main').has('incoming.md')).toBe(true);
    await l.b.edit(plugin,'{"phone":true}');await l.b.edit('mine.md','工作中\n');
    await l.processRun('b','public',cut);
    expect(json(root,dir+'data.json').publicSyncTransaction).toBeTruthy();
    if(cut===refCut){
      const txn=json(root,dir+'data.json').publicSyncTransaction;
      expect(txn.phase).toBe('preparing');expect(txn.stashOid).toBeUndefined();
      const ref='refs/team-core/sync/'+txn.id;
      expect(oid(root,ref+'^')).toBe(base);expect(tree(root,ref)).toEqual(tree(root,':index'));
      exact(disk(root,'mine.md'),Buffer.from('工作中\n'),'before ref verification');
    }
    expect(oid(l.bare,'main')).toBe(before);
    await l.processRun('b','boot');
    expect(json(root,dir+'data.json').publicSyncTransaction).toBeUndefined();
    exact(disk(root,'mine.md'),Buffer.from('工作中\n'),'mine');exact(disk(root,plugin),Buffer.from('{"phone":true}'),plugin);
    const integrated=cut!==refCut&&!/preparing|stashed/.test(cut),ref=integrated?before:base;
    expect(oid(root)).toBe(ref);expect(oid(l.bare,'main')).toBe(before);
    exact(disk(root,'incoming.md'),integrated?Buffer.from('incoming\r\n'):null,'incoming');
    const expected=tree(l.bare,ref);expected.set(plugin,Buffer.from('{"phone":true}'));expected.set('mine.md',Buffer.from('工作中\n'));
    expect(tree(root,':index')).toEqual(expected);
    await l.restart('b');await l.b.sync.syncPublicNotes();
    const remote=tree(l.bare,'main');publicTree(remote);
    expect(l.b.prompts).toEqual([]);expect(l.b.changes).toHaveLength(1);
    expect(remote.get('mine.md')?.toString()).toBe('工作中\n');expect(remote.get('incoming.md')?.toString()).toBe('incoming\r\n');
    expect(tree(root,':index')).toEqual(remote);
  });

  const privateCuts=nightly?['write:after:staging/target/','write:after:staging/before/','write:after:staging/journal$',
    'rename:after:transaction.json$','remove:after:私人笔记/00.md$','rename:after:私人笔记/00.md$',
    'checkpoint:before:^private$','rename:after:state.json.previous$','checkpoint:after:^private$','remove:after:transaction.json$']:
    ['remove:after:私人笔记/00.md$','checkpoint:after:^private$'];
  it.each(privateCuts)('recovers private replacement, including an offline restart at %s',async cut=>{
    const l=await lab(false),root=l.b.root,file=p+'00.md';
    await l.a.edit(file,'old');await l.a.sync.syncPrivateNotes();await l.b.sync.syncPrivateNotes();
    await l.b.edit(p+'draft.md','PRIVATE_ONLY_offline');
    await l.a.edit(file,'new');await l.a.sync.syncPrivateNotes();
    await l.processRun('b','private',cut);
    const hadJournal=!!disk(root,transaction);
    if(cut.startsWith('remove:after:私人'))expect(disk(root,file)).toBeNull();
    if(cut.startsWith('checkpoint:after'))expect(json(root,statePath).entries['00.md'].sha256).toBe(digest('new'));
    pending(json(root,cut.includes('.previous')?statePath+'.previous':statePath),'draft.md');
    l.fault.offline=true;await l.restart('b');await expect(l.b.sync.syncPrivateNotes()).rejects.toThrow(/503/);
    expect(disk(root,transaction)).toBeNull();
    if(hadJournal)expect(json(root,statePath).entries['00.md'].sha256).toBe(digest('new'));
    exact(disk(root,p+'draft.md'),Buffer.from('PRIVATE_ONLY_offline'),'draft');
    l.fault.offline=false;await l.a.edit(file,'later');await l.a.sync.syncPrivateNotes();await l.restart('b');await l.b.sync.syncPrivateNotes();
    exact(disk(root,file),Buffer.from('later'),file);expect(json(root,statePath).pendingPaths).toEqual([]);
    for(const index of l.dav.history)references(index,l.dav.files);
  });

  const installs=nightly?['write:after:install$','rename:after:install.backup$','rename:after:^assets/file.pdf$','remove:after:install.backup$']:['rename:after:install.backup$'];
  it.each(installs)('recovers attachment journal twice at %s',async cut=>{
    const l=await lab(false),root=l.b.root,path='assets/file.pdf';await l.b.edit(path,'OLD');
    await l.processRun('b','install',cut);
    const records=()=>readdirSync(join(root,dir,'.downloads')).filter(name=>name.includes('.install'));
    expect(records().some(name=>name.endsWith('.install'))).toBe(true);
    if(cut.startsWith('rename:after:install'))expect(disk(root,path)).toBeNull();
    await l.processRun('b','boot');await l.restart('b');
    expect(records()).toEqual([]);exact(disk(root,path),Buffer.from(cut.includes('^assets')||cut.startsWith('remove:')?'NEW':'OLD'),path);
  });
});
