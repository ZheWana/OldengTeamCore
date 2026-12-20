import { requestUrl } from "obsidian";
import type { Logger } from "./types";
import type { ChunkUploadSource } from "./transfer-range";
import { putWebDavStream } from "./webdav-stream";

/** Each store owns its endpoint and credentials. Namespace, listing, deletion
 * and conditional index updates are deliberately left to the caller. */
export abstract class WebDavTransport {
  private readonly root: string;
  private readonly authorization?: string;

  protected constructor(address: string, username: string, password: string, private readonly label: string, private readonly logger: Logger) {
    address = address.trim();
    if (!address) throw new Error(`${label} WebDAV 地址未配置`);
    try { this.root = new URL(address.endsWith("/") ? address : `${address}/`).toString(); }
    catch { throw new Error(`${label} WebDAV 地址无效`); }
    if (username || password) {
      let binary = "";
      for (const byte of new TextEncoder().encode(`${username}:${password}`)) binary += String.fromCharCode(byte);
      this.authorization = `Basic ${btoa(binary)}`;
    }
  }

  protected url(path: string): string {
    return new URL(path.split("/").map(encodeURIComponent).join("/"), this.root).toString();
  }

  private headers(contentType?: string, extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { "cache-control": "no-cache", ...extra };
    if (this.authorization) headers.authorization = this.authorization;
    if (contentType) headers["content-type"] = contentType;
    return headers;
  }

  protected async request(method: string, path: string, body?: ArrayBuffer, contentType?: string, extra?: Record<string, string>) {
    this.logger.debug(`${this.label} WebDAV request`, { method, path, size: body?.byteLength });
    const response = await requestUrl({ url: this.url(path), method, headers: this.headers(contentType, extra), body, throw: false });
    const headers = Object.fromEntries(Object.entries(response.headers).map(([name,value]) => [name.toLowerCase(), value]));
    // Obsidian's text/json getters are lazy; spreading the response can parse binary data.
    return { status: response.status, headers, arrayBuffer: response.arrayBuffer, get text() { return response.text; } };
  }

  protected stream(path: string, hash: string, size: number, mime: string, source: ChunkUploadSource): Promise<void> {
    this.logger.debug(`${this.label} WebDAV streamed upload`, { path, size });
    return putWebDavStream(this.url(path), this.headers(mime), path, hash, size, source);
  }

  protected async createCollections(path: string): Promise<void> {
    let collection = "";
    for (const segment of path.split("/")) {
      collection = collection ? `${collection}/${segment}` : segment;
      const response = await this.request("MKCOL", collection);
      if (![200, 201, 204, 405].includes(response.status)) throw new Error(`WebDAV 无法创建${this.label}目录（HTTP ${response.status}）`);
    }
  }
}
