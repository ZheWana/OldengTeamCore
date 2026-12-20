import {expect,vi} from 'vitest';
import {S3HttpError,S3Transport} from '../../src/s3';
import {createEmptyManifest} from '../../src/manifest';
import {encode} from '../sync-fixtures';
import {signal} from './faults';
import {digest,disk,exact,timeline} from './oracle';
import type {DiskDevice} from './device';

export async function assets(d:DiskDevice,names:string[]){
  const manifest=createEmptyManifest();
  const paths=names.map(text=>{
    const sha256=digest(text),path=`assets/tc-sha256-${sha256}.bin`;
    manifest.files[path]={sha256,size:Buffer.byteLength(text),mime:'application/octet-stream',uploadedAt:'2025-01-01T00:00:00Z',uploadedBy:'peer'};
    return path;
  });
  await d.vault.write('.team/assets-manifest.json',encode(JSON.stringify(manifest)));return paths;
}

export async function backoff(d:DiskDevice,status=503,delay?:string,cancel=false){
  const names=['ready','temporary','persistent'],paths=await assets(d,names);
  const old={...d.config};Object.assign(d.config,{attachmentStorageProvider:'s3',s3Endpoint:'http://127.0.0.1:1',s3AccessKey:'fixture',s3SecretKey:'fixture'});
  const times:number[][]=[[],[],[]];let repair=false;
  const spy=vi.spyOn(S3Transport.prototype,'download').mockImplementation(async hash=>{
    const i=names.findIndex(name=>digest(name)===hash);times[i].push(Date.now());
    const header=delay==='mixed'?(i===1?'2':new Date(Date.now()+5000).toUTCString()):delay;
    if(!repair&&(i===2||i===1&&times[i].length<=2))throw new S3HttpError('GET',hash,status,'fixture',undefined,header);
    return encode(names[i]);
  });
  const waits=[signal(),signal()];
  vi.useFakeTimers({toFake:['Date','setTimeout','clearTimeout']});
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  const schedule=window.setTimeout;let calls=0;
  const timeout=vi.spyOn(window as Window,'setTimeout').mockImplementation((fn,ms,...args)=>{
    const timer=schedule(fn,ms,...args);if(ms&&ms>=1000)waits[calls++]?.open();return timer;
  });
  try{
    const run=d.sync.downloadAllAttachments().then(()=>{throw Error('unexpected success');},e=>e as Error);
    if(Number(delay)>60){expect((await run).message).toContain(String(status));expect(calls).toBe(0);return;}
    const ms=delay==='mixed'?5000:Number(delay)*1000||0;
    const first=Math.max(1000,ms),second=Math.max(3000,ms);
    for(const [i,ms] of [first,second].entries()){
      await Promise.race([waits[i].wait,run.then(e=>{throw e;})]);
      if(cancel){d.sync.controlDownloads('cancel');expect((await run).name).toMatch(/Error|Cancel/);expect(times[2]).toHaveLength(1);return;}
      const counts=times.map(t=>t.length);
      await vi.advanceTimersByTimeAsync(ms-1);expect(times.map(t=>t.length)).toEqual(counts);await vi.advanceTimersByTimeAsync(1);
    }
    expect((await run).message).toContain('已重试 2 次');expect(calls).toBe(2);
    timeline(times[0],[0]);timeline(times[1],[0,first,first+second]);timeline(times[2],[0,first,first+second]);
    exact(disk(d.root,paths[0]),Buffer.from(names[0]),'ready');exact(disk(d.root,paths[1]),Buffer.from(names[1]),'temporary');
    expect(disk(d.root,paths[2])).toBeNull();repair=true;await vi.advanceTimersByTimeAsync(first);await d.sync.downloadAllAttachments();
    expect(times.map(t=>t.length)).toEqual([1,3,4]);exact(disk(d.root,paths[2]),Buffer.from(names[2]),'repaired');
  }finally{timeout.mockRestore();vi.useRealTimers();spy.mockRestore();Object.assign(d.config,old);}
}
