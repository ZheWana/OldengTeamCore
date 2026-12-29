import {it,expect,describe} from 'vitest';
import git from 'isomorphic-git';
import fs from 'node:fs';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {GitRepository} from '../src/git';
import {logger} from './sync-fixtures';
import {lab} from './sync-lab/lab';
import {digest,disk,exact,publicTree,tree,json,pending,statePath,dir,indexOfDav,oid,ledgerEntries as entries} from './sync-lab/oracle';
import {emptyLedger,ledgerDocument,ledgerName,ledgerPath} from '../src/reading-markdown';
import {board,privateRoot as p} from './device-pair';
import {FaultPlan,gate} from './sync-lab/faults';
import {annotation,note} from './sync-lab/accidents';

const pdf='assets/mixed.pdf',hashPath='阅读记录/'+digest(pdf).slice(0,24)+'.md';
const legacy=(page:number,time:number,minutes:number,card=false)=>`---\n${card?`type: book\nebook: "[[${pdf}]]"`:`type: reading-record\nreading_source: "${pdf}"`}\nreading_progress: 0.4\nreading_position: ${page}\nreading_count: 10\nreading_updated: ${time}\nreading_minutes: ${minutes}\n---\n`;

describe('Markdown on two real disks',{timeout:45000},()=>{
  it('normalizes bare and short ebook bindings together with an open reading session',async()=>{
    const {a}=await lab(),target=`assets/tc-sha256-${digest('PDF')}.pdf`;
    const changes:string[]=[];a.reading.onEbookRename(map=>{if(map.has(pdf))changes.push(map.get(pdf)!);});
    await a.edit(pdf,'PDF');
    await a.edit('book/a.md',`---\ntype: book\nebook: ${pdf} # keep\n---\nebook: ${pdf}\n`);
    await a.edit('book/b.md','---\ntype: book\nebook: "[[mixed.pdf]]"\n---\n[[mixed.pdf|PDF]]\n');
    await a.sync.syncPublicNotes();
    expect(disk(a.root,'book/a.md')?.toString(),a.notices.join()).toBe(`---\ntype: book\nebook: ${target} # keep\n---\nebook: ${pdf}\n`);
    expect(disk(a.root,'book/b.md')?.toString()).toContain(`ebook: "[[${target}]]"\n---\n[[../${target}|PDF]]`);
    expect(changes).toEqual([target]);expect(disk(a.root,ledgerPath)).toBeNull();
  });
  it('protects a unique legacy card migrated at the final local ledger deletion boundary',async()=>{
    const l=await lab(false),{a,b}=l,card=p+'书库/乙.md';
    await a.reading.markdown!.save('甲.epub',undefined,undefined,1);await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();
    await b.edit(ledgerPath,null);await b.sync.syncPrivateNotes();
    const pause=gate();a.plan.add({op:'remove',path:/^私人笔记\/阅读记录\.md$/,action:pause.pause});
    const sync=a.sync.syncPrivateNotes();await pause.entered;
    const order:string[]=[];
    a.plan.add({op:'remove',path:/^私人笔记\/阅读记录\.md$/,when:'after',action:async()=>{order.push('deleted');}});
    a.plan.add({op:'write',path:/^私人笔记\/阅读记录\.md$/,action:async()=>{order.push('migrated');}});
    let migration:Promise<void>;
    try{
      await a.edit(card,legacy(4,30,12,true));
      migration=a.reading.markdown!.migrate(pdf,card);
    }finally{pause.release();}
    await Promise.all([sync,migration]);a.plan.verify();expect(order).toEqual(['deleted','migrated']);
    expect(indexOfDav(l.dav.files)[ledgerName].deletedAt).toBeGreaterThan(0);
    for(let i=0;i<2;i++){
      await l.restart('a');
      expect(entries(disk(a.root,ledgerPath)!)).toEqual({[pdf]:expect.objectContaining({page:4,updatedAt:30,minutes:12})});
      expect(disk(a.root,card)!.toString()).not.toContain('reading_minutes');
    }
  });
  it('refreshes retirement dependencies after a migration races a 412 and a peer deletion',async()=>{
    const l=await lab(false),{a,b}=l,card='书库/乙.md';
    await a.reading.markdown!.save('甲.epub',undefined,undefined,1);await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();
    await a.reading.markdown!.save('甲.epub',undefined,undefined,1);await a.edit(p+card,legacy(4,30,12,true));
    const stop=gate();l.fault.beforeIndex=stop.pause;const run=a.sync.syncPrivateNotes();await stop.entered;
    try{
      await a.reading.markdown!.migrate(pdf,p+card);
      expect(disk(a.root,p+card)!.toString()).not.toContain('reading_minutes');
      await b.edit(ledgerPath,null);await b.sync.syncPrivateNotes();
    }finally{stop.release();}
    await run;
    for(let i=0;i<3;i++){
      if(i){await l.restart('a');await l.a.sync.syncPrivateNotes();}
      const index=indexOfDav(l.dav.files);
      expect(index[ledgerName].deletedAt).toBeGreaterThan(0);expect(index[card]).toBeUndefined();
      expect(entries(disk(a.root,ledgerPath)!)[pdf]).toMatchObject({page:4,updatedAt:30,minutes:12});
      for(const path of [ledgerName,card])pending(json(a.root,statePath),path);
    }
  });
  it.each(['local','card','hash'])('protects unpublished %s migration across a peer ledger deletion and two restarts',async mode=>{
    const l=await lab(false);
    await l.a.reading.markdown!.save('甲.epub',undefined,undefined,1);await l.a.sync.syncPrivateNotes();await l.b.sync.syncPrivateNotes();
    if(mode==='local')await l.a.storage.state.update({readingProgress:{[pdf]:{page:4,pageCount:10,ratio:.4,updatedAt:30}}});
    else await l.a.edit(p+(mode==='card'?'书库/旧.md':hashPath),legacy(4,30,12,mode==='card'));
    await l.restart('a');const migrated=disk(l.a.root,ledgerPath)!;expect(entries(migrated)[pdf].page).toBe(4);
    await l.b.edit(ledgerPath,null);await l.b.sync.syncPrivateNotes();
    for(let i=0;i<3;i++){
      if(i)await l.restart('a');await l.a.sync.syncPrivateNotes();
      expect(indexOfDav(l.dav.files)[ledgerName].deletedAt).toBeGreaterThan(0);
      exact(disk(l.a.root,ledgerPath),migrated,ledgerPath);pending(json(l.a.root,statePath),ledgerName);
      expect(l.a.notices.join()).toContain(ledgerName);
    }
  });
  describe.each(['zero','short','flip'] as const)('quarantines %s writes across cold starts',action=>{
    it.each(['turn','ledger','card'])('keeps both copies and blocks publication: %s',async kind=>{
      const l=await lab(false),card=p+'书库/旧.md',raw=legacy(4,30,12,true)+'原卡哨兵  \r\n';
      await l.a.reading.markdown!.save('甲.epub',undefined,undefined,1);
      const before=disk(l.a.root,ledgerPath)!.toString()+'区外哨兵  \r\n';await l.a.edit(ledgerPath,before);
      const fault=new FaultPlan().add({op:'write',path:kind==='card'?/旧\.md$/:/阅读记录\.md$/,action});
      if(kind!=='turn')await l.a.edit(card,raw);
      const a=await l.restart('a',fault);
      if(kind==='turn')await expect(a.reading.savePdf(pdf,5,.3,10)).rejects.toThrow(/阅读记录/);
      fault.verify();const corrupt=disk(a.root,kind==='card'?card:ledgerPath)!;
      for(let i=0;i<2;i++){
        const d=await l.restart('a');await expect(d.sync.syncPrivateNotes()).rejects.toThrow(/reading-write.json/);
        expect(d.notices.join()).toContain('reading-write.json');
        const recovery=json(d.root,dir+'reading-write.json');expect(recovery.before).toBe(kind==='card'?raw:before);
        if(kind==='card')expect(disk(d.root,ledgerPath)?.toString()).toContain('区外哨兵');
        if(kind==='ledger')exact(disk(d.root,card),Buffer.from(raw),card);
        for(const index of l.dav.history)expect(index.toString()).not.toContain(digest(corrupt));
      }
      await l.a.edit(kind==='card'?card:ledgerPath,kind==='card'?raw:before);await l.restart('a');await l.a.sync.syncPrivateNotes();
      expect(disk(a.root,dir+'reading-write.json')).toBeNull();expect(entries(disk(a.root,ledgerPath)!)['甲.epub'].minutes).toBe(1);
    });
  });
  it.each(['a.pdf','a.epub'])('keeps standalone minutes across cold boot, peer sync and collection: %s',async ebook=>{
    const l=await lab(false),card='书库/a.md';
    await l.a.reading.markdown!.save(ebook,'',undefined,1);await l.restart('a');await l.a.sync.syncPrivateNotes();await l.b.sync.syncPrivateNotes();
    expect(l.b.reading.markdown!.minutes(ebook)).toBe(1);
    await l.b.reading.markdown!.relocate(ebook,ebook,card,true);await l.b.sync.syncPrivateNotes();await l.a.sync.syncPrivateNotes();
    for(const d of [l.a,l.b])expect(entries(disk(d.root,ledgerPath)!)).toEqual({[ebook]:{minutes:1,card}});
  });
  it('retains remote legacy personal progress while a competing ledger is held across a real CAS retry',async()=>{
    const l=await lab(false),legacyPosition={page:4,pageCount:10,ratio:.2,updatedAt:10};
    await l.a.reading.mergeRemote({readingProgress:{[pdf]:legacyPosition}});
    await l.a.sync.syncPrivateNotes();
    const a=await l.restart('a'),stop=gate();l.fault.beforeIndex=stop.pause;
    const run=a.sync.syncPrivateNotes();await stop.entered;
    try{await l.b.edit(ledgerPath,emptyLedger+'手写');await l.b.sync.syncPrivateNotes();}finally{stop.release();}
    await run;
    const manifest=()=>JSON.parse(l.dav.history.at(-1)!.toString());
    expect(manifest().personalState.readingProgress?.[pdf]).toEqual(legacyPosition);
    pending(json(a.root,statePath),ledgerName);
    const local=disk(a.root,ledgerPath)!.toString();expect(entries(Buffer.from(local))[pdf].page).toBe(4);
    await a.edit(ledgerPath,local+'手写');await a.sync.syncPrivateNotes();
    const index=manifest();expect(index.personalState.readingProgressDeleted[pdf]).toBe(11);
    expect(entries(l.dav.files.get('/'+index.entries[ledgerName].objectKey)!)[pdf].page).toBe(4);
  });
  it('leaves every migration input intact on failed ledger readback and retries after restart',async()=>{
    const l=await lab(false),card=p+'书库/旧.md',old=legacy(4,10,1),raw=legacy(6,20,12,true);
    await l.a.edit(p+hashPath,old);await l.a.edit(card,raw);await l.a.sync.syncPrivateNotes();
    await l.a.storage.state.update({readingProgress:{[pdf]:{page:2,pageCount:10,updatedAt:30,ratio:.3}}});
    const fault=new FaultPlan().add({op:'read',path:/阅读记录\.md$/,action:'deny'});
    const a=await l.restart('a',fault,undefined,true);fault.verify();expect(a.notices.join()).toContain('迁移未完成');
    exact(disk(a.root,p+hashPath),Buffer.from(old),hashPath);exact(disk(a.root,card),Buffer.from(raw),card);
    expect(json(a.root,dir+'local-state.json').readingProgress[pdf].page).toBe(2);
    await l.restart('a');await l.a.sync.syncPrivateNotes();const remote=indexOfDav(l.dav.files);
    expect(entries(l.dav.files.get('/'+remote[ledgerName].objectKey)!)[pdf]).toMatchObject({page:2,minutes:12});
    expect(remote[hashPath].deletedAt).toBeGreaterThan(0);
  });
  it.each(['write:after:阅读记录.md$','remove:after:阅读记录/'])('recovers after a hard stop at migration boundary %s',async cut=>{
    const l=await lab(false),old=legacy(4,10,1);
    await l.a.edit(p+hashPath,old);await l.a.sync.syncPrivateNotes();
    await l.processRun('a','boot',cut);
    const state=json(l.a.root,statePath);pending(state,ledgerName);pending(state,hashPath);
    expect(entries(disk(l.a.root,ledgerPath)!)[pdf]).toMatchObject({page:4,minutes:1});
    exact(disk(l.a.root,p+hashPath),cut.startsWith('write')?Buffer.from(old):null,hashPath);
    await l.restart('a');await l.restart('a');await l.a.sync.syncPrivateNotes();
    const remote=indexOfDav(l.dav.files);expect(remote[hashPath].deletedAt,JSON.stringify({notices:l.a.notices,state:json(l.a.root,statePath),ledger:disk(l.a.root,ledgerPath)?.toString(),source:disk(l.a.root,p+hashPath)?.toString()})).toBeGreaterThan(0);
    expect(entries(l.dav.files.get('/'+remote[ledgerName].objectKey)!)[pdf]).toMatchObject({page:4,minutes:1});
  });
  it('finishes the retirement journal replacement before boot hands off to a second opener',async()=>{
    const l=await lab(false);
    await l.a.edit(p+hashPath,legacy(4,10,1));await l.a.sync.syncPrivateNotes();
    const plan=new FaultPlan(),order:string[]=[];
    plan.add({op:'checkpoint',path:/private/,when:'after',action:async()=>{order.push('checkpoint');},times:2});
    const a=await l.restart('a',plan);order.push('ready');
    await a.sync['flushPrivateStatePersistence']();plan.verify();
    expect(order).toEqual(['checkpoint','checkpoint','ready']);
    await l.restart('a');await l.a.sync.syncPrivateNotes();
    expect(indexOfDav(l.dav.files)[hashPath].deletedAt).toBeGreaterThan(0);
  });
  it.each(['empty','conflict'])('does not retire an old source against a missing row or held ledger: %s',async reason=>{
    const l=await lab(false),old=legacy(4,10,1);
    await l.a.edit(p+hashPath,old);await l.a.sync.syncPrivateNotes();await l.b.sync.syncPrivateNotes();
    const a=await l.restart('a');
    if(reason==='empty')await a.edit(ledgerPath,emptyLedger);
    else {await l.b.edit(ledgerPath,emptyLedger+'other');await l.b.sync.syncPrivateNotes();}
    await l.restart('a');await l.a.sync.syncPrivateNotes();
    const remote=indexOfDav(l.dav.files);expect(remote[hashPath].sha256).toBe(digest(old));
    pending(json(a.root,statePath),hashPath);
  });
  it.each(['hash','local','all'])('journals migration after baseline with no create/modify/delete events: %s',async mode=>{
    const l=await lab(false),card='书库/旧.md',old=legacy(4,10,1),raw=legacy(6,20,12,true).replace('type: book',"type: book\ntitle: '01' # keep").replaceAll('\n','\r\n')+'原文  \r\n';
    await l.a.edit(p+'other.md','base');
    if(mode!=='local')await l.a.edit(p+hashPath,old);
    if(mode==='all')await l.a.edit(p+card,raw);
    await l.a.sync.syncPrivateNotes();
    if(mode!=='hash')await l.a.storage.state.update({readingProgress:{[pdf]:{page:2,pageCount:10,updatedAt:30,ratio:.3},'乙.epub':{spineIndex:3,ratio:.2,updatedAt:11}}});
    const n=l.dav.history.length;l.fault.offline=true;
    const a=await l.restart('a',undefined,undefined,true);
    const state=json(a.root,statePath);expect(state.baselineEstablished).toBe(true);expect(state.fullScanPending).toBeFalsy();pending(state,ledgerName);
    if(mode!=='local'){pending(state,hashPath);expect(disk(a.root,p+hashPath)).toBeNull();}
    if(mode==='all'){pending(state,card);exact(disk(a.root,p+card),Buffer.from(raw.replace(/^reading_.*\r\n/gm,'')),card);}
    if(mode!=='hash')expect(json(a.root,dir+'local-state.json').readingProgress?.[pdf]).toBeUndefined();
    await expect(a.sync.syncPrivateNotes()).rejects.toThrow(/503/);expect(l.dav.history).toHaveLength(n);
    await l.restart('a');await l.restart('a');l.fault.offline=false;await l.a.sync.syncPrivateNotes();
    expect(l.dav.history).toHaveLength(n+1);
    const index=JSON.parse(l.dav.history[n].toString()).entries,data=entries(l.dav.files.get('/'+index[ledgerName].objectKey)!);
    if(mode!=='local')expect(index[hashPath].deletedAt).toBeGreaterThan(0);
    if(mode!=='hash')expect(data['乙.epub'].spineIndex).toBe(3);
    expect(data[pdf]).toMatchObject({page:mode==='hash'?4:2,minutes:mode==='all'?12:mode==='hash'?1:0,updatedAt:mode==='hash'?10:30});
    await l.a.sync.syncPrivateNotes();expect(l.dav.history).toHaveLength(n+1);
  });
  it.each([[true,true],[true,false],[false,true],[false,false]])('preserves legacy-format updates with two upgraded clients: old first %s card %s',async(oldFirst,card)=>{
    const l=await lab(false),path=card?'书库/old.md':hashPath,base=legacy(4,10,1,card),next=legacy(2,30,9,card);
    await l.a.edit(p+path,base);await l.a.sync.syncPrivateNotes();await l.b.sync.syncPrivateNotes();
    const a=await l.restart('a'),b=l.b;await b.edit(p+path,next);
    const first=oldFirst?b:a,second=oldFirst?a:b;
    await first.sync.syncPrivateNotes();await second.sync.syncPrivateNotes();
    const n=l.dav.history.length;await second.sync.syncPrivateNotes();expect(l.dav.history).toHaveLength(n);
    const state=json(second.root,statePath);pending(state,path);expect(state.entries[path].sha256).toBe(digest(base));
    const remote=indexOfDav(l.dav.files),current=remote[path];
    exact(oldFirst?l.dav.files.get('/'+current.objectKey):disk(b.root,p+path),Buffer.from(next),path);
    expect(entries(l.dav.files.get('/'+remote[ledgerName].objectKey)!)[pdf]).toMatchObject({page:4,updatedAt:10,minutes:1});
    expect(disk(a.root,p+path)?.toString()??'').not.toContain('reading_position');
  });
  it('converges a table-era edit and a fenced ledger after offline reading and a cold start',async()=>{
    const l=await lab(false),{a,b}=l;
    const old=['---','type: reading-ledger','---','','手记  ','<!-- team-core:reading-ledger-start -->',
      '| 书籍 | 进度 |','| --- | --- |','| 甲 | 40% |','<!-- team-core:reading-ledger-data:v1',
      '{"甲.pdf":{"page":4,"pageCount":10,"ratio":0.4,"updatedAt":10,"minutes":2}}','-->','<!-- team-core:reading-ledger-end -->','尾注  ',''].join('\r\n');
    await a.edit(ledgerPath,old);await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();
    exact(disk(b.root,ledgerPath),Buffer.from(old),ledgerPath);
    await a.reading.markdown!.save('乙.epub',undefined,{spineIndex:1,ratio:.5,updatedAt:30},3);
    await b.edit(ledgerPath,old.replace('"minutes":2','"minutes":12').replace('尾注','新版尾注'));
    for(const d of [b,a,b])await d.sync.syncPrivateNotes();
    const bytes=disk(a.root,ledgerPath)!;
    expect(entries(bytes)).toEqual({'甲.pdf':{page:4,pageCount:10,ratio:.4,updatedAt:10,minutes:12},'乙.epub':{spineIndex:1,ratio:.5,updatedAt:30,minutes:3}});
    expect(bytes.toString()).toContain('手记  \r\n```team-core-reading\r\n');
    expect(bytes.toString().endsWith('```\r\n新版尾注  \r\n')).toBe(true);
    for(const id of ['a','b'] as const){
      const d=await l.restart(id);exact(disk(d.root,ledgerPath),bytes,ledgerPath);
      expect(d.reading.markdown!.minutes('甲.pdf')).toBe(12);expect(d.reading.get('乙.epub')?.spineIndex).toBe(1);
    }
  });
  it('combines concurrent first books, respects row deletion vs unchanged and keeps updates against deletion',async()=>{
    const l=await lab(false),{a,b}=l;
    for(const [d,key] of [[a,'甲.epub'],[b,'乙.epub']] as const)await d.reading.markdown!.save(key,undefined,{spineIndex:1,ratio:.5,updatedAt:10},3);
    for(const d of [a,b,a])await d.sync.syncPrivateNotes();
    for(const d of [a,b])expect(Object.keys(entries(disk(d.root,ledgerPath)!)).sort()).toEqual(['乙.epub','甲.epub']);
    await a.edit(ledgerPath,emptyLedger);await b.reading.markdown!.save('甲.epub',undefined,undefined,4);
    for(const d of [a,b,a])await d.sync.syncPrivateNotes();
    for(const d of [a,b])expect(entries(disk(d.root,ledgerPath)!)).toEqual({'甲.epub':{spineIndex:1,ratio:.5,updatedAt:10,minutes:7}});
    const n=l.dav.history.length;await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();expect(l.dav.history).toHaveLength(n);
  });
  it.each([true,false])('blocks previously committed reading data before any public PUT, clean tip: %s',async clean=>{
    const {a,bare,dav,publications}=await lab(),remote=oid(bare,'main'),body=legacy(2,30,9,true);
    const oldCommit=async(text:string)=>{
      await a.edit('book.md',text);
      return git.commit({fs,dir:a.root,message:'legacy offline',author:{name:'fixture',email:'fixture@example.invalid'}});
    };
    const leak=await oldCommit(body);if(clean)await oldCommit('clean');
    await a.edit('assets/ok.pdf','innocent');const start=dav.requests.length;
    await a.sync.syncPublicNotes();
    expect(oid(bare,'main')).toBe(remote);expect(a.notices.join()).toMatch(/阅读记录/);
    exact(tree(a.root,leak).get('book.md'),Buffer.from(body),'book.md');
    expect(dav.requests.slice(start).filter(r=>r.path.startsWith('/public/')&&r.method==='PUT')).toEqual([]);publications.verify();
  });
  it('checks a merged side branch even with a clean tree, excluding ancestors of the remote',async()=>{
    const {a}=await lab(),options={fs,dir:a.root},author={name:'fixture',email:'fixture@example.invalid'};
    const repo=new GitRepository(a.vault,a.config,logger,'.obsidian');
    const base=await git.resolveRef({...options,ref:'HEAD'});
    await a.edit('old.md',legacy(4,10,1,true));
    const side=await git.commit({...options,author,message:'old client'});
    await a.edit('old.md',null);
    const clean=await git.commit({...options,author,message:'clean side'});
    const remote=await git.commit({...options,author,message:'main',parent:[base]});
    const merge=await git.commit({...options,author,message:'merge',parent:[remote,clean]});
    await expect(repo.guardOutgoingReading(remote)).rejects.toThrow(side.slice(0,8));
    // Same graph, but the old data is already an ancestor of the advertised tip.
    await expect(repo.guardOutgoingReading(clean)).resolves.toBe(merge);
  });
  it.each(['<!-- team-core:reading-ledger-start -->','```team-core-reading\n{}\n```'])('detects a ledger marker split across two large attachment chunks before uploading siblings: %#',async marker=>{
    const {a,dav}=await lab(),path='assets/archive.bin';
    const body='x'.repeat(8*1024*1024-16)+marker;
    await a.edit('assets/first.pdf','ok');await a.edit(path,body);const start=dav.requests.length;
    await a.sync.syncPublicNotes();expect(a.notices.join()).toMatch(/阅读记录/);
    expect(dav.requests.slice(start).filter(r=>r.path.startsWith('/public/')&&r.method==='PUT')).toEqual([]);
    exact(disk(a.root,path),Buffer.from(body),path);
  });
  it.each([true,false])('checks actual public multipart bytes against preflight before PUT, replace=%s',async replace=>{
    const {a,dav}=await lab(),path='assets/archive.bin',original='x'.repeat(8*1024*1024+512),marker=emptyLedger+'PRIVATE_ONLY_stream';
    const received:Buffer[]=[];let complete=false,reads=0;
    const server=createServer(async(req,res)=>{
      if(req.method==='HEAD')return complete?res.writeHead(200,{'content-length':original.length,'x-amz-meta-sha256':digest(original)}).end():res.writeHead(404).end();
      if(req.method==='POST'&&req.url?.includes('uploads='))return res.end('<UploadId>test</UploadId>');
      for await(const bytes of req)if(req.method==='PUT')received.push(Buffer.from(bytes));
      if(req.method==='POST'){
        complete=true;
        // Give the publication oracle the actual multipart bytes at completion.
        dav.files.set('/public/oldeng-team-core-attachments/v1/sha256/'+digest(original),Buffer.concat(received));
      }
      res.writeHead(200,{etag:'"part"'}).end();
    });
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    try{
      const address=server.address();if(!address||typeof address==='string')throw Error('missing loopback');
      Object.assign(a.config,{attachmentStorageProvider:'s3',s3Endpoint:`http://127.0.0.1:${address.port}`,s3AccessKey:'fixture',s3SecretKey:'fixture'});
      const resource=a.app.vault.adapter.getResourcePath;
      a.app.vault.adapter.getResourcePath=name=>{
        if(name===path&&++reads===2&&replace)fs.writeFileSync(join(a.root,path),marker+original.slice(Buffer.byteLength(marker)));
        return resource(name);
      };
      await a.edit(path,original);await a.sync.syncPublicNotes();
      expect(reads,a.notices.join()).toBeGreaterThanOrEqual(2);
      const bytes=Buffer.concat(received);expect(bytes.includes('PRIVATE_ONLY_stream')).toBe(false);
      expect(bytes.length,a.notices.join()).toBe(replace?0:original.length);expect(complete).toBe(!replace);
      if(!replace)expect(digest(bytes)).toEqual(digest(original));
    }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));}
  });
  it.each(['ordinary.md','.team/copy.md','.obsidian/plugins/calendar/copy.md','assets/阅读记录.md','copy.txt','assets/copy.txt','assets/copy.bin'])('blocks the first public PUT and every Git commit: %s',async path=>{
    const {a,dav,publications,bare}=await lab(),marker='PRIVATE_ONLY_reading_041',body=emptyLedger+marker;
    await a.edit('assets/innocent.pdf','unrelated');await a.edit(path,body);const start=dav.requests.length;
    await a.sync.syncPublicNotes();
    expect(a.sync.snapshot().areas?.public.state,a.notices.join()).toBe('error');
    expect(a.notices.join()).toMatch(/阅读记录/);
    expect(dav.requests.slice(start).filter(r=>r.path.startsWith('/public/')&&r.method==='PUT')).toEqual([]);
    for(const [key,data] of dav.files)if(key.startsWith('/public/'))expect(data.includes(marker)).toBe(false);
    publications.verify();publicTree(tree(bare,'main'));exact(disk(a.root,path),Buffer.from(body),path);
  });
  it.each([true,false])('preserves the newer backward page, larger minutes and raw formatting, private card: %s',async personal=>{
    const l=await lab(false),{a,b}=l,ebook=(personal?p:'')+'assets/书.pdf',card=(personal?p:'')+'card.md';
    const path=ledgerPath;
    const body=`\uFEFF---\r\ntype: book\r\nebook: "[[${ebook}]]"\r\ntitle: '01' # keep\r\n---\r\n正文  \r\n`;
    await a.edit(card,body);if(!personal)await b.edit(card,body);
    await a.reading.markdown!.save(ebook,card,{page:4,pageCount:10,ratio:0.4,updatedAt:10},1);
    await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();b.resolve(false);b.resolve(true);
    expect(b.reading.get(ebook)?.page).toBe(4);
    await a.reading.markdown!.save(ebook,card,{page:9,pageCount:10,ratio:0.9,updatedAt:20},8);
    await b.reading.markdown!.save(ebook,card,{page:2,pageCount:10,ratio:0.2,updatedAt:30},1);
    for(const d of personal?[a,b,a]:[b,a,b])await d.sync.syncPrivateNotes();
    const expected=disk(a.root,path)!;
    expect(entries(expected)[ebook]).toMatchObject({page:2,pageCount:10,ratio:.2,updatedAt:30,minutes:9,card});
    for(const id of ['a','b'] as const){
      const d=await l.restart(id);exact(disk(d.root,path),Buffer.from(expected),path);expect(d.reading.markdown!.minutes(ebook)).toBe(9);
      expect(d.reading.get(ebook)?.page).toBe(2);exact(disk(d.root,card),Buffer.from(body),card);
    }
  });
  it('retains the page turned during conditional publication for the next sync',async()=>{
    const {a,b,fault}=await lab(false),ebook='assets/book.epub';
    const save=(spineIndex:number)=>a.reading.markdown!.save(ebook,undefined,{spineIndex,spineCount:10,ratio:0.5,updatedAt:10+spineIndex});
    await save(2);const stop=gate();fault.beforeIndex=stop.pause;
    const run=a.sync.syncPrivateNotes();await stop.entered;try{await save(3);}finally{stop.release();}await run;
    pending(json(a.root,statePath),ledgerName);
    await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();b.resolve(true);expect(b.reading.get(ebook)?.spineIndex).toBe(3);
  });
  it.each([true,false])('keeps both UTF-8 annotation versions after restart, remote delete: %s',async remove=>{
    const l=await lab(false),path=p+annotation;await l.b.edit(path,note(96));await l.b.sync.syncPrivateNotes();await l.a.sync.syncPrivateNotes();
    await l.b.edit(path,remove?null:note(113));await l.a.edit(path,note(2094));await l.a.edit(p+'extra.md','extra');
    await l.b.sync.syncPrivateNotes();await l.a.sync.syncPrivateNotes();await l.restart('a');await l.a.sync.syncPrivateNotes();await l.b.sync.syncPrivateNotes();
    exact(disk(l.a.root,path),Buffer.from(note(2094)),path);exact(disk(l.b.root,path),remove?null:Buffer.from(note(113)),path);
    const state=json(l.a.root,statePath);pending(state,annotation);expect(state.entries[annotation].sha256).toBe(digest(note(96)));
    exact(disk(l.b.root,p+'extra.md'),Buffer.from('extra'),'extra');
  });
  it('holds ambiguous public and private board width edits after cold restart',async()=>{
    const l=await lab(),{a,b}=l;await a.edit(p+'board.md',board);await a.sync.syncPrivateNotes();await b.sync.syncPrivateNotes();
    const left=board.replace(':200',':305'),right=board.replace(':200',':490');
    for(const path of ['board.md',p+'board.md']){await a.edit(path,left);await b.edit(path,right);}
    await a.sync.runManual();await b.sync.syncPrivateNotes();await b.sync.syncPublicNotes();
    expect(b.sync.snapshot().areas?.public.state,b.notices.join()).toBe('conflict');await l.restart('b');
    exact(tree(l.bare,'main').get('board.md'),Buffer.from(left),'remote board');
    exact(disk(b.root,p+'board.md'),Buffer.from(right),'private board');pending(json(b.root,statePath),'board.md');
    await l.b.edit(p+'extra.md','private');await l.b.sync.syncPrivateNotes();await a.sync.syncPrivateNotes();exact(disk(a.root,p+'extra.md'),Buffer.from('private'),'private');
  });
  it.each(['short','flip','occupied','read-denied','rename-error','persistent-denial'] as const)('never exposes damaged private attachment bytes to public normalization: %s',async fault=>{
    const l=await lab(),source=p+'assets/old.pdf',card=p+'old.md',bytes='PDF:PRIVATE_ONLY_pdf 原文';
    const target=`assets/tc-sha256-${digest(bytes)}.pdf`;
    await l.a.edit(source,bytes);await l.a.edit(card,legacy(4,10,8,true).replace(pdf,source));
    const a=await l.restart('a'),original=disk(a.root,card),ledger=disk(a.root,ledgerPath),start=l.dav.requests.length;
    const occupied=fault==='occupied'?Buffer.from('concurrent user bytes'):null;
    if(fault==='read-denied'||fault==='persistent-denial')a.plan.add({op:'read',path:/^assets\/tc-sha256-.*\.pdf$/,times:fault==='persistent-denial'?2:1,action:'deny'});
    else if(fault==='rename-error')a.plan.add({op:'rename',when:'after',path:/^assets\/tc-sha256-.*\.pdf$/,action:'deny'});
    else a.plan.add({op:'write',path:/^(?:assets\/tc-sha256-.*\.pdf|.*\.transfer)$/,action:fault==='occupied'?async()=>{
      fs.mkdirSync(join(a.root,'assets'),{recursive:true});fs.writeFileSync(join(a.root,target),occupied!);
    }:fault});
    await a.move(card,'old.md');a.plan.verify();
    exact(disk(a.root,card),original,card);exact(disk(a.root,ledgerPath),ledger,ledgerPath);exact(disk(a.root,source),Buffer.from(bytes),source);
    exact(disk(a.root,target),fault==='persistent-denial'?Buffer.from(bytes):occupied,target);expect(disk(a.root,'old.md')).toBeNull();
    if(occupied)return;
    await l.restart('a');await l.restart('a');await l.a.sync.normalizeAllAttachments();
    if(fault==='persistent-denial'){
      expect(l.a.notices.join()).toContain('未完成');
      expect(l.dav.requests.slice(start).filter(r=>r.method==='PUT'&&r.path.startsWith('/public/'))).toEqual([]);
      exact(disk(a.root,target),Buffer.from(bytes),target);return;
    }
    await l.a.edit('other.md','unrelated');await l.a.sync.syncPublicNotes();
    expect(tree(l.bare,'main').get('other.md')?.toString(),l.a.notices.join()).toBe('unrelated');
    expect(l.dav.requests.slice(start).filter(r=>r.method==='PUT'&&r.path.startsWith('/public/'))).toEqual([]);
    publicTree(new Map([...l.dav.files].filter(([path])=>path.startsWith('/public/'))));l.publications.verify();
  });
  it.each(['deny','zero','short','flip'] as const)('rolls back failed book publication, including index and retirement keys: %s',async action=>{
    const l=await lab(),source=p+'assets/old.pdf',card=p+'old.md';
    await l.a.edit(source,'PDF');await l.a.edit(card,legacy(4,10,8,true).replace(pdf,source)+'原卡  \r\n');await l.a.sync.syncPrivateNotes();
    const a=await l.restart('a'),original=disk(a.root,card),ledger=disk(a.root,ledgerPath);
    a.plan.add({op:'write',path:action==='deny'?/阅读记录\.md$/:/^old\.md$/,action});await a.move(card,'old.md');a.plan.verify();
    exact(disk(a.root,card),original,card);exact(disk(a.root,ledgerPath),ledger,ledgerPath);exact(disk(a.root,source),Buffer.from('PDF'),source);
    expect(tree(a.root,':index').has('old.md')).toBe(false);expect(disk(a.root,'old.md')).toBeNull();
    expect(json(a.root,statePath).readingRetirements).toMatchObject([{ebook:source}]);
    await l.restart('a');await l.restart('a');await l.a.edit('other.md','unrelated');await l.a.sync.runManual();
    expect(tree(l.bare,'main').get('other.md')?.toString(),l.a.notices.join()).toBe('unrelated');expect(json(a.root,statePath).pendingPaths).toEqual([]);
  });
  it.each(['zero','short','flip'] as const)('keeps original public card and asset when privatization link write fails: %s',async action=>{
    const {a}=await lab(),asset=`assets/tc-sha256-${digest('PDF')}.pdf`,card='old.md';
    const body=`---\ntype: book\nebook: "[[${asset}]]"\n---\n原卡  \r\n`;
    await a.edit(asset,'PDF');await a.edit(card,body);await a.sync.syncPublicNotes();
    a.plan.add({op:'write',path:/私人笔记\/old\.md$/,action});await a.move(card,p+card);a.plan.verify();
    exact(disk(a.root,card),Buffer.from(body),card);exact(disk(a.root,asset),Buffer.from('PDF'),asset);expect(disk(a.root,p+card)).toBeNull();
  });
  it('updates retirement dependencies when publishing between migration and its first sync',async()=>{
    const l=await lab(),source=p+'assets/old.pdf',card=p+'old.md',asset=`assets/tc-sha256-${digest('PDF')}.pdf`;
    await l.a.edit(source,'PDF');await l.a.edit(card,legacy(4,10,8,true).replace(pdf,source));await l.a.sync.syncPrivateNotes();
    const a=await l.restart('a');await a.move(card,'old.md');await l.restart('a');await l.a.sync.runManual();
    const index=indexOfDav(l.dav.files);
    expect(entries(l.dav.files.get('/'+index[ledgerName].objectKey)!)[asset]).toMatchObject({page:4,minutes:8,card:'old.md'});
    expect(index['old.md'].deletedAt).toBeGreaterThan(0);expect(json(a.root,statePath).pendingPaths).toEqual([]);
    publicTree(tree(l.bare,'main'));
  });
  it('follows the resolved public short ebook link when privatizing a book',async()=>{
    const l=await lab(),{a}=l,asset=`assets/tc-sha256-${digest('PDF')}.pdf`,card='old.md';
    await a.edit(asset,'PDF');await a.edit(card,`---\ntype: book\nebook: "[[${asset.slice(7)}]]"\n---\n`);await a.sync.syncPublicNotes();
    await a.reading.markdown!.save(asset,card,{page:4,pageCount:10,ratio:.4,updatedAt:30},12);
    await a.move(card,p+card);expect(disk(a.root,p+card)?.toString(),a.notices.join()).toContain(p+asset);
    expect(disk(a.root,asset)).toBeNull();await l.restart('a');
    expect(l.a.reading.get(p+asset)?.page).toBe(4);expect(l.a.reading.markdown!.minutes(p+asset)).toBe(12);
    expect(entries(disk(a.root,ledgerPath)!)).toEqual({[p+asset]:expect.objectContaining({card:p+card})});
  });
  it('publishes a book, keeps personal fields private and rehydrates an uncached public PDF on privatization',async()=>{
    const {a,b,bare}=await lab(),source=p+'assets/input.pdf',card=p+'book.md',asset=`assets/tc-sha256-${digest('PDF')}.pdf`;
    const markdown=`---\ntype: book\nebook: "[[${source}]]"\nreading_minutes: 11\n---\n公开正文\n`;
    await a.edit(source,'PDF');await a.edit(card,markdown);await a.move(card,'book.md');
    expect(disk(a.root,'book.md')?.toString(),a.notices.join()).toContain(asset);
    await a.sync.runManual();const remote=tree(bare,'main');publicTree(remote);
    expect(remote.get('book.md')?.toString(),a.notices.join()).toContain(asset);expect(remote.has(asset)).toBe(false);
    const record=ledgerPath;expect(ledgerDocument(disk(a.root,record)!.toString())?.rows.get(asset)?.minutes).toBe(11);
    await b.sync.runManual();expect(disk(b.root,asset)).toBeNull();exact(disk(b.root,record),disk(a.root,record),record);
    await b.move('book.md',card);expect(disk(b.root,card)?.toString(),b.notices.join()).toContain(p+asset);
    expect(ledgerDocument(disk(b.root,record)!.toString())?.rows.get(p+asset)).toMatchObject({card,minutes:11});
    exact(disk(b.root,p+asset),Buffer.from('PDF'),asset);await b.sync.runManual();const final=tree(bare,'main');publicTree(final);expect(final.has('book.md')).toBe(false);
  });
});
