import {onTestFinished,vi} from 'vitest';
import {localFetch} from './resources';
import {join,resolve} from 'node:path';
import {build} from 'esbuild';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {pair} from '../device-pair';
import {encode} from '../sync-fixtures';
import {boot,type DiskDevice} from './device';
import {dir} from './oracle';
import type {FaultPlan} from './faults';

export const nightly=import.meta.env.MODE==='nightly';
export async function lab(withGit=true){
  const base=await pair(withGit);
  const resources:string[]=[];
  const cuts:string[]=[];
  const fetch=localFetch(base.root,resources);
  const network=vi.spyOn(globalThis,'fetch').mockImplementation(fetch);
  onTestFinished(()=>{network.mockRestore();});
  const devices={} as Record<'a'|'b',DiskDevice>;
  onTestFinished(()=>{devices.a?.sync.stop();devices.b?.sync.stop();});
  async function restart(id:'a'|'b',plan?:FaultPlan,expectedStartupError?:RegExp,withoutStartupEvents=false){
    devices[id]?.sync.stop();
    return devices[id]=await boot(base[id].vault.root,plan,expectedStartupError,withoutStartupEvents);
  }
  for(const id of ['a','b'] as const){
    const d=base[id];d.sync.stop();
    await d.vault.write(dir+'data.json',encode(JSON.stringify({...d.config,installationId:id.repeat(48),s3Endpoint:'',s3AccessKey:'',s3SecretKey:'',
      attachmentStorageProvider:'webdav',attachmentWebdavUrl:base.dav.url+'public/'})));
    await restart(id);
  }
  const worker=join(base.root,'device.cjs');
  let bundled=false;
  async function processRun(id:'a'|'b',command:'public'|'resolve'|'private'|'undo'|'reset'|'install'|'boot',cut?:string){
    devices[id].sync.stop();
    if(!bundled){
      await build({entryPoints:['tests/sync-lab/worker.ts'],outfile:worker,platform:'node',format:'cjs',bundle:true,
        alias:{obsidian:resolve('tests/obsidian-runtime.ts')},target:'node20',logLevel:'silent'});
      bundled=true;
    }
    const child=fork(worker,[devices[id].root,command,cut??''],{execArgv:[],silent:true,env:{...process.env,TZ:'UTC'}});
    const exited=once(child,'exit');let error='';child.stderr!.on('data',data=>{error+=data;});child.stdout!.resume();
    let timer:NodeJS.Timeout|undefined;
    try{
      const message=await Promise.race([once(child,'message').then(([m])=>m),exited.then(([code])=>{throw Error(`worker exit ${code} ${error}`);}),
        new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('worker timeout '+cut)),20000);})]);
      if(message!== (cut??'done'))throw Error(`missed ${cut}: ${message}`);
      if(cut)cuts.push(`${id}:${command}:${cut}`);
    }finally{
      clearTimeout(timer);
      if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
      await exited;
    }
  }
  const stop=()=>{devices.a.sync.stop();devices.b.sync.stop();network.mockRestore();};
  return {...base,get a(){return devices.a;},get b(){return devices.b;},restart,processRun,resources,cuts,stop};
}
