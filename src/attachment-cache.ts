import { DEFAULT_BRANCH, MANIFEST_PATH } from "./constants";
import { sha256Hex } from "./crypto";
import { assetObjectId, parseAssetManifest, readManifest } from "./manifest";
import { matchesFile, replaceOrEvict } from "./attachment-install";
import { publicStoreId, type AttachmentTransfers } from "./attachment-transfers";
import { createAttachmentStore } from "./attachment-store";
import { hashFromAssetPath, isCanonicalAssetPath, type BinaryVault } from "./vault";
import type { GitRepository } from "./git";
import type { Logger, TeamCoreSettings } from "./types";

export interface CacheItem {
  path: string;
  size: number;
  pinned: boolean;
  modified: number;
  state: "missing" | "presentUnverified" | "verified" | "dirty" | "conflict";
}

interface CacheHost {
  settings(): TeamCoreSettings;
  vault(): BinaryVault;
  root(): string;
  logger(): Logger;
  transfers: AttachmentTransfers;
  exclusive<T>(operation: () => Promise<T>): Promise<T>;
  repository(): GitRepository;
  busy(path: string): boolean;
  writing: Set<string>;
  ensure(path: string): Promise<void>;
}

/** Local-only intent markers. Pinning and eviction never update the team manifest. */
export class AttachmentCache {
  private readonly evicted = new Set<string>();
  constructor(private readonly host: CacheHost) {}

  private async evictionMarker(path: string): Promise<string> {
    return `${this.host.root()}/evicted/${await sha256Hex(path)}`;
  }

  async restoreMarkers(): Promise<void> {
    const vault = this.host.vault();
    const dir = `${this.host.root()}/evicted`;
    if (!await vault.exists(dir)) return;
    for (const file of (await vault.list(dir)).files) {
      if (!file.startsWith(`${dir}/`) || !/^[a-f0-9]{64}$/.test(file.slice(dir.length + 1))) continue;
      const path = new TextDecoder().decode(await vault.read(file));
      if (!isCanonicalAssetPath(path) || await this.evictionMarker(path) !== file) continue;
      if (await vault.exists(path)) await vault.remove(file);
      else this.evicted.add(path);
    }
  }

  isEvicted(path: string): boolean { return this.evicted.has(path); }

  async materialized(path: string): Promise<void> {
    if (!this.evicted.has(path)) return;
    const vault = this.host.vault();
    const marker = await this.evictionMarker(path);
    if (await vault.exists(marker)) await vault.remove(marker);
    this.evicted.delete(path);
  }

  private async marker(scope: string, path: string): Promise<string> {
    return `${this.host.root()}/pins/${await sha256Hex(JSON.stringify([scope, path]))}`;
  }

  async list(verify = false): Promise<CacheItem[]> {
    const vault = this.host.vault();
    const epoch = this.host.transfers.refresh();
    const target = { ...this.host.settings() };
    const scope = publicStoreId(target);
    const manifest = await this.host.exclusive(() => readManifest(vault));
    const items: CacheItem[] = [];
    for (const [path, entry] of Object.entries(manifest.files)) {
      this.host.transfers.assert(epoch, target);
      const stat = await vault.stat(path);
      const pinned = await vault.exists(await this.marker(scope, path));
      const state = !stat ? "missing" : this.host.busy(path) ? "dirty" : stat.type !== "file" || stat.size !== entry.size ? "conflict"
        : !verify ? "presentUnverified" : await matchesFile(vault, path, entry) ? "verified" : "conflict";
      items.push({ path, size: entry.size, state, modified: stat?.mtime ?? 0, pinned });
    }
    return items;
  }

