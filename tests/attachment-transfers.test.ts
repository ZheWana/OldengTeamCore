import { describe, expect, it, vi } from "vitest";
import { TransferPool, TransferCancelled, YieldTransfer, type Attempt, type Priority } from "../src/attachment-transfer-machine";
import { S3HttpError,S3Transport } from "../src/s3";
import { AttachmentTransfers } from "../src/attachment-transfers";
import { DEFAULT_SETTINGS } from "../src/types";
import { ObjectVersionChanged, readRanges } from "../src/transfer-range";
import * as obsidian from "obsidian";
import { createAttachmentStore } from "../src/attachment-store";
import { sha256Hex } from "../src/crypto";
import { logger,settings,encode } from "./sync-fixtures";
import { createEmptyManifest } from "../src/manifest";
import { pair } from "./device-pair";

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

function get(key: string, run: (attempt: Attempt) => Promise<object>, priority: Priority = 0) {
  return { key, run, direction: "download" as const, large: false, priority, size: 100 };
}

describe("shared range reader", () => {
  it("uses mixed-case WebDAV length, range and version headers without decoding binary bodies",async()=>{
    const bytes=encode("abc"),hash=await sha256Hex(bytes);
    const response={status:200,headers:{"Content-Length":"3","Content-Range":"bytes 0-2/3",ETag:'"one"'},arrayBuffer:bytes,
      get text():string {throw Error("binary text access");},get json(){throw Error("binary JSON access");}};
    const request=vi.spyOn(obsidian,"requestUrl").mockResolvedValueOnce(response)
      .mockResolvedValueOnce(Object.create(response,{status:{value:206}}));
    try{
      const store=createAttachmentStore(settings({attachmentStorageProvider:"webdav",attachmentWebdavUrl:"https://example.test/"}),logger);
      await store.ensureUploaded(hash,bytes,"application/octet-stream");
      const sink=vi.fn(async()=>{});
      await store.downloadInChunks(hash,3,sink);
      expect(sink).toHaveBeenCalledWith(bytes,0,3,'"one"');
      expect(request.mock.calls.map(([arg])=>typeof arg==="string"?"GET":arg.method)).toEqual(["HEAD","GET"]);
    }finally{request.mockRestore();}
  });
  it.each([
    ["bytes 0-1/4", 2], ["bytes 2-3/5", 2], ["bytes 2-3/4", 1], ["bytes 2-3/*", 2]
  ] as const)("rejects inconsistent suffix %s (%i bytes) before delivery", async (range, length) => {
    const onChunk = vi.fn(async () => {});
    await expect(readRanges({ size: 4, start: 2, onChunk, invalid: () => new Error("bad range"),
      get: async () => ({ headers: { "content-range": range }, arrayBuffer: new ArrayBuffer(length) })
    })).rejects.toThrow("bad range");
    expect(onChunk).not.toHaveBeenCalled();
  });

  it("stops before staging a second version even if the server ignores If-Match", async () => {
    const requests: Record<string, string>[] = [];
    const onChunk = vi.fn(async () => {});
    await expect(readRanges({ size: 4, chunkSize: 2, onChunk, invalid: () => new Error("bad range"),
      get: async headers => {
        const first = requests.push(headers) === 1;
        return { headers: { "content-range": first ? "bytes 0-1/4" : "bytes 2-3/4", etag: first ? '"one"' : '"two"' }, arrayBuffer: new ArrayBuffer(2) };
      }
    })).rejects.toBeInstanceOf(ObjectVersionChanged);
    expect(requests[1]).toEqual({ range: "bytes=2-3", "if-match": '"one"' });
    expect(onChunk).toHaveBeenCalledOnce();
  });
});

