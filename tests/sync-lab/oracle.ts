import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';

export const digest=(data:Buffer|string)=>createHash('sha256').update(data).digest('hex');
export const disk=(root:string,path:string)=>existsSync(join(root,path))?readFileSync(join(root,path)):null;
export const json=(root:string,path:string)=>JSON.parse(disk(root,path)!.toString());
export function ledgerEntries(bytes:Buffer){
  const text=bytes.toString(),blocks=[...text.matchAll(/^```team-core-reading\r?\n([\s\S]*?)\r?\n```$/gm)];
  assert.equal(blocks.length,1,'one managed reading block');
  assert.ok(!text.includes('<!-- team-core:reading-ledger-'),'no duplicate legacy data');
  return JSON.parse(blocks[0][1]);
}
export const dir='.obsidian/plugins/team-core/';
export const statePath=dir+'private-sync-state.json';
export const transaction=dir+'private-sync-transaction.json';
export const key='/oldeng-team-core-private/v1/index.json';
export const indexOfDav=(files:Map<string,Buffer>)=>JSON.parse(files.get(key)?.toString()??'{"entries":{}}').entries;
export function references(index:Buffer,files:Map<string,Buffer>){
  const {entries}=JSON.parse(index.toString());
  for(const path of Object.keys(entries)){
    const entry=entries[path];if(entry.deletedAt)continue;
    const object=files.get('/'+entry.objectKey);
    assert.ok(object&&object.length===entry.size&&digest(object)===entry.sha256,`bad reference ${path}`);
  }
}
export function pending(state:{pendingPaths?:string[]},path:string){assert.ok(state.pendingPaths?.includes(path),`lost pending ${path}`);}
export function timeline(actual:number[],expected:number[]){assert.deepEqual(actual.map(t=>t-actual[0]),expected,'retry timeline');}
export function exact(value:Buffer|null|undefined,expected:Buffer|null,path:string){
  assert.ok(expected===null?value===null:!!value&&value.equals(expected),`byte mismatch ${path}: ${value?.length} vs ${expected?.length}`);
}
export function git(root:string,args:string[],input?:Buffer){
  return execFileSync('git',['--no-optional-locks','-C',root,...args],{input,windowsHide:true,maxBuffer:128*1024*1024});
}
export const oid=(root:string,ref='HEAD')=>git(root,['rev-parse',ref]).toString().trim();
export function tree(root:string,ref='HEAD'){
  const index=ref===':index';
  const rows=git(root,index?['ls-files','--stage','-z']:['ls-tree','-rz',ref]).toString().split('\0').filter(Boolean);
  const entries=rows.map(row=>{
    const tab=row.indexOf('\t'),fields=row.slice(0,tab).split(' ');
    if(index)assert.equal(fields[2],'0',`unmerged ${row}`);
    return {path:row.slice(tab+1),oid:fields[index?1:2]};
  });
  const blobs=new Map<string,Buffer>();
  if(!entries.length)return blobs;
  const batch=git(root,['cat-file','--batch'],Buffer.from(entries.map(e=>e.oid+'\n').join('')));
  let i=0;
  for(const entry of entries){
    const end=batch.indexOf(10,i),[hash,kind,len]=batch.toString('ascii',i,end).split(' ');
    assert.equal(hash,entry.oid);assert.equal(kind,'blob');i=end+1;
    blobs.set(entry.path,batch.subarray(i,i+Number(len)));i+=Number(len)+1;
  }
  assert.equal(i,batch.length);return blobs;
}
export function publicTree(blobs:Map<string,Buffer>){
  for(const [path,bytes] of blobs){
    assert.doesNotMatch(path,/^(私人笔记\/|\.obsidian\/plugins\/team-core\/)|(?:^|\/)\.downloads\//);
    for(const marker of ['PRIVATE_ONLY_','team-secret','reading_minutes:','type: book-annotation','reading-ledger','team-core:reading-ledger','team-core-reading'])assert.ok(!bytes.includes(marker),`cross-area ${path}`);
  }
}

/** Snapshot DAV before receive-pack. A later PUT cannot justify an earlier push.
 * Enumerate all newly reachable parents, including intermediate and side commits. */
export class Publications {
  readonly commits:{oid:string;blobs:Map<string,Buffer>}[]=[];
  private failures:unknown[]=[];
  private previous?:string;
  constructor(private bare:string,private files:Map<string,Buffer>){}
  receive(){
    const objects=new Map([...this.files].filter(([path])=>path.startsWith('/public/')));
    return ()=>{
      try{
        publicTree(objects);
        const head=git(this.bare,['branch','--format=%(objectname)','--list','main']).toString().trim();
        if(!head||head===this.previous){this.previous=head;return;}
        const revs=git(this.bare,['rev-list','--reverse','--topo-order',this.previous?`${this.previous}..${head}`:head]);
        for(const commit of revs.toString().trim().split('\n').filter(Boolean)){
          const blobs=tree(this.bare,commit);this.commits.push({oid:commit,blobs});publicTree(blobs);
          const manifest=blobs.get('.team/assets-manifest.json');if(!manifest)continue;
          const entries:Record<string,{sha256:string;size:number}>=JSON.parse(manifest.toString()).files;
          for(const [path,entry] of Object.entries(entries)){
            const bytes=objects.get('/public/oldeng-team-core-attachments/v1/sha256/'+entry.sha256);
            assert.ok(bytes&&bytes.length===entry.size&&digest(bytes)===entry.sha256,`bad public reference ${path} at ${commit}`);
          }
        }
        this.previous=head;
      }catch(error){this.failures.push(error);}
    };
  }
  verify(){if(this.failures.length)throw this.failures[0];}
}

export type Ticket={device:string;path:string;generation:number;confirmation:string};
type Intent=Ticket & {bytes:Buffer|null};

/** Only user actions create intentions. Acknowledging an old generation must
 * never clear a new edit, even for identical content at the same path. */
export class Ledger {
  private generation=0;
  readonly writes=new Map<string,Intent>();
  readonly latest=new Map<string,Intent>();
  readonly history:(Ticket & {length:number|null;hash:string|null})[]=[];
  readonly retired:number[]=[];
  record(device:string,path:string,bytes:Buffer|null,confirmation='event'):Ticket{
    const ticket={device,path,generation:++this.generation,confirmation};
    const intent={...ticket,bytes:bytes&&Buffer.from(bytes)};
    this.writes.set(device+':'+path,intent);this.latest.set(path,intent);
    this.history.push({...ticket,length:bytes?.length??null,hash:bytes&&digest(bytes)});
    return ticket;
  }
  private pending(ticket:Ticket){
    const {device,path,generation,confirmation}=ticket,w=this.writes.get(device+':'+path);
    assert.ok(w&&w.generation===generation&&w.confirmation===confirmation,`unauthorized generation ${device}:${path}:${generation}`);
    return w;
  }
  deletion(ticket:Ticket){
    assert.equal(this.pending(ticket).bytes,null,`false deletion ${ticket.path}`);
  }
  verify(device:string,root:string){
    for(const w of this.writes.values())if(w.device===device)exact(disk(root,w.path),w.bytes,`${w.path} G${w.generation}`);
  }
  retire(ticket:Ticket,observed:Buffer|null){
    const w=this.pending(ticket);
    if(observed===null)this.deletion(ticket);
    exact(observed,w.bytes,w.path);this.writes.delete(w.device+':'+w.path);this.retired.push(w.generation);
  }
}
