import {describe,it,expect,vi} from 'vitest';
import {join} from 'node:path';
import {DOMParser} from 'linkedom';
import {GitRepository} from '../src/git';
import {FileAuthorService} from '../src/file-authors';
import {logger} from './sync-fixtures';
import {writeFileSync,utimesSync,renameSync} from 'node:fs';
import {lab} from './sync-lab/lab';
import {gate} from './sync-lab/faults';
import {digest,disk,exact,dir,json,oid,pending,publicTree,statePath,tree,git} from './sync-lab/oracle';
import {plugin,privateRoot as p} from './device-pair';

describe('Git confirmation, index recovery and joint command boundaries',{timeout:60000},()=>{
  it('attributes local create and private publication, never delayed clone, pull or restore events',async()=>{
    const {a,b}=await lab();
    b.config.authorDisplayMappings={[b.config.gitUsername]:'本机作者'};
    const created=async(path:string)=>{b.sync.markFileCreated(b.app.vault.getFileByPath(path)!);await b.sync.awaitStaging();};
    await created('base.md');
    expect(disk(b.root,'base.md')?.toString()).toBe('base');
    await a.edit('peer.md','unclaimed');await a.sync.syncPublicNotes();await b.sync.syncPublicNotes();
    await created('peer.md');expect(disk(b.root,'peer.md')?.toString()).toBe('unclaimed');
    await b.sync['createVault']().write('restore.md',new TextEncoder().encode('saved').buffer);
    await created('restore.md');expect(disk(b.root,'restore.md')?.toString()).toBe('saved');
    for(const command of ['public-import','public-sync','public-reset','resolve','recover','public-undo'] as const){
      const path=command+'.md';
      writeFileSync(join(b.root,path),'unclaimed');
      await b.sync['runCommand'](command,async(id,settle)=>{
        if(command==='public-sync'){
          b.sync['machine'].advance(id,'pulling');
          settle('deferred');
        }
        b.sync.markFileCreated(b.app.vault.getFileByPath(path)!);
      });
      await b.sync.awaitStaging();
      expect(disk(b.root,path)?.toString()).toBe('unclaimed');
    }
    writeFileSync(join(b.root,'new.md'),'---\ntags: [one]\n---\nbody');await created('new.md');
    expect(disk(b.root,'new.md')?.toString()).toBe('---\ntags: [one]\nauthors: ["本机作者"]\n---\nbody');
    await b.edit(p+'draft.md','draft');await b.move(p+'draft.md','published.md');
    expect(disk(b.root,'published.md')?.toString()).toBe('---\nauthors: ["本机作者"]\n---\ndraft');
    const signed='---\nauthors: ["原作者"]\n---\ntext';
    await b.edit(p+'signed.md',signed);await b.move(p+'signed.md','signed.md');
    expect(disk(b.root,'signed.md')?.toString()).toBe(signed);
  });
  it('isolates a clean author migration and leaves unrelated changes untouched on refusal',async()=>{
    const {a,bare}=await lab(),repo=new GitRepository(a.vault,a.config,logger,'.obsidian');
    const service=new FileAuthorService(a.vault,repo,undefined,undefined,a.app.vault);
    const path='.team/file-authors.json';
    await a.edit(path,JSON.stringify({version:1,files:{'base.md':['alice']}}));
    await expect(a.sync.migrateNoteAuthors(service)).rejects.toThrow(/请先同步/);
    expect(disk(a.root,'base.md')?.toString()).toBe('base');
    await a.sync.syncPublicNotes();const before=oid(bare,'main');
    await a.sync.migrateNoteAuthors(service);
    expect(oid(bare,'main')).toBe(before);expect(oid(a.root,'HEAD^')).toBe(before);
    expect(git(a.root,['log','-1','--format=%s']).toString().trim()).toBe('Migrate file authors to frontmatter');
    expect(tree(a.root,'HEAD').has(path)).toBe(false);
    expect(disk(a.root,'base.md')?.toString()).toContain('authors: ["alice"]');
    await a.sync.syncPublicNotes();expect(oid(bare,'main')).toBe(oid(a.root));
  });
  it('does not download or restart the publisher after an upgrade with forced config',async()=>{
    const {a,dav}=await lab(),root=plugin.slice(0,-'data.json'.length);
    Object.assign(a.config,{attachmentStorageProvider:'webdav',attachmentWebdavUrl:dav.url});
    await a.edit(root+'main.js','//calendar');
    await a.edit(root+'manifest.json',JSON.stringify({id:'calendar',name:'Calendar',version:'1.0.0'}));
    await a.sync.migrateSharedPluginsToV2();await a.sync.syncPublicNotes();
    const restart=vi.spyOn(a.sync['callbacks'],'onRestartRequired');
    await a.edit(root+'main.js','//new calendar');
    await a.sync.publishSharedPluginV2('calendar',{enabled:false,forceConfigOverride:true});
    const start=dav.requests.length;
    await a.edit(plugin,'{"changed":true}');
    await a.sync.syncPublicNotes();
    expect(a.sync.snapshot().areas.public.state).not.toMatch(/error|conflict/);
    expect(dav.requests.slice(start).filter(r=>r.method==='GET'&&r.path.includes('shared-plugins'))).toEqual([]);
    expect(json(a.root,plugin)).toEqual({changed:true});expect(restart).not.toHaveBeenCalled();
  });
  it.each([true,false])('upgrades two V1 checkouts without losing offline preferences (staged: %s)',async staged=>{
    const {a,b,bare,dav,account}=await lab();
    const root=plugin.slice(0,-'data.json'.length);
    for(const d of [a,b])Object.assign(d.config,{attachmentStorageProvider:'webdav',attachmentWebdavUrl:dav.url});
    await a.edit(root+'main.js','//calendar');
    await a.edit(root+'manifest.json',JSON.stringify({id:'calendar',name:'Calendar',version:'1.0.0'}));
    await a.sync.migrateSharedPluginsToV2();
    await expect(a.sync.syncSharedPluginsV2Now()).rejects.toThrow(/请先同步/);
    await a.sync.syncPublicNotes();
    const published=oid(bare,'main');
    expect(tree(bare,published).has(plugin)).toBe(false);
    account!.admin=false;
    const start=dav.requests.length;
    writeFileSync(join(b.root,plugin),'{"offline":true}');
    if(staged) await new GitRepository(b.vault,b.config,logger,'.obsidian').stageSharedPluginWorktreeChanges();
    await b.sync.syncPublicNotes();
    expect(b.sync.snapshot().areas.public.state).not.toMatch(/error|conflict/);
    expect(oid(b.root)).toBe(published);
    expect(tree(b.root,':index')).toEqual(tree(bare,published));
    expect(json(b.root,plugin)).toEqual({offline:true});
    expect(disk(b.root,root+'main.js')?.toString()).toBe('//calendar');
    expect(oid(bare,'main')).toBe(published);
    expect(dav.requests.slice(start).every(req=>req.method==='GET')).toBe(true);
  });
  it.each(['delete','rename'])('reverse G2: direct sync cannot resurrect a peer %s from a stale index',async action=>{
    const {a,b,bare}=await lab(),old=disk(b.root,'.git/index')!;
    if(action==='delete')await a.edit('base.md',null);else await a.move('base.md','renamed.md');
    await a.sync.syncPublicNotes();await b.sync.syncPublicNotes();
    const remote=oid(bare,'main'),expected=tree(bare,remote);
    expect(oid(b.root)).toBe(remote);expect(disk(b.root,'base.md')).toBeNull();expect(expected.has('base.md')).toBe(false);
    writeFileSync(join(b.root,'.git/index'),old);expect(tree(b.root,':index').has('base.md')).toBe(true);
    await b.sync.syncPublicNotes();
    expect(tree(bare,'main')).toEqual(expected);expect(oid(bare,'main')).toBe(remote);
    expect(tree(b.root,':index')).toEqual(expected);expect(disk(b.root,'base.md')).toBeNull();
    if(action==='rename')exact(disk(b.root,'renamed.md'),Buffer.from('base'),'new name');
    if(action==='delete'){
      writeFileSync(join(b.root,'.git/index'),old);writeFileSync(join(b.root,'base.md'),'rebuilt');
    }else await b.edit('base.md','rebuilt');
    await b.sync.syncPublicNotes();expected.set('base.md',Buffer.from('rebuilt'));
    expect(tree(bare,'main')).toEqual(expected);expect(oid(bare,'main^')).toBe(remote);
  });
  it('reverse G2: retains an index-only addition and stops both direct commit and public sync',async()=>{
    const l=await lab(),{b,bare}=l,head=oid(bare,'main'),repo=new GitRepository(b.vault,b.config,logger,'.obsidian');
    await b.edit('draft.md','only staged');await b.vault.remove('draft.md');
    await expect(repo.commitStaged('must stop')).rejects.toThrow(/暂存.*draft.md/);
    await b.sync.syncPublicNotes();expect(b.notices.join()).toMatch(/暂存.*draft.md/);
    expect(oid(b.root)).toBe(head);expect(oid(bare,'main')).toBe(head);
    for(let pass=0;pass<3;pass++){
      if(pass)await l.restart('b');const staged=tree(b.root,':index');
      exact(staged.get('draft.md'),Buffer.from('only staged'),'index-only');expect(disk(b.root,'draft.md')).toBeNull();
      expect(oid(bare,'main')).toBe(head);
      expect(l.b.sync.snapshot().areas?.public.state).toBe('error');
    }
  });
  it.each(['base.md',plugin])('keeps an index-only modification when %s vanishes without a delete event',async path=>{
    const l=await lab(),{b,bare}=l,head=oid(bare,'main');
    await b.edit(path,'only staged');
    if(path===plugin)await new GitRepository(b.vault,b.config,logger,'.obsidian').stageSharedPluginWorktreeChanges();
    exact(tree(b.root,':index').get(path),Buffer.from('only staged'),'before cold boot');await b.vault.remove(path);
    for(let pass=0;pass<2;pass++){
      const d=await l.restart('b');await d.sync.syncPublicNotes();
      exact(tree(d.root,':index').get(path),Buffer.from('only staged'),'tracked index-only');
      expect(disk(d.root,path)).toBeNull();expect(oid(d.root)).toBe(head);expect(oid(bare,'main')).toBe(head);
      expect(d.sync.snapshot().areas?.public.state).toBe('error');expect(d.notices.join()).toContain(path);
    }
    if(path==='base.md'){
      await l.b.edit(path,'only staged');await l.b.edit(path,null);await l.b.sync.syncPublicNotes();
      const expected=tree(bare,head);expected.delete(path);expect(tree(bare,'main')).toEqual(expected);
    }
  });
  it('does not publish a historical modification over peer and unseen disk edits or use another path as proof',async()=>{
    const {a,b,bare,publications}=await lab(),old=disk(b.root,'.git/index')!;
    await a.edit('base.md','v2');await a.sync.syncPublicNotes();await b.sync.syncPublicNotes();const peer=oid(bare,'main');
    expect(oid(b.root)).toBe(peer);writeFileSync(join(b.root,'.git/index'),old);writeFileSync(join(b.root,'base.md'),'v3');
    const n=publications.commits.length;await b.sync.syncPublicNotes();
    expect(publications.commits.slice(n).map(c=>c.blobs.get('base.md')?.toString())).toEqual(['v3']);
    exact(disk(b.root,'base.md'),Buffer.from('v3'),'newest');expect(oid(bare,'main^')).toBe(peer);
    const head=oid(bare,'main');await b.edit('other.md','base');await b.vault.remove('other.md');
    await b.sync.syncPublicNotes();expect(b.notices.join()).toMatch(/暂存.*other.md/);
    exact(tree(b.root,':index').get('other.md'),Buffer.from('base'),'unrelated history');expect(oid(bare,'main')).toBe(head);
  });
  it('limits stale-blob proof to 32 commits including HEAD and rejects an unreviewed replacement on direct commit',async()=>{
    const {b}=await lab(false),root=b.root;
    git(root,['init','--initial-branch=main']);
    const commits=Array.from({length:33},(_,i)=>{
      const data=String(i).padStart(2,'0');
      return `commit refs/heads/main\ncommitter Lab <lab@example.test> ${1700000000+i} +0000\ndata 2\n${data}\nM 100644 inline inside.md\ndata 2\n${data}\nM 100644 inline outside.md\ndata 2\n${data}\n\n`;
    });
    git(root,['fast-import','--quiet'],Buffer.from(commits.join('')+'done\n'));
    git(root,['read-tree','HEAD']);
    for(const [path,n] of [['inside.md',31],['outside.md',32]] as const){
      writeFileSync(join(root,path),'32');git(root,['update-index','--cacheinfo',`100644,${oid(root,`HEAD~${n}:${path}`)},${path}`]);
    }
    const repo=new GitRepository(b.vault,b.config,logger,'.obsidian');
    await repo.listPublicStagedChanges(true);const stage=tree(root,':index');
    exact(stage.get('inside.md'),Buffer.from('32'),'inside');exact(stage.get('outside.md'),Buffer.from('00'),'outside');
    const before=oid(root);git(root,['update-index','--force-remove','inside.md']);writeFileSync(join(root,'inside.md'),'unreviewed');
    await expect(repo.commitStaged('direct')).rejects.toThrow(/不一致/);expect(oid(root)).toBe(before);
    await repo.listPublicStagedChanges(true);exact(tree(root,':index').get('inside.md'),Buffer.from('unreviewed'),'restaged');
  });
  it('keeps personal enablement local when applying remote plugin state and replaying a config edit',async()=>{
    const {a,b,bare}=await lab(),enabled='.obsidian/community-plugins.json',shared='.team/shared-plugins.json';
    await a.edit(enabled,'["calendar","team-core"]');await a.edit('base.md','peer');await a.sync.syncPublicNotes();
    expect(a.changes.flat()).toContain(shared);const head=oid(bare,'main');
    await b.edit(enabled,'["team-core","personal"]');await b.edit(plugin,'{"edit":1}');
    b.control.accept=false;await b.sync.runManual();expect(b.changes).toEqual([[plugin]]);expect(b.prompts).toEqual([]);
    expect(oid(bare,'main')).toBe(head);expect(json(b.root,enabled)).toEqual(['team-core','personal','calendar']);
    b.sync.markFileChanged(b.app.vault.getFileByPath('base.md')!);await b.sync.awaitStaging();
    b.control.accept=true;await b.sync.syncPublicNotes();const remote=tree(bare,'main');
    expect(oid(bare,'main^')).toBe(head);expect(remote.has(enabled)).toBe(false);expect(JSON.parse(remote.get(shared)!.toString()).enabled).toEqual(['calendar']);
    const expected=tree(bare,head);expected.set(plugin,Buffer.from('{"edit":1}'));expect(remote).toEqual(expected);
    await b.edit(enabled,'["team-core","personal"]');await b.edit(plugin,'{"edit":2}');b.control.accept=false;
    await b.sync.syncPublicNotes();expect(b.changes.at(-1)?.sort()).toEqual([plugin,shared].sort());expect(tree(bare,'main')).toEqual(remote);
    b.control.accept=true;await b.sync.syncPublicNotes();expect(JSON.parse(tree(bare,'main').get(shared)!.toString()).enabled).toEqual([]);
  });
  it('retires old moves after an authorized replacement while preserving private and local files',async()=>{
    const {b,bare,dav}=await lab();await b.move('base.md','new.md');await b.edit(p+'mine.md','local');
    await b.edit('.obsidian/app.json','{}');await b.vault.write('.trash/removed.md',new TextEncoder().encode('trash').buffer);
    expect(b.config.pendingPublicMoves).toHaveLength(1);await b.sync.resetPublicNotes();
    for(const [path,text] of [[p+'mine.md','local'],['.obsidian/app.json','{}'],['.trash/removed.md','trash'],['base.md','base']])exact(disk(b.root,path),Buffer.from(text),path);
    expect(disk(b.root,'new.md')).toBeNull();expect(json(b.root,dir+'data.json').pendingPublicMoves).toEqual([]);
    pending(json(b.root,statePath),'mine.md');expect(dav.history).toEqual([]);expect(tree(b.root,':index')).toEqual(tree(bare,'main'));
  });
  it('gates public clear on role and branch removal before deleting only managed objects',async()=>{
    const {a,bare,account,dav}=await lab(),head=oid(bare,'main');
    const root='/public/oldeng-team-core-attachments/v1/sha256/',managed=root+digest('managed');
    dav.files.set(managed,Buffer.from('managed'));dav.files.set(root+'other',Buffer.from('other'));
    await a.edit(p+'keep.md','PRIVATE_ONLY_keep');await a.sync.syncPrivateNotes();
    const seen:string[]=[];dav.fault.onDelete=()=>seen.push(git(bare,['branch','--list','main']).toString());
    account!.admin=false;await expect(a.sync.clearRemoteData()).rejects.toThrow(/管理员/);expect(oid(bare,'main')).toBe(head);
    account!.admin=true;vi.stubGlobal('DOMParser',DOMParser);
    try{
      git(bare,['config','receive.denyDeleteCurrent','ignore']);
      git(bare,['config','receive.denyDeletes','true']);await expect(a.sync.clearRemoteData()).rejects.toThrow();
      expect(seen).toEqual([]);expect(oid(bare,'main')).toBe(head);expect(dav.files.has(managed)).toBe(true);
      git(bare,['config','receive.denyDeletes','false']);await expect(a.sync.clearRemoteData()).resolves.toMatchObject({deletedGitBranch:true,deletedS3Objects:1});
      expect(seen).toEqual(['']);expect(dav.files.has(managed)).toBe(false);expect(dav.files.has(root+'other')).toBe(true);
      exact(disk(a.root,p+'keep.md'),Buffer.from('PRIVATE_ONLY_keep'),'keep');expect(dav.history).toHaveLength(1);
    }finally{vi.unstubAllGlobals();}
  });
  it.each([true,false])('yields the startup poll to a queued manual sync (manual first: %s)',async manualFirst=>{
    const {b,bare}=await lab();b.sync.stop();
    const blocked=gate(),stage=vi.spyOn(GitRepository.prototype,'stageSharedPluginWorktreeChanges');
    const fingerprint=vi.spyOn(GitRepository.prototype,'sharedPluginWorktreeFingerprint');
    try{
      b.plan.add({op:'read',path:/^\.gitignore$/,action:blocked.pause});
      const inspection=b.sync.refreshState();await blocked.entered;
      writeFileSync(join(b.root,plugin),'{"queued":1}');
      if(!manualFirst)b.sync.start();
      const request=b.sync.runManual();
      if(manualFirst)b.sync.start();
      blocked.release();await inspection;await request;await b.sync['queue'].idle;
      b.plan.verify();expect(fingerprint).not.toHaveBeenCalled();expect(stage).toHaveBeenCalledOnce();
      expect(b.changes).toEqual([[plugin]]);expect(tree(bare,'main').get(plugin)?.toString()).toBe('{"queued":1}');
    }finally{blocked.release();b.sync.stop();stage.mockRestore();fingerprint.mockRestore();}
  });
  it('retains a full first poll after a manual request fails before staging',async()=>{
    const {b,bare}=await lab();b.sync.stop();
    const stage=vi.spyOn(GitRepository.prototype,'stageSharedPluginWorktreeChanges');
    try{
      b.config.publicSyncTransactionInvalid=true;
      const request=b.sync.runManual();b.sync.start();await request;
      expect(b.sync.snapshot().state).toBe('error');expect(stage).not.toHaveBeenCalled();
      delete b.config.publicSyncTransactionInvalid;
      writeFileSync(join(b.root,plugin),'[]');
      await b.sync['pollSharedPluginChanges'](false,b.sync['sharedPluginPollGeneration']);
      expect(stage).toHaveBeenCalledOnce();expect(tree(b.root,':index').get(plugin)?.toString()).toBe('[]');
      expect(tree(bare,'main').get(plugin)?.toString()).toBe('{}');
    }finally{b.sync.stop();stage.mockRestore();}
  });
  it('reports actual preparation and inspection stages on a cold restart',async()=>{
    const l=await lab(),debug=vi.spyOn(logger,'debug');
    try{
      await l.restart('b');
      const ms=expect.any(Number);
      expect(debug).toHaveBeenCalledWith('Synchronization timings',{operation:'prepareVault',totalMs:ms,
        stagesMs:expect.objectContaining({recoverInstalls:ms,restoreMarkers:ms,readingRecords:ms,gitHooks:ms})});
      expect(debug).toHaveBeenCalledWith('Synchronization timings',{operation:'inspectPublicState',totalMs:ms,
        stagesMs:expect.objectContaining({recoverManagedWorktree:ms,attachmentCheck:ms,stagedCheck:ms})});
    }finally{debug.mockRestore();}
  });
  it('observes a no-event same-size plugin rewrite on poll 20, checks at 800 ms and waits for 60 seconds of quiet',async()=>{
    const {b,bare}=await lab(),head=oid(bare,'main');b.sync.stop();
    const config=join(b.root,plugin),stamp=new Date('2025-01-01T00:00:00Z');utimesSync(config,stamp,stamp);
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','setInterval','clearInterval']});
    const timers=b.sync as unknown as {pollSharedPluginChanges(force:boolean,generation:number):Promise<void>;recheckLocalChanges(generation:number):Promise<void>};
    const poll=vi.spyOn(timers,'pollSharedPluginChanges'),check=vi.spyOn(timers,'recheckLocalChanges'),auto=vi.spyOn(b.sync,'flushDebounce');
    try{
      b.sync.start();await poll.mock.results[0].value;writeFileSync(config,'[]');utimesSync(config,stamp,stamp);
      await vi.advanceTimersByTimeAsync(14999);expect(poll).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1+17*15000);await Promise.all(poll.mock.results.map(r=>r.value));
      expect(poll).toHaveBeenCalledTimes(19);expect(tree(b.root,':index').get(plugin)?.toString()).toBe('{}');
      await vi.advanceTimersByTimeAsync(15000);await poll.mock.results[19].value;
      expect(tree(b.root,':index').get(plugin)?.toString()).toBe('[]');expect(oid(bare,'main')).toBe(head);
      await vi.advanceTimersByTimeAsync(799);expect(check).not.toHaveBeenCalled();await vi.advanceTimersByTimeAsync(1);await check.mock.results[0].value;
      expect(auto).not.toHaveBeenCalled();b.config.autoSync=true;b.sync.start();await poll.mock.results[20].value;
      await vi.advanceTimersByTimeAsync(1000);await b.edit('base.md','reset clock');
      await vi.advanceTimersByTimeAsync(59999);expect(auto).not.toHaveBeenCalled();await Promise.all(poll.mock.results.map(r=>r.value));
      await vi.advanceTimersByTimeAsync(1);expect(auto).toHaveBeenCalledOnce();await auto.mock.results[0].value;
      expect(tree(bare,'main').get('base.md')?.toString()).toBe('reset clock');
    }finally{b.sync.stop();vi.restoreAllMocks();vi.useRealTimers();}
  });
  it('preserves a unique staged version across index backup recovery and refuses locked rebuilds',async()=>{
    const {b,bare}=await lab(),head=oid(bare,'main');await b.edit('base.md','only staged');
    const index=join(b.root,'.git/index');writeFileSync(join(b.root,'base.md'),'base');
    renameSync(index,join(b.root,'.git/.index.tc-backup.lock'));
    await b.sync.getLocalChangeSnapshot();exact(tree(b.root,':index').get('base.md'),Buffer.from('only staged'),'stage');
    const saved=disk(b.root,'.git/index')!;writeFileSync(index,'');writeFileSync(index+'.lock','external');
    await b.sync.syncPublicNotes();expect(oid(bare,'main')).toBe(head);expect(disk(b.root,'.git/index')?.length).toBe(0);
    expect(disk(b.root,'.git/index.lock')?.toString()).toBe('external');await b.vault.remove('.git/index.lock');
    writeFileSync(index,saved);await b.edit('base.md','base');await b.vault.remove('.git/index');await b.sync.syncPublicNotes();
    expect(tree(b.root,':index')).toEqual(tree(bare,'main'));expect(b.prompts).toEqual([]);
  });
  it('separates four deletes, a chained move and config removal; refuses stale selections and allows partial undo',async()=>{
    const {b,bare}=await lab();const paths=['a.md','b.md','c.md','d.md'];
    for(const file of paths)await b.edit(file,file);await b.sync.syncPublicNotes();const head=oid(bare,'main');
    await b.move('base.md','middle.md');await b.move('middle.md','end.md');
    for(const file of paths)await b.edit(file,null);
    b.control.accept=false;await b.sync.syncPublicNotes();expect(oid(bare,'main')).toBe(head);
    expect(b.prompts[0]).toMatchObject({moves:[{from:'base.md',to:'end.md'}],knowledgePaths:paths});
    b.control.accept=true;b.control.restorePaths=['board.md'];await b.sync.syncPublicNotes();expect(oid(bare,'main')).toBe(head);
    expect(b.notices.join()).toContain('超出');b.control.restorePaths=['a.md'];await b.sync.syncPublicNotes();
    const remote=tree(bare,'main');expect(remote.get('a.md')?.toString()).toBe('a.md');for(const file of paths.slice(1))expect(remote.has(file)).toBe(false);
    expect(remote.get('end.md')?.toString()).toBe('base');expect(remote.has('base.md')).toBe(false);
    await b.edit(plugin,null);b.control.restorePaths=[];b.control.accept=false;await b.sync.syncPublicNotes();
    expect(b.prompts.at(-1)?.configurationPaths).toContain(plugin);expect(tree(bare,'main')).toEqual(remote);
  });
  it('blocks joint execution on cancellation, busy bridge and revoked follow; never upgrades public-only',async()=>{
    const {a,b,bare,dav}=await lab();await b.edit(p+'draft.md','PRIVATE_ONLY_draft');await b.edit(plugin,'{"phone":1}');
    Object.assign(b.config,{aiBridgeAllowWrite:true,aiBridgeAllowPrivateNotes:true});
    const stop=gate();b.control.accept=false;b.control.beforeConfirm=stop.pause;
    const first=b.sync.runManual();await stop.entered;
    try{
      expect(await b.sync.runBridgeSync('both')).toBe('confirmation_required');
      await a.edit('base.md','other');await a.sync.syncPublicNotes();await b.edit(plugin,'{"phone":2}');
    }finally{stop.release();}
    await first;expect(dav.history).toEqual([]);expect(tree(bare,'main').get(plugin)?.toString()).toBe('{}');
    b.control.beforeConfirm=async()=>{b.config.privateSyncWithTeam=false;};b.control.accept=true;
    await b.sync.runManual();expect(dav.history).toEqual([]);expect(b.notices.join()).toContain('授权');
    await b.sync.runBridgeSync('public');expect(dav.history).toEqual([]);const remote=tree(bare,'main');publicTree(remote);
    expect(remote.get(plugin)?.toString()).toBe('{"phone":2}');expect(remote.get('base.md')?.toString()).toBe('other');
    await b.sync.runBridgeSync('both');expect(dav.history).toHaveLength(1);expect(json(b.root,statePath).pendingPaths).toEqual([]);
  });
  it('keeps local edits and both roots through import, reset and clear preflight; quarantines broken private state across two upgrades',async()=>{
    const l=await lab(),{b,bare}=l;await b.edit('base.md','new');await b.edit(p+'mine.md','PRIVATE_ONLY_local');
    const head=oid(bare,'main'),target={...b.config,gitUrl:b.config.gitUrl+'changed'};
    await expect(b.sync.cloneRemote()).rejects.toThrow(/已有/);await expect(b.sync.resetPublicNotes(target)).rejects.toThrow(/变化/);
    await expect(b.sync.clearRemoteData(target)).rejects.toThrow(/变化/);expect(oid(bare,'main')).toBe(head);
    const data=dir+'data.json';await b.storage.settings.update({privateSyncState:{version:1,entries:{}},readingProgress:{'old.epub':{ratio:0.1,spineIndex:0,updatedAt:1}}});
    writeFileSync(join(b.root,statePath),'{');
    for(let i=0;i<2;i++){
      const d=await l.restart('b');expect(d.config.privateSyncState.unavailable).toBe(true);expect(d.config.privateSyncEnabled).toBe(false);
      exact(disk(d.root,statePath),Buffer.from('{'),statePath);expect(json(d.root,data).privateSyncState).toBeDefined();
      exact(disk(d.root,p+'mine.md'),Buffer.from('PRIVATE_ONLY_local'),'mine');
    }
    await l.b.sync.syncPublicNotes();const remote=tree(bare,'main');publicTree(remote);expect(digest(remote.get('base.md')!)).toBe(digest('new'));
    expect(git(bare,['rev-list','--count',head+'..main']).toString().trim()).toBe('1');
  });
});
