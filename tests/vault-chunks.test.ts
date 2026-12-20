import { afterEach, describe, expect, it, vi } from "vitest";
import type { DataAdapter } from "obsidian";
import { createVaultAdapter, readVaultInChunks, VAULT_TRANSFER_CHUNK_SIZE as chunkSize } from "../src/vault";

vi.mock("obsidian", () => ({ FileSystemAdapter: class {}, Platform: { isDesktop: false } }));
afterEach(() => vi.unstubAllGlobals());

const path = "私人笔记/assets/test.epub";
const size = chunkSize + 3;
const tail = Uint8Array.of(7, 8, 9);

function mobile() {
  const fetch = vi.fn<typeof window.fetch>();
  vi.stubGlobal("window", { fetch });
  const readBinary = vi.fn<DataAdapter["readBinary"]>();
  const getResourcePath = vi.fn(() => "app://fixture/test.epub");
  const vault = createVaultAdapter({ readBinary, getResourcePath } as unknown as DataAdapter);
  const chunks: number[][] = [];
  const receive = async (data: ArrayBuffer, offset: number, total: number) => {
    const bytes = new Uint8Array(data);
    chunks.push([offset, total, data.byteLength, ...bytes.slice(-3)]);
  };
  return { vault, fetch, readBinary, getResourcePath, receive, chunks };
}

describe("mobile vault chunk reads", () => {
  it("creates the first Capacitor chunk with writeBinary and only appends subsequent bytes",async()=>{
    const writeBinary=vi.fn(),appendBinary=vi.fn();
    const exists=async (p:string)=>p!==path || writeBinary.mock.calls.length>0;
    const vault=createVaultAdapter({exists,writeBinary,appendBinary} as unknown as DataAdapter);
    const first=Uint8Array.of(1,2).buffer;
    await vault.append(path,first);
    expect(writeBinary).toHaveBeenCalledWith(path,first);
    expect(appendBinary).not.toHaveBeenCalled();
    await vault.append(path,tail.buffer);
    expect(appendBinary).toHaveBeenCalledWith(path,tail.buffer);
    expect(writeBinary).toHaveBeenCalledOnce();
  });
  it("avoids Capacitor's overlong ranges and rejects truncated un-ranged bodies", async () => {
    const { vault, fetch, getResourcePath, receive, chunks } = mobile();
    getResourcePath.mockReturnValue("http://localhost/_capacitor_file_/storage/test.epub");
    fetch.mockResolvedValueOnce(new Response(new Blob([new ArrayBuffer(chunkSize), tail])))
      .mockResolvedValueOnce(new Response(tail));
    await readVaultInChunks(vault, path, size, receive);
    expect(fetch.mock.calls[0][1]?.headers).toBeUndefined();
    expect(chunks).toEqual([[0, size, chunkSize, 0, 0, 0], [chunkSize, size, 3, 7, 8, 9]]);
    await expect(readVaultInChunks(vault, path, size, receive)).rejects.toThrow("读取不完整");
    expect(chunks).toHaveLength(2);
  });
  it.each([265 * 1024, chunkSize])("reads %i bytes directly without requiring Range support", async length => {
    const { vault, readBinary, getResourcePath, receive, chunks } = mobile();
    readBinary.mockResolvedValue(new ArrayBuffer(length));
    await readVaultInChunks(vault, "私人笔记/diagnostics.json", length, receive);
    expect(readBinary).toHaveBeenCalledWith("私人笔记/diagnostics.json");
    expect(getResourcePath).not.toHaveBeenCalled();
    expect(chunks).toEqual([[0, length, length, 0, 0, 0]]);
  });

  it("rejects a small file changed since stat before handing off bytes", async () => {
    const { vault, readBinary, receive, chunks } = mobile();
    readBinary.mockResolvedValue(new ArrayBuffer(7));
    await expect(readVaultInChunks(vault, path, 8, receive)).rejects.toThrow("读取期间发生变化");
    expect(chunks).toEqual([]);
  });

  it("slices a full 200 Blob without requesting it twice or copying the full body into JS", async () => {
    const { vault, fetch, readBinary, receive, chunks } = mobile();
    const blob = new Blob([new ArrayBuffer(chunkSize), tail]);
    const whole = vi.spyOn(blob, "arrayBuffer");
    const response = new Response();
    vi.spyOn(response, "blob").mockResolvedValue(blob);
    fetch.mockResolvedValue(response);
    await readVaultInChunks(vault, path, size, receive);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(whole).not.toHaveBeenCalled();
    expect(readBinary).not.toHaveBeenCalled();
    expect(chunks).toEqual([[0, size, chunkSize, 0, 0, 0], [chunkSize, size, 3, 7, 8, 9]]);
  });

  it.each([200, 206])("accepts exact %i slices including a short final range", async status => {
    const { vault, fetch, readBinary, receive, chunks } = mobile();
    const ranges: string[] = [];
    fetch.mockImplementation(async (_, options) => {
      const range = new Headers(options?.headers).get("range")!;
      ranges.push(range);
      const headers = new Headers();
      if (status === 206) headers.set("content-range", `${range.replace("=", " ")}/${size}`);
      return new Response(ranges.length === 1 ? new ArrayBuffer(chunkSize) : tail, { status, headers });
    });
    await readVaultInChunks(vault, path, size, receive);
    expect(ranges).toEqual([`bytes=0-${chunkSize - 1}`, `bytes=${chunkSize}-${size - 1}`]);
    expect(chunks).toEqual([[0, size, chunkSize, 0, 0, 0], [chunkSize, size, 3, 7, 8, 9]]);
    expect(readBinary).not.toHaveBeenCalled();
  });

  it("rejects a whole 200 body after a previously delivered slice", async () => {
    const { vault, fetch, receive, chunks } = mobile();
    fetch.mockResolvedValueOnce(new Response(new ArrayBuffer(chunkSize)))
      .mockResolvedValueOnce(new Response(new ArrayBuffer(size)));
    await expect(readVaultInChunks(vault, path, size, receive)).rejects.toThrow("分片响应无效");
    expect(chunks).toEqual([[0, size, chunkSize, 0, 0, 0]]);
  });

  it.each([
    [200, null], [206, `bytes 0-${chunkSize - 1}/${size}`], [206, null], [416, null]
  ] as const)("rejects short or unsupported responses (%i, %s) without a large binary fallback", async (status, range) => {
    const { vault, fetch, readBinary, receive, chunks } = mobile();
    fetch.mockResolvedValue(new Response(tail, { status, headers: range ? { "content-range": range } : {} }));
    await expect(readVaultInChunks(vault, path, size, receive)).rejects.toThrow(/分片/);
    expect(readBinary).not.toHaveBeenCalled();
    expect(chunks).toEqual([]);
  });
});