  async pin(path: string, enabled: boolean): Promise<void> {
    if (!isCanonicalAssetPath(path)) throw new Error("只能保留公共附件");
    const target = { ...this.host.settings() };
    const epoch = this.host.transfers.refresh();
    const marker = await this.marker(publicStoreId(target), path);
    if (enabled) await this.host.ensure(path);
    await this.host.exclusive(async () => {
      const vault = this.host.vault();
      const entry = (await readManifest(vault)).files[path];
      if (enabled && (!entry || !await matchesFile(vault, path, entry))) throw new Error("附件内容与清单不符，无法保留");
      this.host.transfers.assert(epoch, target);
      if (enabled) await vault.write(marker, new Uint8Array([1]).buffer);
      else if (await vault.exists(marker)) await vault.remove(marker);
    });
  }

  async release(path: string): Promise<number> {
    if (!isCanonicalAssetPath(path)) throw new Error("仅允许释放公共附件");
    const { transfers } = this.host;
    const epoch = transfers.refresh();
    const target = { ...this.host.settings() };
    const scope = publicStoreId(target);
    const marker = await this.marker(scope, path);
    const vault = this.host.vault();
    const guard = () => {
      transfers.assert(epoch, target);
      if (!target.lazyAttachments || !this.host.settings().lazyAttachments || this.host.busy(path)) throw new Error("附件使用中、有本地修改或未开启按需下载");
    };
    const entry = await this.host.exclusive(async () => {
      guard();
      const entry = (await readManifest(vault)).files[path];
      if (!entry || hashFromAssetPath(path) !== entry.sha256 || transfers.busy(entry) || await vault.exists(marker)
        || !await matchesFile(vault, path, entry)) throw new Error("附件受保护或与清单不符，已跳过");
      return entry;
    });
    // Prove both publication and recoverability. HEAD/length alone is insufficient.
    guard();
    const git = this.host.repository();
    const head = await this.host.exclusive(() => git.headOid());
    guard();
    if (!head || (await git.remoteInfo()).heads[DEFAULT_BRANCH] !== head) throw new Error("请先完成公共同步");
    guard();
    const store = createAttachmentStore(target, this.host.logger());
    if (!store.enabled()) throw new Error("公共存储配置不完整");
    await transfers.download(epoch, vault, this.host.root(), store, entry, 4, undefined, async () => undefined);
    return this.host.exclusive(async () => {
      const published = await git.readHeadFile(MANIFEST_PATH);
      const remote = published && parseAssetManifest(published).files[path];
      const live = (await readManifest(vault)).files[path];
      if (!remote || !live || assetObjectId(remote) !== assetObjectId(entry) || assetObjectId(live) !== assetObjectId(entry)
        || await git.headOid() !== head || await vault.exists(marker)) throw new Error("附件未发布、已保留或清单发生变化");
      const check = () => {
        guard();
        if (transfers.busy(entry)) throw new Error("附件正在传输");
        this.host.writing.add(path);
      };
      try {
        check();
        await vault.write(await this.evictionMarker(path), new TextEncoder().encode(path).buffer);
        this.evicted.add(path);
        await replaceOrEvict(vault, this.host.root(), await sha256Hex(scope), path, entry, check);
        return entry.size;
      } catch (error) {
        if (await vault.exists(path)) await this.materialized(path);
        throw error;
      } finally { this.host.writing.delete(path); }
    });
  }

  /** Manual soft limit. Prefer older files and never bypass a single-file guard. */
  async trim(limit: number): Promise<{ released: number; skipped: number; remaining: number }> {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("缓存上限无效");
    const epoch = this.host.transfers.refresh();
    const target = { ...this.host.settings() };
    const files = (await this.list(true)).filter(item => item.state !== "missing").sort((a, b) => a.modified - b.modified);
    let remaining = files.reduce((n, file) => n + file.size, 0), released = 0, skipped = 0;
    for (const file of files) {
      if (remaining <= limit) break;
      this.host.transfers.assert(epoch, target);
      if (file.state !== "verified" || file.pinned) { skipped++; continue; }
      try { const bytes = await this.release(file.path); remaining -= bytes; released += bytes; }
      catch { skipped++; }
    }
    return { remaining, released, skipped };
  }
}
