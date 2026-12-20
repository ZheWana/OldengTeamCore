import {it,expect} from 'vitest';
import {minimize} from './sync-lab/minimize';
import {Ledger} from './sync-lab/oracle';

it('reduces a trace to the same lost-generation check, ignoring broken prerequisites',async()=>{
  const trace=['inspect','create','read','delete','restart','rewrite','inspect','ack','noise'];
  const run=async(steps:string[])=>{
    const l=new Ledger();let ticket,live=false;
    for(const step of steps){
      if(step==='create'){l.record('a','doc',Buffer.from('old'));live=true;}
      if(step==='delete'){
        if(!live)throw Error('missing prerequisite');ticket=l.record('a','doc',null);
      }
      if(step==='rewrite')l.record('a','doc',Buffer.from('new'));
      if(step==='ack'&&ticket)l.retire(ticket,null);
    }
  };
  expect(await minimize(trace,run)).toEqual(['create','delete','rewrite','ack']);
  await expect(minimize(['create','delete','ack'],run)).rejects.toThrow('no longer fails');
});
