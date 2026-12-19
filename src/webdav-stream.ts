import { Platform } from "obsidian";
import { createSHA256 } from "hash-wasm";
import type { ChunkUploadSource } from "./transfer-range";

type WriteChunk = (bytes: Uint8Array) => Promise<void>;
type Produce = (write: WriteChunk) => Promise<void>;

interface DesktopHttp {
  request(url: string, options: { method: "PUT"; headers: Record<string, string> }): {
    once(event: "error", callback: (error: Error) => void): void;
    once(event: "close", callback: () => void): void;
    once(event: "response", callback: (res: { statusCode?: number; resume(): void }) => void): void;
    setTimeout(ms: number, callback: () => void): void;
    write(bytes: Uint8Array, callback: (error?: Error | null) => void): void;
    readonly writableFinished: boolean;
    end(bytes?: Uint8Array): void;
    destroy(error?: Error): void;
  };
}

/** Keep the last chunk back until the source has closed and its digest matches.
 * With Content-Length, a server could otherwise commit before local validation. */
export async function putWebDavStream(url: string, headers: Record<string, string>, path: string, hash: string, size: number, source: ChunkUploadSource): Promise<void> {
  const hasher = await createSHA256();
  hasher.init();
  const produce = async (write: WriteChunk) => {
    let offset = 0;
    let last: Uint8Array | undefined;
    await source(async (chunk, start, total) => {
      if (total !== size || start !== offset || !chunk.byteLength || offset + chunk.byteLength > size) {
        throw new Error(`WebDAV 上传源在传输期间发生变化：${path}`);
      }
      const bytes = new Uint8Array(chunk);
      hasher.update(bytes);
      offset += bytes.byteLength;
      if (offset === size) last = bytes.slice();
      else await write(bytes);
    });
    if (offset !== size || hasher.digest() !== hash.toLowerCase()) throw new Error(`WebDAV 文件在上传期间已被修改：${path}`);
    if (last) await write(last);
  };
  const runtime = window as Window & { require?: (id: string) => unknown };
  const protocol = new URL(url).protocol;
  if (protocol !== "http:" && protocol !== "https:") throw new Error("WebDAV 地址无效");
  // Chromium streaming fetch needs CORS and HTTP/2. Desktop WebDAV servers
  // commonly offer only HTTP/1.1. Never replay a failed PUT on another transport.
  const http = Platform.isDesktop && runtime.require
    ? runtime.require(protocol === "https:" ? "https" : "http") as DesktopHttp : undefined;
  const status = http
    ? await desktopPut(http, url, headers, size, produce)
    : await browserPut(url, headers, produce);
  if (status < 200 || status >= 300) throw new Error(`WebDAV 大文件 PUT ${path} 失败（HTTP ${status}）`);
}

async function desktopPut(http: DesktopHttp, url: string, headers: Record<string, string>, size: number, produce: Produce): Promise<number> {
  const request = http.request(url, { method: "PUT", headers: { ...headers, "content-length": String(size) } });
  const response = new Promise<number>((resolve, reject) => {
    request.once("error", reject);
    request.once("close", () => reject(new Error("WebDAV 上传连接已关闭")));
    request.setTimeout(120_000, () => request.destroy(new Error("WebDAV 上传超时")));
    request.once("response", res => {
      res.resume();
      const status = res.statusCode ?? 0;
      if (status < 200 || status >= 300) reject(new Error(`WebDAV 上传失败（HTTP ${status}）`));
      else if (!request.writableFinished) reject(new Error("WebDAV 在完整上传前返回响应"));
      else resolve(status);
    });
  });
  // Unblock a pending write if the server stops reading and replies early.
  let failure: Error | undefined;
  let failWrite: ((error: Error) => void) | undefined;
  const stop = (error: Error) => {
    failure = error;
    failWrite?.(error);
  };
  void response.catch(stop);
  let offset = 0;
  try {
    await produce(async bytes => {
      if (failure) throw failure;
      offset += bytes.byteLength;
      if (offset === size) return request.end(bytes);
      await new Promise<void>((resolve, reject) => {
        failWrite = reject;
        request.write(bytes, error => error ? reject(error) : resolve());
      });
      failWrite = undefined;
    });
    if (!size) request.end();
    return await response;
  } finally {
    request.destroy();
  }
}

async function browserPut(url: string, headers: Record<string, string>, produce: Produce): Promise<number> {
  let wake: (() => void) | undefined;
  let cancelled = false;
  let complete = false;
  let producer!: Promise<void>;
  const cancel = () => { cancelled = true; wake?.(); };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      producer = produce(async bytes => {
        while (!cancelled && controller.desiredSize !== null && controller.desiredSize <= 0) await new Promise<void>(resolve => { wake = resolve; });
        if (cancelled) throw new Error("WebDAV 大文件上传已取消");
        controller.enqueue(bytes);
      }).then(() => { controller.close(); complete = true; });
      void producer.catch((error: unknown) => controller.error(error));
    },
    pull() { wake?.(); wake = undefined; },
    cancel
  });
  try {
    const response = await window.fetch(url, { method: "PUT", headers, body, duplex: "half", redirect: "error" } as RequestInit & { duplex: string });
    if (!complete || cancelled) throw new Error("WebDAV 在完整上传前返回响应");
    return response.status;
  } finally {
    cancel();
    await producer.catch(() => undefined);
  }
}
