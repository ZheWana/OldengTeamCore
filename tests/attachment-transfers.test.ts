import { describe, expect, it, vi } from "vitest";
import { TransferPool, TransferCancelled, YieldTransfer, type Attempt, type Priority } from "../src/attachment-transfer-machine";
import { S3HttpError } from "../src/s3";
import { AttachmentTransfers } from "../src/attachment-transfers";
import { DEFAULT_SETTINGS } from "../src/types";
import { ObjectVersionChanged, readRanges } from "../src/transfer-range";

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

function get(key: string, run: (attempt: Attempt) => Promise<object>, priority: Priority = 0) {
  return { key, run, direction: "download" as const, large: false, priority, size: 100 };
}

describe("shared range reader", () => {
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

  it("observes Retry-After across objects without sleeping in a locked transaction", async () => {
    const settings = { ...DEFAULT_SETTINGS, s3Bucket: "one" };
    const transfers = new AttachmentTransfers(() => settings);
    await expect(transfers.upload("a", 1, async () => { throw new S3HttpError("PUT", "a", 429, undefined, undefined, "30"); })).rejects.toThrow("429");
    const another = vi.fn(async () => undefined);
    await expect(transfers.upload("b", 1, another)).rejects.toThrow("RetryLater");
    expect(another).not.toHaveBeenCalled();
    settings.s3Bucket = "two";
    await transfers.upload("b", 1, another);
    expect(another).toHaveBeenCalledOnce();
  });

  it("uses an HTTP date as an absolute deadline and reopens the public pool at expiry", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      const transfers = new AttachmentTransfers(() => DEFAULT_SETTINGS);
      const unavailable = new S3HttpError("GET", "a", 503, undefined, undefined, "Thu, 01 Jan 2026 00:00:05 GMT");
      await expect(transfers.upload("a", 1, async () => { throw unavailable; })).rejects.toBe(unavailable);
      const send = vi.fn(async () => undefined);
      vi.advanceTimersByTime(4999);
      await expect(transfers.upload("b", 1, send)).rejects.toThrow("RetryLater");
      vi.advanceTimersByTime(1);
      await transfers.upload("b", 1, send);
      expect(send).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
});
