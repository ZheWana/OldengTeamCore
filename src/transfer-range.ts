import { createSHA256 } from "hash-wasm";
import { DOWNLOAD_CHUNK_SIZE } from "./constants";

export interface DownloadPrefix {
  offset: number;
  etag?: string;
  replay(consume: (bytes: Uint8Array) => void): Promise<void>;
}
export type ChunkDownloadTarget = (chunk: ArrayBuffer, offset: number, total: number, etag?: string) => Promise<void>;
export type ChunkUploadSource = (onChunk: ChunkDownloadTarget) => Promise<void>;

export class ObjectVersionChanged extends Error {
  constructor() { super("远端附件版本已变更，请重新下载"); }
}

export function strongEtag(value?: string): string | undefined {
  return value && /^"[!#-~]{0,1024}"$/.test(value) ? value : undefined;
}

interface RangeResponse { headers: Record<string, string>; arrayBuffer: ArrayBuffer }

interface RangeRead {
  size: number;
  chunkSize?: number;
  concurrency?: number;
  signal?: AbortSignal;
  start?: number;
  etag?: string;
  onChunk: ChunkDownloadTarget;
  // Providers handle signing and HTTP errors, returning only 206 responses.
  get: (headers: Record<string, string>, signal: AbortSignal) => Promise<RangeResponse>;
  invalid: () => Error;
  verifyUnknownTotal?: () => Promise<void>;
}

// Obsidian's native HTTP calls may finish after cancellation. Detach the
// listener on every exit and leave the native promise observed.
async function waitForRead<T>(read: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("分片下载已取消"));
    signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([read, cancelled]); }
  finally { signal.removeEventListener("abort", abort); }
}

/** No bytes reach staging until the range, byte count and object version agree. */
export async function readRanges({ size, chunkSize = DOWNLOAD_CHUNK_SIZE, concurrency = 3, start = 0,
  etag, signal, onChunk, get, invalid, verifyUnknownTotal }: RangeRead): Promise<void> {
  if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(start) || start < 0 || start > size
    || !Number.isSafeInteger(chunkSize) || chunkSize <= 0 || !Number.isSafeInteger(concurrency) || concurrency <= 0) throw invalid();
  const controller = new AbortController();
  const stopped = controller.signal;
  const cancel = () => controller.abort(signal?.reason);
  signal?.throwIfAborted();
  signal?.addEventListener("abort", cancel, { once: true });
  let verified = false;
  const validate = async (offset: number, response: RangeResponse) => {
    const end = Math.min(offset + chunkSize, size) - 1;
    const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(response.headers["content-range"] ?? "");
    if (!range || Number(range[1]) !== offset || Number(range[2]) !== end || response.arrayBuffer.byteLength !== end - offset + 1) throw invalid();
    if (range[3] === "*") {
      if (!verifyUnknownTotal) throw invalid();
      if (!verified) await waitForRead(verifyUnknownTotal(), stopped);
      verified = true;
    } else if (Number(range[3]) !== size) throw invalid();
    const returned = strongEtag(response.headers.etag);
    if (etag && returned && etag !== returned) throw new ObjectVersionChanged();
    etag ??= returned;
    stopped.throwIfAborted();
    if (etag) await onChunk(response.arrayBuffer, offset, size, etag);
    else await onChunk(response.arrayBuffer, offset, size);
  };
  const pending: Promise<RangeResponse>[] = [];
  let next = start;
  try {
    for (let offset = start; offset < size; offset += chunkSize) {
      // Probe once without a validator. Completed but uncommitted bodies count
      // against the same window as native requests still in flight.
      const limit = etag ? concurrency : 1;
      while (pending.length < limit && next < size) {
        stopped.throwIfAborted();
        const end = Math.min(next + chunkSize, size) - 1;
        const request = get({ range: `bytes=${next}-${end}`, ...(etag ? { "if-match": etag } : {}) }, stopped);
        // Observe every rejection immediately, even behind a stalled head.
        void request.catch((error: unknown) => controller.abort(error));
        pending.push(request);
        next = end + 1;
      }
      stopped.throwIfAborted();
      const response = await waitForRead(pending.shift()!, stopped);
      stopped.throwIfAborted();
      // Never interrupt an append/journal update. Only this consumer writes.
      await validate(offset, response);
      stopped.throwIfAborted();
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    if (pending.length) controller.abort();
  }
}

/** Public object digests cover both the verified checkpoint and the new suffix. */
export async function verifyDownload(hash: string, prefix: DownloadPrefix | undefined, onChunk: ChunkDownloadTarget,
  read: (sink: ChunkDownloadTarget) => Promise<void>, mismatch: () => Error): Promise<void> {
  const hasher = await createSHA256();
  hasher.init();
  await prefix?.replay(bytes => hasher.update(bytes));
  await read(async (...args) => {
    hasher.update(new Uint8Array(args[0]));
    await onChunk(...args);
  });
  if (hasher.digest() !== hash.toLowerCase()) throw mismatch();
}
