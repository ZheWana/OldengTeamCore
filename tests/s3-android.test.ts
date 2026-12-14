import { afterEach, describe, expect, it, vi } from "vitest";
import { requestUrl } from "obsidian";
import { S3Transport } from "../src/s3";
import type { Logger, TeamCoreSettings } from "../src/types";

vi.mock("obsidian", () => ({ requestUrl: vi.fn() }));
afterEach(() => vi.resetAllMocks());

describe("Android multipart preflight", () => {
  const hash = "a".repeat(64);
  const size = 9504133;
  const transport = new S3Transport({
    s3Endpoint: "https://fixture.invalid", s3Region: "us-east-1", s3Bucket: "fixture", s3Prefix: "",
    s3AccessKey: "fixture", s3SecretKey: "fixture"
  } as TeamCoreSettings, { debug() {} } as Logger);
  const source = vi.fn();
  const run = () => transport.writeObjectFromChunks("files/test", hash, size, "application/epub+zip", source);
  const request = vi.mocked(requestUrl);
  const result = (status: number, range = "", length = 1) => ({
    status, headers: { "content-range": range, "x-amz-meta-sha256": hash }, arrayBuffer: new ArrayBuffer(length), text: "", json: null
  });

  it("requires confirmed absence before initiating multipart", async () => {
    const stop = new Error("init reached");
    request.mockRejectedValueOnce(new Error("Request Failed. IOException Stream closed"))
      .mockResolvedValueOnce(result(404)).mockRejectedValueOnce(stop);
    await expect(run()).rejects.toBe(stop);
    expect(request.mock.calls.map(([r]) => r.method)).toEqual(["HEAD", "GET", "POST"]);
    expect(request.mock.calls[1][0]).toMatchObject({ headers: { range: "bytes=0-0" } });
    expect(source).not.toHaveBeenCalled();
  });

  it("reuses an existing verified object using its actual total", async () => {
    request.mockRejectedValueOnce(new Error("IOException Stream closed")).mockResolvedValueOnce(result(206, `bytes 0-0/${size}`));
    await run();
    expect(request).toHaveBeenCalledTimes(2);
    expect(source).not.toHaveBeenCalled();
  });

  it.each([result(403), result(200), result(206, "bytes 0-0/3"), result(206, `bytes 0-0/${size}`, 2)])("does not write after inconclusive probe %#", async response => {
    request.mockRejectedValueOnce(new Error("IOException Stream closed")).mockResolvedValueOnce(response);
    await expect(run()).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(2);
    expect(source).not.toHaveBeenCalled();
  });
});
