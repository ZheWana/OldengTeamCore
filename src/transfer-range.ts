import { createSHA256 } from "hash-wasm";
import { TRANSFER_CHUNK_SIZE } from "./constants";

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

interface RangeRead {
  size: number;
  chunkSize?: number;
  start?: number;
  etag?: string;
  onChunk: ChunkDownloadTarget;
  // Providers handle signing and HTTP errors, returning only 206 responses.
  get: (headers: Record<string, string>) => Promise<{ headers: Record<string, string>; arrayBuffer: ArrayBuffer }>;
  invalid: () => Error;
  verifyUnknownTotal?: () => Promise<void>;
}

/** No bytes reach staging until the range, byte count and object version agree. */
export async function readRanges({ size, chunkSize = TRANSFER_CHUNK_SIZE, start = 0, etag, onChunk, get, invalid, verifyUnknownTotal }: RangeRead): Promise<void> {
  if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(start) || start < 0 || start > size
    || !Number.isSafeInteger(chunkSize) || chunkSize <= 0) throw invalid();
  let verified = false;
  for (let offset = start; offset < size; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, size) - 1;
    const response = await get({ range: `bytes=${offset}-${end}`, ...(etag ? { "if-match": etag } : {}) });
    const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(response.headers["content-range"] ?? "");
    if (!range || Number(range[1]) !== offset || Number(range[2]) !== end || response.arrayBuffer.byteLength !== end - offset + 1) throw invalid();
    if (range[3] === "*") {
      if (!verifyUnknownTotal) throw invalid();
      if (!verified) await verifyUnknownTotal();
      verified = true;
    } else if (Number(range[3]) !== size) throw invalid();
    const returned = strongEtag(response.headers.etag);
    if (etag && returned && etag !== returned) throw new ObjectVersionChanged();
    etag ??= returned;
    if (etag) await onChunk(response.arrayBuffer, offset, size, etag);
    else await onChunk(response.arrayBuffer, offset, size);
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
