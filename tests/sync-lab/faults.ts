import { NodeVault } from '../sync-fixtures';

export function signal() {
  let open!:()=>void;
  const wait=new Promise<void>(resolve=>{open=resolve;});
  return {wait,open};
}
export function gate(){
  const entered=signal(),release=signal();
  return {entered:entered.wait,release:release.open,pause:async()=>{entered.open();await release.wait;}};
}

type Event={op:'write'|'append'|'remove'|'rename'|'read'|'stat'|'list'|'checkpoint';path:string;from?:string;when:'before'|'after';data?:ArrayBuffer};
type Rule={op:Event['op'];path:RegExp;when?:Event['when'];nth?:number;bytes?:number;times?:number;
  action:'zero'|'short'|'flip'|'drop'|'deny'|'omit'|((event:Event)=>Promise<void>)};

/** The host never goes through this adapter when inspecting the disk. */
export class FaultPlan {
  readonly rules:(Rule & {seen:number;hit:number;total:number})[]=[];
  readonly trace:string[]=[];
  add(rule:Rule){this.rules.push({...rule,seen:0,hit:0,total:0});return this;}
  verify(){
    if(!this.rules.length)throw Error('empty fault plan');
    for(const r of this.rules)if(r.hit!==(r.times??1))throw Error(`missed fault ${r.op} ${r.path}: ${r.hit}/${r.times??1}`);
  }
  async fire(e:Event){
    for(const r of this.rules){
      if(r.op!==e.op||(r.when??'before')!==e.when||!r.path.test(e.path))continue;
      r.total+=e.data?.byteLength??0;
      if(++r.seen<(r.nth??1)||r.total<(r.bytes??0)||r.hit>=(r.times??1))continue;
      r.hit++;this.trace.push(`${e.when}:${e.op}:${r.path}:${r.seen}:${r.total}`);
      if(typeof r.action==='function')await r.action(e);
      else if(r.action==='deny')throw Error(`ENOSPC injected ${e.op} ${e.path}`);
      else if(r.action==='drop'||r.action==='omit')return false;
      else if(e.data){
        const data=e.data.slice(0);
        if(r.action==='flip')new Uint8Array(data)[0]^=1;
        e.data=r.action==='zero'?new ArrayBuffer(0):r.action==='short'?data.slice(0,-1):data;
      }else throw Error('byte fault without payload');
    }
    return true;
  }
}

export class FaultInjectingVault extends NodeVault {
  constructor(root:string,readonly plan=new FaultPlan()){super(root);}
  private async mutate(event:Omit<Event,'when'>,apply:(data:ArrayBuffer)=>Promise<void>){
    const before={...event,when:'before' as const};
    if(await this.plan.fire(before))await apply(before.data!);
    await this.plan.fire({...before,when:'after'});
  }
  override write(path:string,data:ArrayBuffer){return this.mutate({op:'write',path,data},bytes=>super.write(path,bytes));}
  override append(path:string,data:ArrayBuffer){return this.mutate({op:'append',path,data},bytes=>super.append(path,bytes));}
  override rename(from:string,path:string){return this.mutate({op:'rename',from,path},()=>super.rename(from,path));}
  override remove(path:string){return this.mutate({op:'remove',path},()=>super.remove(path));}
  override async read(path:string){await this.plan.fire({op:'read',path,when:'before'});return super.read(path);}
  override async stat(path:string){return await this.plan.fire({op:'stat',path,when:'before'})?super.stat(path):null;}
  override async list(path:string){return await this.plan.fire({op:'list',path,when:'before'})?super.list(path):{files:[],folders:[]};}
}