describe("public attachment transfer leases", () => {
  it.each([undefined,"10","11","120"])("uses real import backoff or exits a long server cooldown (%s)",async retryAfter=>{
    const {a}=await pair(false);
    const data=encode("abc"),sha256=await sha256Hex(data),path=`assets/tc-sha256-${sha256}.bin`;
    const after=createEmptyManifest();
    after.files[path]={sha256,size:3,mime:"application/octet-stream",uploadedBy:"other",uploadedAt:"2026-01-01T00:00:00Z"};
    const error=new S3HttpError("GET",path,503,"Unavailable",undefined,retryAfter);
    const times:number[]=[];
    const download=vi.spyOn(S3Transport.prototype,"download").mockImplementation(async()=>{
      if(times.push(Date.now())<=2)throw error;
      return data;
    });
    vi.useFakeTimers({toFake:["Date","setTimeout","clearTimeout"]});
    const timers=[gate(),gate()];
    const schedule=window.setTimeout;
    const spy=vi.spyOn(window as Window,"setTimeout").mockImplementation((fn,ms,...args)=>{
      const id=schedule(fn,ms,...args);
      timers[spy.mock.calls.length-1]?.open();
      return id;
    });
    try {
      const run=a.sync["materializeRemoteAttachments"](createEmptyManifest(),after,{deferRetryableFailures:true});
      if(Number(retryAfter)>10){
        await expect(run).rejects.toBe(error);expect(times).toHaveLength(1);
      }else{
        for(const timer of timers){
          await timer.wait;
          await vi.advanceTimersToNextTimerAsync();
        }
        await run;
        expect(times.map(t=>t-times[0])).toEqual(retryAfter==="10"?[0,10000,20000]:[0,1000,4000]);
        await a.check(path,"abc");
      }
    }finally{spy.mockRestore();vi.useRealTimers();download.mockRestore();}
  });
  it("shares 20 requests, releases a cancelled reader and allows a transaction to install before the queue opens", async () => {
    const network = gate(), queue = gate(), pool = new TransferPool();
    const dispose = vi.fn(async () => undefined);
    const fetch = vi.fn(async (attempt: Attempt) => { await network.wait; attempt.verifying(); return { dispose }; });
    const cancel = new AbortController();
    const readers = Array.from({ length: 19 }, (_, i) => pool.use({ ...get("object", fetch), signal: i ? undefined : cancel.signal }, () => queue.wait));
    const transaction = pool.use(get("object", fetch), async () => "installed");
    cancel.abort();
    await expect(readers.shift()).rejects.toBeInstanceOf(TransferCancelled);
    network.open();
    expect(await transaction).toBe("installed");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(dispose).not.toHaveBeenCalled();
    queue.open();
    await Promise.all(readers);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(pool.snapshot()).toEqual([]);
  });

  it("fills all six slots during a bulk download and promotes shared work at the next vacancy", async () => {
    const pool = new TransferPool(), block = gate(), order: string[] = [];
    const request = (key: string, priority: Priority) => pool.use(get(key, async attempt => {
      order.push(key); await block.wait; attempt.verifying(); return {};
    }, priority), async () => undefined);
    const all = ["a", "b", "c", "d", "e", "f", "g", "h"].map(k => request(k, 2));
    all.push(request("h", 0));
    expect(order).toEqual(["a", "b", "c", "d", "e", "f"]);
    block.open(); await Promise.all(all);
    expect(order).toEqual(["a", "b", "c", "d", "e", "f", "h", "g"]);
  });

  it("revokes old callbacks across A → B → A and credential rotation", () => {
    const settings = { ...DEFAULT_SETTINGS, s3Bucket: "a" };
    const transfers = new AttachmentTransfers(() => settings);
    const initial = transfers.refresh();
    settings.s3Bucket = "b"; transfers.refresh(); settings.s3Bucket = "a";
    expect(() => transfers.assert(initial, settings)).toThrow(TransferCancelled);
    const current = transfers.refresh(); settings.s3SecretKey = "rotated";
    expect(() => transfers.assert(current, settings)).toThrow(TransferCancelled);
  });

  it("yields a large background download at a checkpoint and resumes after foreground work", async () => {
    const pool = new TransferPool(), chunk = gate(), order: string[] = [];
    const background = pool.use({ ...get("bulk", async attempt => {
      order.push("bulk"); await chunk.wait;
      if (attempt.yieldToForeground?.()) throw new YieldTransfer();
      attempt.verifying(); return {};
    }, 2), large: true }, async () => undefined);
    const reader = pool.use({ ...get("reader", async attempt => {
      order.push("reader"); attempt.verifying(); return {};
    }), large: true }, async () => undefined);
    chunk.open(); await Promise.all([reader, background]);
    expect(order).toEqual(["bulk", "reader", "bulk"]);
  });

  it("does not deadlock required work when four staged installers are waiting on SyncQueue", async () => {
    const pool = new TransferPool(), queue = gate(), staged = gate();
    let count = 0;
    const fetch = async (attempt: Attempt) => { attempt.verifying(); return { data: new ArrayBuffer(100) }; };
    const jobs = [1, 2, 3, 4].map(n => pool.use(get(String(n), fetch), async payload => {
      payload.claim!();
      if (++count === 4) staged.open();
      await queue.wait;
    }));
    await staged.wait;
    const deferred = vi.fn(fetch);
    const extra = pool.use(get("extra", deferred, 2), async () => undefined);
    await pool.use({ ...get("required", fetch), required: true }, async () => undefined);
    expect(deferred).not.toHaveBeenCalled();
    queue.open(); await Promise.all([...jobs, extra]);
    expect(deferred).toHaveBeenCalledTimes(1);
  });

  it("rejects old upload and download producers before they can enter a new pool",async()=>{
    const settings={...DEFAULT_SETTINGS,s3Bucket:"one"};
    const transfers=new AttachmentTransfers(()=>settings);
    const epoch=transfers.refresh();
    const send=vi.fn(),download=vi.fn(),deliver=vi.fn();
    settings.s3Bucket="two";
    await expect(transfers.upload(epoch,"a",1,send)).rejects.toBeInstanceOf(TransferCancelled);
    await expect(transfers.download(epoch,{} as never,"root",{download} as never,{sha256:"a",size:1} as never,0,undefined,deliver)).rejects.toBeInstanceOf(TransferCancelled);
    expect(send).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });

  it("observes Retry-After across objects without sleeping in a locked transaction", async () => {
    const settings = { ...DEFAULT_SETTINGS, s3Bucket: "one" };
    const transfers = new AttachmentTransfers(() => settings);
    await expect(transfers.upload(transfers.refresh(), "a", 1, async () => { throw new S3HttpError("PUT", "a", 429, undefined, undefined, "30"); })).rejects.toThrow("429");
    const another = vi.fn(async () => undefined);
    await expect(transfers.upload(transfers.refresh(), "b", 1, another)).rejects.toThrow("RetryLater");
    expect(another).not.toHaveBeenCalled();
    settings.s3Bucket = "two";
    await transfers.upload(transfers.refresh(), "b", 1, another);
    expect(another).toHaveBeenCalledOnce();
  });

  it("uses an HTTP date as an absolute deadline and reopens the public pool at expiry", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      const transfers = new AttachmentTransfers(() => DEFAULT_SETTINGS);
      const unavailable = new S3HttpError("GET", "a", 503, undefined, undefined, "Thu, 01 Jan 2026 00:00:05 GMT");
      await expect(transfers.upload(transfers.refresh(), "a", 1, async () => { throw unavailable; })).rejects.toBe(unavailable);
      const send = vi.fn(async () => undefined);
      vi.advanceTimersByTime(4999);
      await expect(transfers.upload(transfers.refresh(), "b", 1, send)).rejects.toThrow("RetryLater");
      vi.advanceTimersByTime(1);
      await transfers.upload(transfers.refresh(), "b", 1, send);
      expect(send).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
});
