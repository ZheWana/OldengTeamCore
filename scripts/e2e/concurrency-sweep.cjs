// node scripts/bench-attachments.cjs current s3,webdav,rclone 3 TEMP_ROOT ASSETS --allow-desktop --sweep NEW_REPORT.jsonl
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');
const rounds = Number(process.argv[4]);
const report = process.argv[9];
const fine = process.argv[10] === '--fine';
const limits = fine ? ['default',5,6,7,8,10,12] : ['default', 2, 4, 6, 8, 12, 16, 24, 32];
const latencies = fine ? [0, 60, 120] : [0, 60];

// The disposable vault uses the production bundle. Override the shared pool
// and producer limit only in this test instance, never in persisted settings.
exports.prepare = () => {
  assert.equal(process.argv[2], 'current');
  assert.ok(Number.isInteger(rounds) && rounds > 0);
  fs.writeFileSync(report, '', {flag:'wx'});
};

exports.meter = () => ({
  active:false,
  begin(ms){ Object.assign(this,{active:true,ms,peak:0,running:0,get:0,head:0,errors:0,openGet:0,peakGet:0}); },
  serve(req,res,handler){
    if(req.method==='GET')this.get++;else if(req.method==='HEAD')this.head++;else this.errors++;
    this.peak=Math.max(this.peak,++this.running);
    if(req.method==='GET'){
      this.peakGet=Math.max(this.peakGet,++this.openGet);
      res.once('finish',()=>{this.openGet--});
    }
    res.once('close',()=>{ this.running--; if(!res.writableFinished||res.statusCode>=400)this.errors++; });
    if(this.ms)setTimeout(()=>handler(req,res),this.ms);else handler(req,res);
  }
});

exports.run = async ({provider, desktop,evaluate,action,c,files,byPath,meter,digest}) => {
  const paths=JSON.stringify(files.map(byPath));
  const defaultCap=await evaluate(`${c}.attachments.transfers.concurrency`);
  assert.ok(Number.isInteger(defaultCap) && defaultCap>0);
  const expected=files.reduce((n,f)=>n+Math.max(1,Math.ceil(f.size/8388608)),0);
  const trial=async (round,ms,cap)=>{
    await action(`(async()=>{for(const p of ${paths})await app.vault.adapter.remove(p)})()`);
    await delay(450);
    meter.begin(ms);
    await action(`(async()=>{
      const sync=${c};let active=0,lag=0,prev=performance.now();
      sync.attachments.transfers.pool.concurrency=${cap==='default'?defaultCap:cap};
      const timer=setInterval(()=>{const now=performance.now();lag=Math.max(lag,now-prev-25);prev=now;
        active=Math.max(active,sync.attachmentStatus().jobs.filter(j=>j.phase==='transferring').length)},25);
      const start=performance.now();try{await sync.downloadAllAttachments()}
      finally{window.__sample={elapsed:performance.now()-start,active,lag};clearInterval(timer)}
    })()`);
    meter.active=false;
    const sample=await evaluate('window.__sample');
    assert.equal(meter.errors,0);assert.equal(meter.get,expected);
    assert.equal(desktop.runtimeExceptions.length,0);
    for(const f of files)assert.ok(fs.readFileSync(desktop.path(byPath(f))).equals(Buffer.from(f.data)));
    const row={provider,round,ms,cap,defaultCap,...sample,peak:meter.peak,peakGet:meter.peakGet,get:meter.get,head:meter.head,verified:files.length,digest};
    fs.appendFileSync(report,JSON.stringify(row)+'\n');
    console.log(provider,round,ms,cap,Math.round(sample.elapsed),meter.peak);
  };
  await trial(0,0,'default');
  // Counterbalance time drift and thermal effects; never overlap two trials.
  for(let round=1;round<=rounds;round++){
    const order=[...limits];let seed=round*177+(fine?991:31);
    for(let i=order.length-1;i>0;i--){seed=seed*16807%2147483647;const j=seed%(i+1);[order[i],order[j]]=[order[j],order[i]];}
    for(const ms of (round%2?latencies:[...latencies].reverse()))for(const cap of order)await trial(round,ms,cap);
  }
};
