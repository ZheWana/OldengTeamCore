import { sha256Hex } from "./crypto";
import { readVaultInChunks, VAULT_TRANSFER_CHUNK_SIZE as chunkSize, type BinaryVault } from "./vault";
import type { AssetManifestEntry } from "./types";
import type { AttachmentStore, ChunkDownloadTarget } from "./attachment-store";
import { YieldTransfer, type Attempt, type Payload } from "./attachment-transfer-machine";
import { ObjectVersionChanged, strongEtag } from "./transfer-range";

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).buffer;
const hashPattern = /^[0-9a-f]{64}$/;

/** Keep the old checkpoint until a complete replacement is available. The name
 * is derived from the authorized object, never from data in a checkpoint. */
export async function resumeDownload(vault: BinaryVault, root: string, scope: string, entry: AssetManifestEntry,
  store: AttachmentStore, attempt: Attempt): Promise<Payload> {
  const { size, sha256 } = entry;
  const id = await sha256Hex(JSON.stringify([scope, sha256, size, chunkSize]));
  const base = `${root}/v1/${id}`;
  const part = `${base}.part`;
  const journal = `${base}.json`;
  const next = `${base}.next`;
  const remove = async (p: string) => { if (await vault.exists(p)) await vault.remove(p); };
  const discard = async () => { await remove(journal); await remove(next); await remove(part); };
  let hashes: string[] = [];
  let etag: string | undefined;
  let offset = 0;
  attempt.check();
  const stat = await vault.stat(part);
  if (stat && stat.type !== "file") throw new Error("附件暂存路径已被占用");
  // An interrupted rename may leave either slot. Prefix verification below
  // is still mandatory, including when a completed .next exists.
  if (stat) for (const slot of [next, journal]) {
    const meta = await vault.stat(slot);
    if (meta?.type !== "file" || meta.size > 2048 + 70 * Math.ceil(size / chunkSize)) continue;
    const bytes = await vault.read(slot);
    try {
      const saved = JSON.parse(new TextDecoder().decode(bytes)) as { version: number; id: string; chunks: string[]; etag?: string };
      if (saved.version === 1 && saved.id === id && Array.isArray(saved.chunks) && saved.chunks.length > hashes.length
        && saved.chunks.length <= Math.ceil(size / chunkSize) && saved.chunks.every(h => typeof h === "string" && hashPattern.test(h))
        && stat.size >= Math.min(size, saved.chunks.length * chunkSize) && stat.size <= size) {
        hashes = saved.chunks;
        etag = typeof saved.etag === "string" ? strongEtag(saved.etag) : undefined;
        offset = Math.min(size, hashes.length * chunkSize);
      }
    } catch { /* Interrupted metadata write: never trust the length alone. */ }
  }
  if (stat && !offset) await discard();
  if (stat && offset && stat.size > offset) {
    const rebuilt = `${base}.prefix`;
    await remove(rebuilt);
    await readVaultInChunks(vault, part, stat.size, async (chunk, start) => {
      attempt.check();
      if (start < offset) await vault.append(rebuilt, chunk);
    });
    await vault.remove(part);
    await vault.rename(rebuilt, part);
  }
  let invalid = false;
  const receive: ChunkDownloadTarget = async (chunk, start, total, version) => {
    attempt.check();
    if (start !== offset || total !== size || chunk.byteLength !== Math.min(chunkSize, size - offset)) throw new Error("附件分片偏移无效");
    const [digest] = await Promise.all([sha256Hex(chunk), vault.append(part, chunk)]);
    etag ??= version;
    hashes.push(digest);
    offset += chunk.byteLength;
    await vault.write(next, encode({ version: 1, id, chunks: hashes, etag }));
    await remove(journal);
    await vault.rename(next, journal);
    attempt.progress(offset);
    if (offset < size && attempt.yieldToForeground?.()) throw new YieldTransfer();
  };
  try {
    if (offset) {
      await store.downloadInChunks(sha256, size, receive, {
        offset, etag,
        replay: async consume => {
          await readVaultInChunks(vault, part, offset, async (chunk, start) => {
            attempt.check();
            if (hashes[start / chunkSize] !== await sha256Hex(chunk)) {
              invalid = true;
              throw new Error("本地断点分片校验失败，已丢弃损坏的断点，请重试");
            }
            consume(new Uint8Array(chunk));
          });
          attempt.progress(offset);
        }
      });
    } else await store.downloadInChunks(sha256, size, receive);
    attempt.verifying();
    if (offset !== size || (await vault.stat(part))?.size !== size) throw new Error("附件下载不完整");
    // Give the completed lease a unique name before letting a new generation use the checkpoint.
    const temporary = `${root}/${crypto.randomUUID()}.part`;
    await vault.rename(part, temporary);
    await remove(journal);
    await remove(next);
    return { temporary, dispose: () => remove(temporary) };
  } catch (error) {
    if (invalid || offset === size || error instanceof ObjectVersionChanged) await discard();
    throw error;
  }
}
