/** Match the original failing check, not a missing prerequisite introduced by
 * reduction. The replay wrapper has a variable JSON message; use its cause. */
function signature(error:unknown){
  if(!(error instanceof Error))throw error;
  const cause=error.cause instanceof Error?error.cause:error;
  const site=cause.stack?.split('\n').find(line=>/\bat .*tests[\\/]sync-/.test(line));
  return [cause.name,cause.message.split('\n')[0],site].join('|');
}

export async function minimize<T>(steps:T[],run:(candidate:T[])=>Promise<void>){
  async function failure(candidate:T[]){
    try{await run(candidate);}catch(error){return signature(error);}
    return undefined;
  }
  const target=await failure(steps);
  if(!target)throw Error('trace no longer fails');
  let current=steps,partitions=2;
  while(current.length>1){
    const width=Math.ceil(current.length/partitions);
    let reduced=false;
    // Try removing the suffix first, then internal chunks. End at width 1.
    for(let end=current.length;end>0;end-=width){
      const candidate=current.slice(0,Math.max(0,end-width)).concat(current.slice(end));
      if(await failure(candidate)!==target)continue;
      current=candidate;partitions=Math.max(2,partitions-1);reduced=true;break;
    }
    if(!reduced){if(width===1)break;partitions=Math.min(current.length,partitions*2);}
  }
  if(await failure(current)!==target)throw Error('unstable failure during minimization');
  return current;
}
