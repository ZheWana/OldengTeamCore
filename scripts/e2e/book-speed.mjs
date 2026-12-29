import assert from 'node:assert/strict';

// Measure within the renderer, without CDP round trips or the test runner's polling delay.
export async function timedBook(evaluate,selector,format) {
  return evaluate(`new Promise((resolve,reject)=>{
    const button=document.querySelector(${JSON.stringify(selector)});
    let setupMs,loadMs;
    const observer=new MutationObserver(()=>{
      const v=app.workspace.activeLeaf?.view?.contentEl?.querySelector('.tc-reader-viewport');
      if(!v) return;
      setupMs??=performance.now()-start;
      const timing=app.workspace.activeLeaf.view.timing;
      if(timing)loadMs??=timing.start-start;
      if(v.querySelector('.tc-reader-download')) download=true;
      if(v.dataset.cache && sourceMs===undefined) sourceMs=performance.now()-start;
      if(!v.querySelector('${format==='PDF'?'.tc-pdf-stage canvas':'article[data-spine]'}')) return;
      const ms=performance.now()-start;
      observer.disconnect();clearTimeout(timeout);
      resolve({ms:+ms.toFixed(1),sourceMs:+sourceMs.toFixed(1),setupMs,loadMs,statMs:timing?.statMs,migrateMs:timing?.migrateMs,cache:v.dataset.cache,source:v.dataset.source,download});
    });
    observer.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['data-cache']});
    const timeout=setTimeout(()=>{observer.disconnect();reject(Error('No ${format} first page'))},25000);
    let sourceMs,download=false;
    const start=performance.now();button.click();
  })`);
}

export function verifyReopen(cold,warm,disk=false) {
  console.log('Book timing',JSON.stringify({cold,warm}));
  assert.equal(cold.cache,'miss');assert.equal(warm.cache,'hit');
  if(disk) assert.equal(cold.source,'disk');
  assert.equal(warm.download,false);
  assert.ok(warm.ms<50,`Expected first page in <50 ms after reopening: ${JSON.stringify(warm)}`);
  return {cold,warm};
}
