import {boot} from './device';
import {FaultPlan} from './faults';
import {digest,dir} from './oracle';
import {replaceOrEvict} from '../../src/attachment-install';
import {publicStoreId} from '../../src/attachment-transfers';
import {encode} from '../sync-fixtures';
import {localFetch} from './resources';

const [root,command,cut]=process.argv.slice(2);
globalThis.fetch=localFetch(root);
async function hold(name:string):Promise<never>{
  process.send!(name);
  return new Promise(()=>{process.on('message',()=>{});});
}
async function run(){
  const plan=new FaultPlan();
  if(cut){
    const [op,when,path,nth]=cut.split(':');
    plan.add({op:op as never,when:when as never,path:new RegExp(path),nth:Number(nth)||1,action:()=>hold(cut)});
  }
  const d=await boot(root,plan);
  if(command==='public')await d.sync.syncPublicNotes();
  if(command==='resolve')await d.sync.resolveConflicts([{path:'base.md',content:'local + remote\n'}]);
  if(command==='private')await d.sync.syncPrivateNotes();
  if(command==='undo'){
    const snapshot=await d.sync.getLocalChangeSnapshot();
    await d.sync.discardLocalChange(snapshot.privateChanges.find(item=>item.path==='私人笔记/base.md')!);
  }
  if(command==='reset')await d.sync.resetPrivateNotes();
  if(command==='install'){
    const temporary=dir+'.downloads/new.part';await d.vault.write(temporary,encode('NEW'));
    await replaceOrEvict(d.vault,dir+'.downloads',digest(publicStoreId(d.config)),'assets/file.pdf',{size:3,sha256:digest('OLD')},()=>{},
      {temporary,size:3,sha256:digest('NEW')});
  }
  if(cut)throw Error('cut not reached '+cut+' '+JSON.stringify([d.phases,d.notices]));
  d.sync.stop();await hold('done');
}
run().catch(error=>process.send!(String(error.stack)));
