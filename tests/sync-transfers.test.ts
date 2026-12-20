import {describe,it,vi,expect} from 'vitest';
import {S3HttpError,S3NotFoundError,S3Transport} from '../src/s3';
import {TransferCancelled} from '../src/attachment-transfer-machine';
import {encode} from './sync-fixtures';
import {AttachmentTransfers} from '../src/attachment-transfers';
import {DEFAULT_SETTINGS} from '../src/types';
import {assets,backoff} from './sync-lab/transfers';
import {lab} from './sync-lab/lab';
import {digest,disk,exact,timeline} from './sync-lab/oracle';
import {signal} from './sync-lab/faults';
import {privateRoot as p} from './device-pair';

describe('real retry defaults, independent batch and pool clocks',{timeout:15000},()=>{
  it.each([403,408,500,502,503,504])('retries only failed downloads, %i',async status=>backoff((await lab(false)).a,status));
  it.each(['60','61','mixed','invalid','Wed, 31 Dec 2025 23:59:59 GMT'])('checks external Retry-After=%s',async delay=>backoff((await lab(false)).a,500,delay));
  it.each([403,404,400])('stops after three distinct 403s or a nonretryable failure, status %i',async status=>{
    const {a}=await lab(false),names=status===403?['a','b','c']:['a'],paths=await assets(a,names);
    Object.assign(a.config,{attachmentStorageProvider:'s3',s3Endpoint:'http://127.0.0.1:1',s3AccessKey:'fixture',s3SecretKey:'fixture'});
    const get=vi.spyOn(S3Transport.prototype,'download').mockImplementation(async hash=>{
      throw status===404?new S3NotFoundError(hash):new S3HttpError('GET',hash,status);
    });
    try{
      await expect(a.sync.downloadAllAttachments()).rejects.toThrow(status===403?/3 个不同附件/:status===404?/暂不可用/:/400/);
      expect(get.mock.calls.map(([hash])=>hash).sort()).toEqual(names.map(digest).sort());
      for(const path of paths)expect(disk(a.root,path)).toBeNull();
      get.mockImplementation(async hash=>encode(names.find(name=>digest(name)===hash)!));
      await a.sync.downloadAllAttachments();for(const [i,path] of paths.entries())exact(disk(a.root,path),Buffer.from(names[i]),path);
    }finally{get.mockRestore();}
  });
  it('cancels during backoff',async()=>backoff((await lab(false)).a,503,undefined,true));
  it.each(['s3Bucket','s3SecretKey'] as const)('releases a sleeping batch across %s A → B → A',async field=>{
    const {a}=await lab(false),[path]=await assets(a,['fresh']);
    Object.assign(a.config,{attachmentStorageProvider:'s3',s3Endpoint:'http://127.0.0.1:1',s3AccessKey:'fixture',s3SecretKey:'fixture'});
    const get=vi.spyOn(S3Transport.prototype,'download').mockRejectedValueOnce(new S3HttpError('GET',digest('fresh'),503,'busy',undefined,'60')).mockResolvedValue(encode('fresh'));
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
    const waiting=signal(),schedule=window.setTimeout;
    const spy=vi.spyOn(window as Window,'setTimeout').mockImplementation((fn,ms,...args)=>{
      const id=schedule(fn,ms,...args);if(ms===60000)waiting.open();return id;
    });
    try{
      const old=a.sync.downloadAllAttachments().catch(error=>error);
      await Promise.race([waiting.wait,old.then(()=>{throw Error('missing backoff');})]);
      expect(a.sync.attachmentStatus().batch?.phase).toBe('backoff');
      const original=a.config[field];a.config[field]='other';a.sync.start();a.config[field]=original;a.sync.start();
      const fresh=a.sync.downloadAllAttachments().catch(error=>error);
      await vi.advanceTimersByTimeAsync(0);
      expect(a.sync.attachmentStatus().batch?.phase).not.toBe('backoff');
      expect(await old).toBeInstanceOf(TransferCancelled);expect(await fresh).toBeUndefined();
      await vi.advanceTimersByTimeAsync(60000);expect(get).toHaveBeenCalledTimes(2);
      expect(a.sync.attachmentStatus()).toMatchObject({jobs:[],batch:{phase:'delivered'}});
      exact(disk(a.root,path),Buffer.from('fresh'),path);
    }finally{a.sync.controlDownloads('cancel');spy.mockRestore();vi.useRealTimers();get.mockRestore();}
  });
  it.each([[401,30000],[429,1000],[503,7000]])('enforces shared %i cooldown through the last millisecond',async(status,ms)=>{
    vi.useFakeTimers();
    try{
      const transfers=new AttachmentTransfers(()=>DEFAULT_SETTINGS),epoch=transfers.refresh();
      const send=vi.fn(async()=>{});
      await expect(transfers.upload(epoch,'a',1,async()=>{throw new S3HttpError('PUT','a',status,'fixture',undefined,status===503?'7':undefined);})).rejects.toThrow(String(status));
      vi.advanceTimersByTime(ms-1);await expect(transfers.upload(epoch,'b',1,send)).rejects.toThrow('RetryLater');expect(send).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);await transfers.upload(epoch,'b',1,send);expect(send).toHaveBeenCalledOnce();expect(transfers.snapshot()).toEqual([]);
    }finally{vi.useRealTimers();}
  });
  it('rejects a corrupt .part with valid length before installing it',async()=>{
    const {a,dav}=await lab(false),[path]=await assets(a,['new']);
    dav.files.set('/public/oldeng-team-core-attachments/v1/sha256/'+digest('new'),Buffer.from('new'));
    a.plan.add({op:'write',path:/\.part$/,action:'flip'});await expect(a.sync.downloadAllAttachments()).rejects.toThrow(/校验/);a.plan.verify();
    expect(disk(a.root,path)).toBeNull();await a.sync.downloadAllAttachments();exact(disk(a.root,path),Buffer.from('new'),path);
  });
  it('does not mark a missing attachment as delivered when rename silently fails',async()=>{
    const {a,dav}=await lab(false),[path]=await assets(a,['new']);
    dav.files.set('/public/oldeng-team-core-attachments/v1/sha256/'+digest('new'),Buffer.from('new'));
    a.plan.add({op:'rename',path:/^assets\//,action:'drop'});
    await expect(a.sync.downloadAllAttachments()).rejects.toThrow(/安装/);a.plan.verify();
    expect(a.sync.attachmentStatus()).toMatchObject({jobs:[],batch:{phase:'failed'}});
    expect(disk(a.root,path)).toBeNull();await a.sync.downloadAllAttachments();exact(disk(a.root,path),Buffer.from('new'),path);
  });
  it('uses production retries on a full clone after a lazy pull skipped the object',async()=>{
    const {a,b}=await lab(),source=p+'assets/book.pdf',asset=`assets/tc-sha256-${digest('PDF')}.pdf`;
    await a.edit(source,'PDF');await a.edit(p+'book.md',`---\ntype: book\nebook: "[[${source}]]"\n---\n`);
    await a.move(p+'book.md','book.md');await a.sync.syncPublicNotes();await b.sync.syncPublicNotes();
    expect(disk(b.root,'book.md')?.toString()).toContain(asset);expect(disk(b.root,asset)).toBeNull();
    Object.assign(b.config,{lazyAttachments:false,attachmentStorageProvider:'s3',s3Endpoint:'http://127.0.0.1:1',s3AccessKey:'fixture',s3SecretKey:'fixture'});
    const attempts:number[]=[],timers=[signal(),signal()];
    const get=vi.spyOn(S3Transport.prototype,'download').mockImplementation(async hash=>{
      expect(hash).toBe(digest('PDF'));if(attempts.push(Date.now())<=2)throw new S3HttpError('GET',hash,503);return encode('PDF');
    });
    vi.useFakeTimers({toFake:['Date','setTimeout','clearTimeout']});const schedule=window.setTimeout;
    const spy=vi.spyOn(window as Window,'setTimeout').mockImplementation((fn,ms,...args)=>{
      const id=schedule(fn,ms,...args);if(ms===[1000,3000][attempts.length-1])timers[attempts.length-1]?.open();return id;
    });
    try{
      const run=b.sync.resetPublicNotes();
      for(const [i,timer] of timers.entries()){
        await Promise.race([timer.wait,run.then(()=>{throw Error('missing full import retry');})]);
        await vi.advanceTimersByTimeAsync(i?2999:999);expect(attempts).toHaveLength(i+1);await vi.advanceTimersByTimeAsync(1);
      }
      await run;timeline(attempts,[0,1000,4000]);exact(disk(b.root,asset),Buffer.from('PDF'),asset);
    }finally{spy.mockRestore();vi.useRealTimers();get.mockRestore();}
  },45000);
  it('uses 0/20/60/120 ms to stage and preserves an empty user file',async()=>{
    const {a,b}=await lab(false);await a.edit(p+'doc.md','data');await a.edit(p+'empty.md','');await a.sync.syncPrivateNotes();
    const stamps:number[]=[],timers=[signal(),signal(),signal()];let n=0;
    const target=/staging\/target\/ZG9jLm1k$/;
    b.plan.add({op:'write',path:target,times:4,action:async()=>{stamps.push(Date.now());}}).add({op:'write',path:target,times:3,action:'zero'});
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});const schedule=window.setTimeout;
    const spy=vi.spyOn(window as Window,'setTimeout').mockImplementation((fn,ms,...args)=>{const id=schedule(fn,ms,...args);if([20,40,60].includes(ms!))timers[n++]?.open();return id;});
    try{
      const run=b.sync.syncPrivateNotes();for(const [i,t] of timers.entries()){
        await Promise.race([t.wait,run.then(()=>{throw Error('missing retry');})]);await vi.advanceTimersByTimeAsync(20*(i+1)-1);expect(stamps.length).toBe(i+1);await vi.advanceTimersByTimeAsync(1);
      }
      await run;b.plan.verify();timeline(stamps,[0,20,60,120]);exact(disk(b.root,p+'empty.md'),Buffer.alloc(0),'empty');
    }finally{spy.mockRestore();vi.useRealTimers();}
  });
});
