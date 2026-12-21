import { sha256Hex } from "./crypto";
import { S3HttpError, S3NotFoundError, S3Transport } from "./s3";
import { ObjectVersionChanged, readRanges, strongEtag, verifyDownload, type ChunkDownloadTarget, type ChunkUploadSource, type DownloadPrefix } from "./transfer-range";
import type { Logger, TeamCoreSettings } from "./types";
import { WebDavTransport } from "./webdav";

export type { ChunkDownloadTarget, ChunkUploadSource } from "./transfer-range";

export interface AttachmentStore {
  enabled(): boolean;
  ensureUploaded(hash: string, data: ArrayBuffer, mime: string): Promise<void>;
  ensureUploadedFromChunks(hash: string, size: number, mime: string, source: ChunkUploadSource): Promise<void>;
  download(hash: string): Promise<ArrayBuffer>;
  downloadInChunks(hash: string, expectedSize: number, onChunk: ChunkDownloadTarget, prefix?: DownloadPrefix, signal?: AbortSignal): Promise<void>;
  listManagedObjects(): Promise<string[]>;
  deleteManagedObjects(keys: readonly string[], onDeleted?: (key: string) => void): Promise<void>;
  removeObject(hash: string): Promise<void>;
  managedObjectLocation(): string;
}

const WEB_DAV_ATTACHMENT_ROOT = "oldeng-team-core-attachments/v1";

class WebDavAttachmentStore extends WebDavTransport implements AttachmentStore {
  private collectionsReady?: Promise<void>;

  constructor(settings: TeamCoreSettings, logger: Logger) {
    super(settings.attachmentWebdavUrl, settings.attachmentWebdavUsername, settings.attachmentWebdavPassword, "公共附件", logger);
  }

  enabled(): boolean { return true; } // Constructor requires a valid endpoint.
  managedObjectLocation(): string { return `${WEB_DAV_ATTACHMENT_ROOT}/sha256/`; }

  async ensureUploaded(hash: string, data: ArrayBuffer, mime: string): Promise<void> {
    this.validateHash(hash);
    const path = this.objectPath(hash);
    if (await this.alreadyUploaded(path, data.byteLength)) return;
    if (await sha256Hex(data) !== hash.toLowerCase()) throw new Error(`附件在上传前已变化：${hash}`);
    const response = await this.request("PUT", path, data, mime);
    if (response.status < 200 || response.status >= 300) throw this.httpError("PUT", path, response.status);
    await this.verifySize(path, data.byteLength);
  }

  async ensureUploadedFromChunks(hash: string, size: number, mime: string, source: ChunkUploadSource): Promise<void> {
    this.validateHash(hash);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error(`公共附件大小无效：${hash}`);
    const path = this.objectPath(hash);
    if (await this.alreadyUploaded(path, size)) return;
    await this.stream(path, hash, size, mime, source);
    await this.verifySize(path, size);
  }

  async download(hash: string): Promise<ArrayBuffer> {
    this.validateHash(hash);
    const path = this.objectPath(hash);
    const response = await this.request("GET", path);
    if (response.status === 404) throw new S3NotFoundError(path);
    if (response.status < 200 || response.status >= 300) throw new S3HttpError("GET", path, response.status, "WebDAV", undefined, response.headers["retry-after"]);
    if (await sha256Hex(response.arrayBuffer) !== hash.toLowerCase()) throw new Error(`WebDAV 附件哈希校验失败：${path}`);
    return response.arrayBuffer;
  }

  async downloadInChunks(hash: string, expectedSize: number, onChunk: ChunkDownloadTarget, prefix?: DownloadPrefix, signal?: AbortSignal): Promise<void> {
    this.validateHash(hash);
    if (!Number.isSafeInteger(expectedSize) || expectedSize < 0) throw new Error(`公共附件大小无效：${hash}`);
    const path = this.objectPath(hash);
    await verifyDownload(hash, prefix, onChunk, sink => readRanges({
      size: expectedSize, start: prefix?.offset, etag: strongEtag(prefix?.etag), onChunk: sink, signal,
      invalid: () => new Error(`WebDAV 公共附件分片响应无效：${path}`),
      verifyUnknownTotal: () => this.verifySize(path, expectedSize, "分片下载"),
      get: async headers => {
        const response = await this.request("GET", path, undefined, undefined, headers);
        if (response.status === 412) throw new ObjectVersionChanged();
        if (response.status === 404) throw new S3NotFoundError(path);
        if (response.status >= 400) throw new S3HttpError("GET", path, response.status, "WebDAV", undefined, response.headers["retry-after"]);
        if (response.status !== 206) throw new Error(`WebDAV 未支持公共附件安全分片下载（HTTP ${response.status}）：${path}`);
        return response;
      }
    }), () => new Error(`WebDAV 附件哈希校验失败：${path}`));
  }

