import {describe,expect,it} from 'vitest';
import {lab} from './sync-lab/lab';
import {incomingBatch} from './sync-lab/accidents';
import {dir,disk,exact,git,json,oid,tree} from './sync-lab/oracle';
import {plugin} from './device-pair';
import {writeControlFile} from '../src/git-metadata';

const config=dir+'data.json',local=Buffer.from('{"local":1}');
describe('G1: pull-first through the coordinator',{timeout:60000},()=>{
  it('preserves an index-only draft if the second rename silently fails after EEXIST',async()=>{
    const l=await lab(),{b,bare}=l,path='.git/index',head=oid(bare,'main');
    const candidate=await b.vault.read(path);
    await b.edit('mine.md','index only');await b.vault.remove('mine.md');
    const old=disk(b.root,path)!;
    exact(tree(b.root,':index').get('mine.md'),Buffer.from('index only'),'precondition');
    b.plan.add({op:'rename',path:/^\.git\/index$/,action:async()=>{throw Object.assign(Error('exists'),{code:'EEXIST'});}})
      .add({op:'rename',path:/^\.git\/index$/,action:'drop'});
    const outcome=await writeControlFile(b.vault,path,candidate).then(()=>null,error=>error);
    b.plan.verify();exact(disk(b.root,path),old,'original index');expect(outcome).toBeInstanceOf(Error);
    await l.restart('b');await l.b.sync.syncPublicNotes();
    exact(tree(b.root,':index').get('mine.md'),Buffer.from('index only'),'recovered');expect(oid(bare,'main')).toBe(head);
  });
  it.each([1,2])('publishes the new draft on direct sync after %i dropped event index install(s)',async times=>{
    const {b,bare}=await lab(),head=oid(bare,'main'),expected=tree(bare,head);
    b.plan.add({op:'rename',path:/^\.git\/index$/,action:'drop',times});
    await b.edit('mine.md','pending');b.plan.verify();expected.set('mine.md',Buffer.from('pending'));
    if(times===2){
      expect(b.notices.join()).toContain('无法记录本地公共修改');
      expect(tree(b.root,':index')).toEqual(tree(bare,head));
    }
    await b.sync.syncPublicNotes();
    expect(tree(bare,'main')).toEqual(expected);expect(oid(bare,'main^')).toBe(head);
    expect(tree(b.root,':index')).toEqual(expected);expect(b.sync.snapshot().areas?.public.state).toBe('synced');
  });
  it.each(['checkpoint','branch','same-size corruption'])('keeps both drafts through a failed %s ref and two cold starts',async target=>{
    const l=await lab(),{a,b,bare}=l,root=b.root,base=oid(root);
    if(target==='checkpoint'){
      await a.edit('incoming.md','peer');await a.sync.syncPublicNotes();
      expect(tree(bare,'main').get('incoming.md')?.toString()).toBe('peer');
    }
    const head=oid(bare,'main'),expected=tree(bare,base),published=l.publications.commits.length;
    const drafts=new Map([['mine.md','独有新增\r\n'],['base.md','独有修改🛶']]);
    for(const [path,text] of drafts){await b.edit(path,text);expected.set(path,Buffer.from(text));}
    function observe(){
      expect(l.publications.commits).toHaveLength(published);
      expect(oid(root)).toBe(base);expect(oid(bare,'main')).toBe(head);
      for(const path of drafts.keys())exact(disk(root,path),expected.get(path)!,path);
      expect(tree(root,':index')).toEqual(expected);
    }
    observe();
    if(target==='same-size corruption')b.plan.add({op:'write',path:/^\.git\/refs\/heads\/\.main\.tc-tmp-.*\.lock$/,action:'flip'});
    else b.plan.add({op:'rename',path:target==='checkpoint'?/^\.git\/refs\/team-core\/sync\/[a-f0-9]{24}$/:/^\.git\/refs\/heads\/main$/,action:'drop'});
    await b.sync.syncPublicNotes();b.plan.verify();observe();
    expect(b.sync.snapshot().areas?.public.state,b.notices.join()).toBe('error');
    for(let pass=0;pass<2;pass++){await l.restart('b');observe();}
    await l.b.sync.syncPublicNotes();expect(l.b.sync.snapshot().areas?.public.state,l.b.notices.join()).toBe('synced');
    if(target==='checkpoint')expected.set('incoming.md',Buffer.from('peer'));
    expect(oid(bare,'main^')).toBe(head);expect(oid(root)).toBe(oid(bare,'main'));
    expect(tree(bare,'main')).toEqual(expected);expect(tree(root,':index')).toEqual(expected);
    for(const [path,bytes] of expected)exact(disk(root,path),bytes,path);
  });
  it.each(['direct','inspect and restart'])('keeps the original checkpoint on a dropped index install, cancels then retries: %s',async mode=>{
    const l=await lab(),{b,bare}=l,base=oid(b.root),{head,paths}=await incomingBatch(l);
    const incoming=tree(bare,head),expected=new Map(incoming);expected.set(plugin,local);
    b.plan.add({op:'checkpoint',path:/^integrating$/,when:'after',action:async()=>{
      b.plan.add({op:'rename',path:/^\.git\/index$/,action:'drop'});
    }});
    await b.sync.syncPublicNotes();b.plan.verify();
    const journal=json(b.root,config).publicSyncTransaction;
    expect(journal).toMatchObject({phase:'integrating',baseOid:base,remoteOid:head});
    expect(oid(b.root)).toBe(base);expect(oid(bare,'main')).toBe(head);
    exact(tree(b.root,journal.stashOid).get(plugin),local,'stash');expect(b.changes).toEqual([]);expect(b.prompts).toEqual([]);
    expect(tree(b.root,':index')).toEqual(tree(bare,base));
    const observe=()=>{
      expect(oid(b.root)).toBe(head);expect(oid(bare,'main')).toBe(head);expect(tree(b.root,':index')).toEqual(expected);
      for(const path of [...paths,plugin])exact(disk(b.root,path),expected.get(path)!,path);
      expect(l.b.prompts).toEqual([]);expect(l.b.changes.at(-1)).toEqual([plugin]);
    };
    let observed=0;
    const atPrompt=async()=>{observe();observed++;};
    b.control.beforeConfirm=atPrompt;await b.sync.syncPublicNotes();expect(observed,b.notices.join()).toBe(1);
    observe();expect(json(b.root,config).publicSyncTransaction).toBeUndefined();
    if(mode!=='direct'){await b.sync.getLocalChangeSnapshot();await l.restart('b');}
    l.b.control.beforeConfirm=atPrompt;l.b.control.accept=true;await l.b.sync.syncPublicNotes();
    expect(observed,l.b.notices.join()).toBe(2);expect(l.b.prompts).toEqual([]);
    expect(git(bare,['rev-list','--parents',head+'..main']).toString().trim()).toBe(`${oid(bare,'main')} ${head}`);
    expect(tree(bare,'main')).toEqual(expected);expect(tree(b.root,':index')).toEqual(expected);
  });

  it.each(['remote-merged','restoring'])('repairs only provably old incoming entries before replay at %s',async phase=>{
    const l=await lab(),{a,b,bare}=l,base=oid(b.root),root=b.root;
    await a.edit('base.md','new');await a.edit('added.md','peer');await a.edit('kept.md','unchanged index');await a.sync.syncPublicNotes();
    const head=oid(bare,'main');await b.edit(plugin,local.toString());
    await l.processRun('b','public',`checkpoint:after:^${phase}$`);expect(oid(root)).toBe(head);
    const journal=json(root,config).publicSyncTransaction;
    const stage=(hash:string)=>git(root,['update-index','--cacheinfo',`100644,${hash},base.md`]);
    git(root,['update-index','--force-remove','added.md']);
    stage(git(root,['hash-object','-w','--stdin'],Buffer.from('unique')).toString().trim());
    const raw=disk(root,'.git/index');await l.restart('b',undefined,/暂存内容已变化/);
    exact(disk(root,'.git/index'),raw,'third version');expect(oid(bare,'main')).toBe(head);
    expect(json(root,config).publicSyncTransaction.stashOid).toBe(journal.stashOid);
    exact(tree(root,journal.stashOid).get(plugin),local,'retained');exact(disk(root,plugin),Buffer.from('{}'),'before replay');
    stage(oid(root,base+':base.md'));
    // Observe immediately after replay, before refreshState can repair the index.
    await l.processRun('b','boot','checkpoint:after:^restored$');
    const expected=tree(bare,head);expected.set(plugin,local);expect(tree(root,':index')).toEqual(expected);
    for(const path of ['base.md','added.md','kept.md',plugin])exact(disk(root,path),expected.get(path)!,path);
    await l.restart('b');expect(oid(bare,'main')).toBe(head);expect(json(root,config).publicSyncTransaction).toBeUndefined();
  });
});
