import { TransferCancelled, TransferPool, type DownloadProgress, type Payload, type Priority } from "./attachment-transfer-machine";
import { resumeDownload } from "./attachment-checkpoint";
import { SyncQueue } from "./concurrency";
import { TRANSFER_CHUNK_SIZE } from "./constants";
import { type AttachmentStore } from "./attachment-store";
import { assetObjectId } from "./manifest";
import { S3_CHUNKED_DOWNLOAD_THRESHOLD, S3HttpError } from "./s3";
import type { AssetManifestEntry, TeamCoreSettings } from "./types";
import type { BinaryVault } from "./vault";

export function publicStoreId(s: TeamCoreSettings): string {
  return JSON.stringify([s.gitUrl, s.gitUsername, s.attachmentStorageProvider, ...(s.attachmentStorageProvider === "webdav"
    ? [s.attachmentWebdavUrl, s.attachmentWebdavUsername] : [s.s3Endpoint, s.s3Region, s.s3Bucket, s.s3Prefix])]);
}

// Compare in memory only. Never use credentials as an object key or a disk identifier.
function sameAuthorization(a: TeamCoreSettings, b: TeamCoreSettings): boolean {
  return publicStoreId(a) === publicStoreId(b) && a.gitPassword === b.gitPassword && (a.attachmentStorageProvider === "webdav"
    ? a.attachmentWebdavPassword === b.attachmentWebdavPassword
    : a.s3AccessKey === b.s3AccessKey && a.s3SecretKey === b.s3SecretKey);
}

export class AttachmentTransfers {
  private pool: TransferPool;
  private target?: TeamCoreSettings;
  private epoch = 0;
  private blockedUntil = 0;
  private blockedStatus = 429;
  // Separate from the sync transaction queue and retained across pool resets.
  private readonly checkpointWriter = new SyncQueue();
  private readonly changes = new Map<string, number>();
  private readonly watches = new Map<string, number>();

  constructor(private readonly current: () => TeamCoreSettings, concurrency?: number) {
    this.pool = new TransferPool(concurrency);
  }

  get concurrency(): number { return this.pool.concurrency; }

  reset(): void {
    this.pool.close();
    this.pool = new TransferPool(this.concurrency);
    this.epoch++;
    this.blockedUntil = 0;
    this.target = undefined;
  }

  refresh(): number {
    const current = this.current();
    if (this.target && !sameAuthorization(this.target, current)) this.reset();
    this.target ??= { ...current };
    return this.epoch;
  }

  assert(epoch: number, target: TeamCoreSettings): void {
    if (this.refresh() !== epoch || !sameAuthorization(this.current(), target)) throw new TransferCancelled();
  }

  changed(path: string): void {
    if (this.watches.has(path)) this.changes.set(path, (this.changes.get(path) ?? 0) + 1);
  }

  watch(paths: readonly string[]) {
    const versions = new Map(paths.map(path => [path, this.changes.get(path)]));
    for (const path of versions.keys()) this.watches.set(path, (this.watches.get(path) ?? 0) + 1);
    return {
      assert: (path: string) => {
        if (versions.get(path) !== this.changes.get(path)) throw new Error(`附件路径在下载期间发生变化：${path}`);
      },
      release: () => {
        for (const path of versions.keys()) {
          const left = (this.watches.get(path) ?? 1) - 1;
          if (left) this.watches.set(path, left);
          else { this.watches.delete(path); this.changes.delete(path); }
        }
      }
    };
  }

  snapshot() { return this.pool.snapshot(); }
  busy(entry: Pick<AssetManifestEntry, "sha256" | "size">): boolean {
    const id = assetObjectId(entry);
    return this.pool.has(`get:${id}`) || this.pool.has(`put:${id}`);
  }

  private async request<T>(epoch: number, operation: () => Promise<T>): Promise<T> {
    if (epoch !== this.refresh()) throw new TransferCancelled();
    const wait = this.blockedUntil - Date.now();
    if (wait > 0) throw new S3HttpError("REQUEST", "public", this.blockedStatus, "RetryLater", undefined, String(Math.ceil(wait / 1000)));
    try { return await operation(); }
    catch (error) {
      if (epoch === this.epoch && error instanceof S3HttpError && [401, 429, 503].includes(error.status)) {
        const now = Date.now();
        const minimum = error.status === 401 ? 30_000 : error.status === 429 ? 1000 : 0;
        this.blockedUntil = Math.max(this.blockedUntil, now + Math.max(minimum, error.retryDelayMs(now)));
        this.blockedStatus = error.status;
      }
      throw error;
    }
  }

  async upload(epoch: number, hash: string, size: number, send: () => Promise<void>): Promise<void> {
    if (epoch !== this.refresh()) throw new TransferCancelled();
    await this.pool.use({ key: `put:${assetObjectId({ sha256: hash, size })}`, direction: "upload", size, large: size > TRANSFER_CHUNK_SIZE, priority: 0, required: true,
      run: async attempt => { await this.request(epoch, send); attempt.verifying(); return {}; }
    }, async () => undefined);
  }

  async download(epoch: number, vault: BinaryVault, root: string, store: AttachmentStore, entry: AssetManifestEntry,
    priority: Priority, signal: AbortSignal | undefined, deliver: (payload: Payload) => Promise<void>, required = false, onProgress?: DownloadProgress): Promise<void> {
    const large = entry.size > S3_CHUNKED_DOWNLOAD_THRESHOLD;
    if (epoch !== this.refresh()) throw new TransferCancelled();
    return this.pool.use({ key: `get:${assetObjectId(entry)}`, direction: "download", size: entry.size, priority, large, signal, required, onProgress,
      run: attempt => this.request(epoch, async () => {
        if (large) {
          const target = this.current();
          const scope = `${publicStoreId(target)}:${target.installationId ?? ""}`;
          return this.checkpointWriter.enqueue(() => {
            this.assert(epoch, target);
            return resumeDownload(vault, root, scope, entry, store, attempt);
          });
        }
        const data = await store.download(entry.sha256);
        attempt.verifying();
        if (data.byteLength !== entry.size) throw new Error("附件大小校验失败");
        return { data };
      })
    }, deliver);
  }

}