  /** Never DELETE a collection: it can contain unrelated objects or a nested private store. */
  async listManagedObjects(): Promise<string[]> {
    return this.findManagedFiles(this.managedObjectLocation(), "1");
  }

  private async findManagedFiles(path: string, depth: "0" | "1"): Promise<string[]> {
    const response = await this.request("PROPFIND", path, new TextEncoder().encode(
      '<propfind xmlns="DAV:"><prop><resourcetype/></prop></propfind>'
    ).buffer, "application/xml", { depth });
    if (response.status === 404) return [];
    if (response.status !== 207) throw this.httpError("PROPFIND", path, response.status);
    const xml = new DOMParser().parseFromString(response.text, "application/xml");
    const named = (el: Element, name: string) => el.localName.split(":").pop() === name;
    if (!named(xml.documentElement, "multistatus") || xml.getElementsByTagName("parsererror").length) throw new Error("WebDAV 附件列表格式无效");
    const base = new URL(this.url(this.managedObjectLocation()));
    const keys = new Set<string>();
    for (const item of Array.from(xml.documentElement.children).filter(el => named(el, "response"))) {
      const href = Array.from(item.children).find(el => named(el, "href"))?.textContent?.trim();
      if (!href) throw new Error("WebDAV 附件列表缺少路径");
      const url = new URL(href, base);
      if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname) || url.search || url.hash) continue;
      const hash = url.pathname.slice(base.pathname.length);
      if (!/^[0-9a-f]{64}$/.test(hash)) continue;
      const propstat = Array.from(item.children).find(el => named(el, "propstat") && Array.from(el.children).some(
        child => named(child, "status") && /^HTTP\/\S+\s+200\b/.test(child.textContent?.trim() ?? "")
      ));
      const prop = propstat && Array.from(propstat.children).find(el => named(el, "prop"));
      const props = prop && Array.from(prop.children).find(el => named(el, "resourcetype"));
      if (!props || props.textContent?.trim()) throw new Error("WebDAV 未返回有效的附件类型，无法安全清理");
      if (!props.children.length) keys.add(this.objectPath(hash));
    }
    return [...keys];
  }

  async deleteManagedObjects(keys: readonly string[], onDeleted?: (key: string) => void): Promise<void> {
    const hashes = keys.map(key => {
      const hash = key.split("/").pop() ?? "";
      this.validateHash(hash);
      if (key !== this.objectPath(hash)) throw new Error("拒绝删除公共附件以外的路径");
      return hash;
    });
    for (const hash of hashes) {
      await this.deleteFile(hash);
      onDeleted?.(this.objectPath(hash));
    }
  }

  async removeObject(hash: string): Promise<void> {
    this.validateHash(hash);
    // Expiry runs outside bulk cleanup and has no preceding directory listing.
    const path = this.objectPath(hash);
    if ((await this.findManagedFiles(path, "0")).includes(path)) await this.deleteFile(hash);
  }

  private async deleteFile(hash: string): Promise<void> {
    const response = await this.request("DELETE", this.objectPath(hash));
    if (response.status !== 404 && (response.status < 200 || response.status >= 300)) throw this.httpError("DELETE", this.objectPath(hash), response.status);
  }

  private async alreadyUploaded(path: string, size: number): Promise<boolean> {
    const existing = await this.request("HEAD", path);
    if (existing.status === 200) return Number(existing.headers["content-length"]) === size;
    if (existing.status !== 404) throw this.httpError("HEAD", path, existing.status);
    // Concurrent workers share one directory setup per store (one upload batch).
    this.collectionsReady ??= this.createCollections(`${WEB_DAV_ATTACHMENT_ROOT}/sha256`).catch((error: unknown) => {
      this.collectionsReady = undefined;
      throw error;
    });
    await this.collectionsReady;
    return false;
  }

  private objectPath(hash: string): string { return `${WEB_DAV_ATTACHMENT_ROOT}/sha256/${hash.toLowerCase()}`; }
  private validateHash(hash: string): void { if (!/^[0-9a-f]{64}$/i.test(hash)) throw new Error("附件 SHA-256 无效"); }

  private async verifySize(path: string, size: number, operation = "上传"): Promise<void> {
    const response = await this.request("HEAD", path);
    if (response.status !== 200 || Number(response.headers["content-length"]) !== size) throw new Error(`WebDAV 公共附件${operation}校验失败：${path}`);
  }

  private httpError(method: string, path: string, status: number): Error { return new Error(`WebDAV ${method} ${path} 失败（HTTP ${status}）`); }
}

export function createAttachmentStore(settings: TeamCoreSettings, logger: Logger): AttachmentStore {
  return settings.attachmentStorageProvider === "webdav"
    ? new WebDavAttachmentStore(settings, logger)
    : new S3Transport(settings, logger);
}
