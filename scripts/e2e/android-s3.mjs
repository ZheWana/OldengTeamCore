import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const root = '/fixture/oldeng-team-core-private/v1/';
const index = root+'index.json';

// Loopback only. Seed independent downloads and verify the client uploads against
// the original host bytes, including the completed multipart object.
export function androidS3(downloads) {
  const size=downloads.get('assets/returned.pdf').length, chunk=2*1024*1024;
  const expectedRanges=Array.from({length:Math.ceil(size/chunk)},(_,i)=>[i*chunk,Math.min((i+1)*chunk,size)-1]);
  const objects = new Map(), parts = new Map(), entries = {};
  const stats = { putPeak:0, getPeak:0, parts:[], ranges:[], commits:0, errors:[], requests:[] };
  const active = { GET:0, PUT:0 };
  let gate;
  function hold(match) {
    let release;
    const ready = new Promise(resolve=>{release=resolve;});
    gate = { match, ready };
    return () => { gate=undefined; release(); };
  }
  for (const [name,bytes] of downloads) {
    const key = root+'files/'+Buffer.from(name).toString('base64url');
    entries[name] = {sha256:digest(bytes),size:bytes.length,updatedAt:Date.now(),objectKey:key.slice('/fixture/'.length)};
    objects.set(key,bytes);
  }
  objects.set(index,Buffer.from(JSON.stringify({version:1,entries})));
  const etag = bytes => `"${digest(bytes)}"`;
  async function request(req,res) {
    const {pathname:key,searchParams:q}=new URL(req.url,'http://localhost');
    const reply=(status,bytes='',headers={})=>{res.writeHead(status,{'content-length':Buffer.byteLength(bytes),...headers});res.end(bytes);};
    if (!key.startsWith(root)) return reply(404);
    const old=objects.get(key), method=req.method;
    if (gate?.match(method,key===index)) await gate.ready;
    stats.requests.push(method+(q.size?' '+q.toString():'')+(method==='HEAD'?(old?' hit':' miss'):''));
    const chunks=[];
    for await(const chunk of req) chunks.push(chunk);
    const body=Buffer.concat(chunks);
    if (method==='HEAD') return old ? reply(200,'',{'content-length':old.length,'x-amz-meta-sha256':digest(old),etag:etag(old)}) : reply(404);
    if (method==='POST' && q.has('uploads')) {
      parts.set(key,[]);
      return reply(200,'<InitiateMultipartUploadResult><UploadId>mumu</UploadId></InitiateMultipartUploadResult>');
    }
    if (method==='POST' && q.get('uploadId')==='mumu') {
      objects.set(key,Buffer.concat(parts.get(key)));
      parts.delete(key);
      return reply(200,'<CompleteMultipartUploadResult/>');
    }
    if (method==='PUT' && q.has('partNumber')) {
      assert.equal(active.PUT,0);
      const list=parts.get(key);
      assert.equal(Number(q.get('partNumber')),list.length+1);
      list.push(body);stats.parts.push(body.length);
      return reply(200,'',{etag:etag(body)});
    }
    if (method==='GET' && req.headers.range) {
      assert.equal(active.GET,0);
      if (!old) {
        assert.equal(req.headers.range,'bytes=0-0');
        return reply(404,'<Error><Code>NoSuchKey</Code></Error>',{'content-type':'application/xml'});
      }
      const [,start,end]=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range).map(Number);
      assert.ok(old && start<=end && end<old.length);
      stats.ranges.push([start,end]);
      return reply(206,old.subarray(start,end+1),{'content-range':`bytes ${start}-${end}/${old.length}`,etag:etag(old)});
    }
    if (key===index && method==='PUT') {
      if(req.headers['if-match']!==etag(old)) return reply(412);
      assert.equal(parts.size,0);assert.equal(active.PUT,0);
      stats.commits++;
    } else if (key!==index && (method==='GET'||method==='PUT')) {
      // Model WAN latency to measure concurrent requests at the remote boundary.
      const metric=method==='GET'?'getPeak':'putPeak';
      stats[metric]=Math.max(stats[metric],++active[method]);
      try { await delay(350); } finally { active[method]--; }
    }
    if(method==='PUT'){objects.set(key,body);return reply(200,'',{etag:etag(body)});}
    if(method==='GET' && old)return reply(200,old,{etag:etag(old)});
    return reply(404);
  }
  const server=createServer((req,res)=>request(req,res).catch(e=>{stats.errors.push(e.message);res.writeHead(400);res.end();}));
  return {server,stats,hold,rangeCount:expectedRanges.length,verify(uploads){
    assert.deepEqual(stats.errors,[]);
    const manifest=JSON.parse(objects.get(index)).entries;
    for(const [name,bytes] of uploads){
      assert.equal(manifest[name]?.sha256,digest(bytes),name);
      assert.equal(digest(objects.get('/fixture/'+manifest[name].objectKey)),digest(bytes),name);
    }
    assert.equal(stats.commits,1);assert.equal(stats.putPeak,4);assert.equal(stats.getPeak,4);
    assert.deepEqual(stats.parts,[8388608,uploads.get('assets/ocean.epub').length-8388608,8388608,uploads.get('assets/tide.pdf').length-8388608]);
    assert.deepEqual(stats.ranges.slice().sort((a,b)=>a[0]-b[0]),expectedRanges);
  }};
}
