import { sha256Hex } from "./crypto";
import { DOWNLOAD_CHUNK_SIZE as chunkSize, TRANSFER_CHUNK_SIZE } from "./constants";
import { readVaultInChunks, type BinaryVault } from "./vault";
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
  const paths = async (unit: number) => {
    const id = await sha256Hex(JSON.stringify([scope, sha256, size, unit]));
    const base = `${root}/v1/${id}`;
    return { id, unit, part: `${base}.part`, journal: `${base}.json`, next: `${base}.next` };
  };
  const current = await paths(chunkSize);
  let source = current;
  let stat = await vault.stat(source.part);
  if (!stat && size > TRANSFER_CHUNK_SIZE) {
    const legacy = await paths(TRANSFER_CHUNK_SIZE);
    stat = await vault.stat(legacy.part);
    if (stat) source = legacy;
  }
  const { part, journal, next, id } = current;
  const remove = async (p: string) => { if (await vault.exists(p)) await vault.remove(p); };
  const discard = async () => { await remove(source.journal); await remove(source.next); await remove(source.part); };
  let hashes: string[] = [];
  let etag: string | undefined;
  let offset = 0;
  attempt.check();
  if (stat && stat.type !== "file") throw new Error("附件暂存路径已被占用");
  // An interrupted rename may leave either slot. Prefix verification below
  // is still mandatory, including when a completed .next exists.
  if (stat) for (const slot of [source.next, source.journal]) {
    const meta = await vault.stat(slot);
    if (meta?.type !== "file" || meta.size > 2048 + 70 * Math.ceil(size / source.unit)) continue;
    const bytes = await vault.read(slot);
    try {
      const saved = JSON.parse(new TextDecoder().decode(bytes)) as { version: number; id: string; chunks: string[]; etag?: string };
      if (saved.version === 1 && saved.id === source.id && Array.isArray(saved.chunks) && saved.chunks.length > hashes.length
        && saved.chunks.length <= Math.ceil(size / source.unit) && saved.chunks.every(h => typeof h === "string" && hashPattern.test(h))
        && stat.size >= Math.min(size, saved.chunks.length * source.unit) && stat.size <= size) {
        hashes = saved.chunks;
        etag = typeof saved.etag === "string" ? strongEtag(saved.etag) : undefined;
        offset = Math.min(size, hashes.length * source.unit);
      }
    } catch { /* Interrupted metadata write: never trust the length alone. */ }
  }
  if (stat && !offset) { await discard(); source = current; }
  if (stat && offset && stat.size > offset) {
    const rebuilt = `${source.part}.prefix`;
    await remove(rebuilt);
    await readVaultInChunks(vault, source.part, stat.size, async (chunk, start) => {
      attempt.check();
      if (start < offset) await vault.append(rebuilt, start + chunk.byteLength <= offset ? chunk : chunk.slice(0, offset - start));
    });
    await vault.remove(source.part);
    await vault.rename(rebuilt, source.part);
  }
  let invalid = false;
  const persist = async () => {
    await vault.write(next, encode({ version: 1, id, chunks: hashes, etag }));
    await remove(journal);
    await vault.rename(next, journal);
  };
  const receive: ChunkDownloadTarget = async (chunk, start, total, version) => {
    attempt.check();
    if (start !== offset || total !== size || chunk.byteLength !== Math.min(chunkSize, size - offset)) throw new Error("附件分片偏移无效");
    const [digest] = await Promise.all([sha256Hex(chunk), vault.append(part, chunk)]);
    etag ??= version;
    hashes.push(digest);
    offset += chunk.byteLength;
    await persist();
    attempt.progress(offset);
    if (offset < size && attempt.yieldToForeground?.()) throw new YieldTransfer();
  };
  const replay = async (consume: (bytes: Uint8Array) => void) => {
    const migrated: string[] = [];
    await readVaultInChunks(vault, source.part, offset, async (chunk, start) => {
      // Local reads remain 8 MiB. Verify each journal entry at its original
      // boundary before converting a legacy checkpoint to 2 MiB digests.
      for (let pos = 0; pos < chunk.byteLength; pos += source.unit) {
        attempt.check();
        const bytes = new Uint8Array(chunk, pos, Math.min(source.unit, chunk.byteLength - pos));
        if (hashes[(start + pos) / source.unit] !== await sha256Hex(bytes)) {
          invalid = true;
          throw new Error("本地断点分片校验失败，已丢弃损坏的断点，请重试");
        }
        if (source !== current) for (let i = 0; i < bytes.length; i += chunkSize) {
          migrated.push(await sha256Hex(bytes.subarray(i, i + chunkSize)));
        }
        consume(bytes);
      }
    });
    if (source !== current) {
      hashes = migrated;
      await persist();
      await vault.rename(source.part, part);
      const old = source;
      source = current;
      await remove(old.journal);
      await remove(old.next);
    }
    attempt.progress(offset);
  };
  try {
    await store.downloadInChunks(sha256, size, receive, offset ? { offset, etag, replay } : undefined, attempt.signal);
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
