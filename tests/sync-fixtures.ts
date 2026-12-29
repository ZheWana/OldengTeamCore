import type { App, TFile } from "obsidian";
import { mkdir, open, readdir, readFile, rm, rmdir, stat, rename, writeFile } from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { sha256Hex } from "../src/crypto";
import type { PrivateSyncRemote } from "../src/private-sync";
import { DEFAULT_SETTINGS, type Logger, type TeamCoreSettings } from "../src/types";
import type { BinaryVault } from "../src/vault";
import { localResource } from "./sync-lab/resources";

const execFileAsync = promisify(execFile);
export const settings = (overrides: Partial<TeamCoreSettings> = {}): TeamCoreSettings => ({
  ...DEFAULT_SETTINGS,
  gitUrl: "https://git.example.test/knowledge.git",
  gitUsername: "Alice.Example",
  gitPassword: "team-secret",
  s3Endpoint: "https://s3.example.test",
  s3Region: "z0",
  s3Bucket: "team-kb",
  s3Prefix: "vault",
  s3AccessKey: "access",
  s3SecretKey: "secret",
  ...overrides
});

export const logger: Logger = { debug() {}, warn() {}, error() {} };

export class MemoryPrivateRemote implements PrivateSyncRemote {
  readonly objects = new Map<string, ArrayBuffer>();
  protected indexRevision = 0;

  async initialize(): Promise<void> {}
  async read(path: string): Promise<ArrayBuffer | undefined> { return this.objects.get(path)?.slice(0); }
  async write(path: string, data: ArrayBuffer): Promise<void> { this.objects.set(path, data.slice(0)); }
  async writeFromChunks(path: string, sha256: string, size: number, _contentType: string, source: (onChunk: (chunk: ArrayBuffer, offset: number, total: number) => Promise<void>) => Promise<void>): Promise<void> {
    const chunks: Uint8Array[] = [];
    let offset = 0;
    await source(async (chunk, chunkOffset, total) => {
      if (total !== size || chunkOffset !== offset) throw new Error("invalid test upload chunk");
      chunks.push(new Uint8Array(chunk));
      offset += chunk.byteLength;
    });
    const data = new Uint8Array(size);
    let cursor = 0;
    for (const chunk of chunks) { data.set(chunk, cursor); cursor += chunk.byteLength; }
    if (cursor !== size || await sha256Hex(data) !== sha256) throw new Error("invalid test upload hash");
    this.objects.set(path, data.buffer);
  }
  async remove(path: string): Promise<void> { this.objects.delete(path); }
  async readIndex() {
    const data = await this.read("oldeng-team-core-private/v1/index.json");
    return { data, version: data ? String(this.indexRevision) : undefined };
  }
  async writeIndex(data: ArrayBuffer, version: string | undefined) {
    const current = this.objects.has("oldeng-team-core-private/v1/index.json") ? String(this.indexRevision) : undefined;
    if (version !== current) return "conflict" as const;
    this.objects.set("oldeng-team-core-private/v1/index.json", data.slice(0));
    this.indexRevision += 1;
    return "written" as const;
  }
}

export class ChunkingPrivateRemote extends MemoryPrivateRemote {
  readonly chunkSizes: number[] = [];

  async readInChunks(path: string, expectedSize: number, onChunk: (chunk: ArrayBuffer, offset: number, total: number) => Promise<void>): Promise<void> {
    const data = await this.read(path);
    if (!data || data.byteLength !== expectedSize) throw new Error("missing test object");
    const bytes = new Uint8Array(data);
    const chunkSize = 1024 * 1024;
    for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
      const chunk = bytes.slice(offset, Math.min(offset + chunkSize, bytes.byteLength));
      this.chunkSizes.push(chunk.byteLength);
      await onChunk(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength), offset, bytes.byteLength);
    }
  }
}

export class NodeVault implements BinaryVault {
  constructor(readonly root: string) {}

  private resolve(path: string): string { return join(this.root, path); }
  async read(path: string): Promise<ArrayBuffer> {
    const bytes = new Uint8Array(await readFile(this.resolve(path)));
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  }
  async write(path: string, data: ArrayBuffer): Promise<void> {
    await mkdir(dirname(this.resolve(path)), { recursive: true });
    await writeFile(this.resolve(path), new Uint8Array(data));
  }
  async append(path: string, data: ArrayBuffer): Promise<void> {
    await mkdir(dirname(this.resolve(path)), { recursive: true });
    await writeFile(this.resolve(path), new Uint8Array(data), { flag: "a" });
  }
  async readInChunks(path: string, expectedSize: number, onChunk: (chunk: ArrayBuffer, offset: number, total: number) => Promise<void>): Promise<void> {
    const handle = await open(this.resolve(path), "r");
    try {
      let offset = 0;
      while (offset < expectedSize) {
        const chunk = new Uint8Array(Math.min(8 * 1024 * 1024, expectedSize - offset));
        const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, offset);
        if (bytesRead !== chunk.byteLength) throw new Error("short test read");
        await onChunk(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + bytesRead), offset, expectedSize);
        offset += bytesRead;
      }
    } finally {
      await handle.close();
    }
  }
  async exists(path: string): Promise<boolean> {
    try { await stat(this.resolve(path)); return true; } catch { return false; }
  }
  async stat(path: string): Promise<{ type: "file" | "folder"; size: number; mtime: number } | null> {
    try {
      const value = await stat(this.resolve(path));
      return { type: value.isDirectory() ? "folder" : "file", size: value.size, mtime: value.mtimeMs };
    } catch { return null; }
  }
  async list(path: string): Promise<{ files: string[]; folders: string[] }> {
    const entries = await readdir(this.resolve(path), { withFileTypes: true });
    return {
      files: entries.filter((entry) => entry.isFile()).map((entry) => join(path, entry.name)),
      folders: entries.filter((entry) => entry.isDirectory()).map((entry) => join(path, entry.name))
    };
  }
  async mkdir(path: string): Promise<void> { await mkdir(this.resolve(path), { recursive: true }); }
  remove(path: string): Promise<void> { return rm(this.resolve(path), { recursive: true, force: true }); }
  rmdir(path: string, recursive = false): Promise<void> {
    return recursive ? rm(this.resolve(path), { recursive, force: true }) : rmdir(this.resolve(path));
  }
  rename(path: string, newPath: string): Promise<void> {
    return rename(this.resolve(path), this.resolve(newPath));
  }
}

export function coordinatorTestApp(vault: NodeVault): App {
  const adapter = {
    readBinary: (path: string) => vault.read(path),
    writeBinary: (path: string, data: ArrayBuffer) => vault.write(path, data),
    appendBinary: (path: string, data: ArrayBuffer) => vault.append(path, data),
    exists: (path: string) => vault.exists(path),
    stat: (path: string) => vault.stat(path),
    list: (path: string) => vault.list(path),
    mkdir: (path: string) => vault.mkdir(path),
    remove: (path: string) => vault.remove(path),
    rmdir: (path: string, recursive?: boolean) => vault.rmdir(path, recursive),
    rename: (path: string, newPath: string) => vault.rename(path, newPath),
    getResourcePath: (path:string) => localResource(vault.root,path)
  };
  return {
    workspace: { getActiveFile: () => null, iterateAllLeaves: () => {} },
    vault: {
      adapter,
      configDir: ".obsidian",
      read: async (file: TFile) => decode(await vault.read(file.path)),
      getAbstractFileByPath: () => null,
      getFiles: () => []
    }
  } as unknown as App;
}

export const encode = (value: string): ArrayBuffer => new TextEncoder().encode(value).buffer;
export const decode = (value: ArrayBuffer): string => new TextDecoder().decode(value);
export async function runGit(args: string[], cwd?: string): Promise<string> {
  const result = await execFileAsync("git", args, { cwd });
  return result.stdout.trim();
}

export async function startGitHttpServer(projectRoot: string, beforeFirstPush: () => Promise<void>, onReceive?: () => () => void) {
  let pushHookPending = true;
  const account={admin:true};
  const requests: string[] = [];
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      requests.push(`${request.method} ${url.pathname}${url.search}`);
      if(url.pathname==='/team-core-inbox/api/whoami'){
        response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({username:settings().gitUsername,isAdmin:account.admin}));return;
      }
      if (pushHookPending && url.searchParams.get("service") === "git-receive-pack") {
        pushHookPending = false;
        await beforeFirstPush();
      }
      const received = request.method === 'POST' && url.pathname.endsWith('/git-receive-pack') ? onReceive?.() : undefined;
      const backend = spawn("git", ["http-backend"], {
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: projectRoot,
          GIT_HTTP_EXPORT_ALL: "1",
          PATH_INFO: decodeURIComponent(url.pathname),
          QUERY_STRING: url.searchParams.toString(),
          REQUEST_METHOD: request.method ?? "GET",
          CONTENT_TYPE: request.headers["content-type"] ?? "",
          CONTENT_LENGTH: request.headers["content-length"] ?? "0",
          REMOTE_ADDR: request.socket.remoteAddress ?? "127.0.0.1",
          REMOTE_USER: "vitest"
        },
        stdio: ["pipe", "pipe", "pipe"]
      });
      request.pipe(backend.stdin);
      let pending = Buffer.alloc(0);
      let headersSent = false;
      backend.stdout.on("data", (chunk: Buffer) => {
        if (headersSent) { response.write(chunk); return; }
        pending = Buffer.concat([pending, chunk]);
        const split = pending.indexOf("\r\n\r\n");
        if (split < 0) return;
        let status = 200;
        const headers: Record<string, string> = {};
        for (const line of pending.subarray(0, split).toString("utf8").split("\r\n")) {
          const colon = line.indexOf(":");
          if (colon < 0) continue;
          const name = line.slice(0, colon).trim();
          const value = line.slice(colon + 1).trim();
          if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
          else headers[name] = value;
        }
        response.writeHead(status, headers);
        headersSent = true;
        response.write(pending.subarray(split + 4));
      });
      backend.on("close", (code) => {
        received?.();
        if (!headersSent) response.writeHead(code === 0 ? 200 : 500);
        response.end();
      });
    } catch (error) {
      response.writeHead(500, { "content-type": "text/plain" });
      response.end(String(error));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Unable to resolve Git test server port");
  return {
    url: `http://127.0.0.1:${address.port}/repo.git`,
    account,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  };
}
