import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DOMParser, parseHTML } from "linkedom";
import { fixtureEpub } from "../scripts/e2e/epub-fixture.mjs";
import { EpubBook, epubSource } from "../src/epub-reader";
import { ReadingState } from "../src/reading-state";
import { SerializedPluginData } from "../src/persistence";

const doc = parseHTML("<html><body></body></html>").document;
const open = (bytes = fixtureEpub()) => EpubBook.open({ size: bytes.length, read: async (start, length) => bytes.subarray(start, start + length) });
beforeEach(() => { vi.stubGlobal("DOMParser", DOMParser); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("EPUB", () => {
  it("shares one validated Capacitor Blob across concurrent EPUB and PDF range reads", async () => {
    const bytes = fixtureEpub({padding: 9500000});
    const fetch = vi.fn().mockResolvedValue(new Response(bytes));
    vi.stubGlobal("window", { fetch });
    const src = epubSource(bytes.length, "http://localhost/_capacitor_file_/storage/book.epub", vi.fn());
    const [head, tail] = await Promise.all([src.read(0, 32), src.read(bytes.length - 50, 50)]);
    expect(head).toEqual(bytes.slice(0, 32));
    expect(tail).toEqual(bytes.slice(-50));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1].headers).toBeUndefined();
  });
  it("prefers nested NAV, follows encoded chapter links, and decodes only the requested chapter", async () => {
    const book = await open(fixtureEpub({ brokenSecond: true }));
    expect(book.title).toBe("航海日志");
    expect(book.spine).toEqual(["OPS/text/one.xhtml", "OPS/text/two chapter.xhtml"]);
    expect(book.toc[0].children[0]).toMatchObject({ label: "远航", spineIndex: 1, anchor: "start" });
    const first = await book.chapter(0, doc);
    expect(first.root.textContent).toContain("第一章正文");
    await expect(book.chapter(1, doc)).rejects.toThrow("正文");
    first.dispose();
  });
  it("uses NCX without NAV and preserves in-book anchors while discarding active content", async () => {
    const book = await open(fixtureEpub({ nav: false }));
    expect(book.toc[0]).toMatchObject({ label: "第一卷", children: [{ label: "第二节", spineIndex: 1 }] });
    const chapter = await book.chapter(0, doc);
    expect(chapter.root.querySelector("script,iframe,[onclick],[style]")).toBeNull();
    expect(chapter.root.textContent).not.toContain("badBook");
    const [bad, same, next] = Array.from(chapter.root.querySelectorAll("a"));
    expect(bad.hasAttribute("href")).toBe(false);
    expect(chapter.links.get(same)).toEqual({ spineIndex: 0, anchor: "p70" });
    expect(chapter.anchors.get("p70")?.textContent).toContain("70");
    expect(chapter.links.get(next)).toEqual({ spineIndex: 1, anchor: "start" });
    expect(book.target(book.spine[0], "https://example.org")).toBeUndefined();
    chapter.dispose();
  });
  it("deduplicates image blobs and releases each exactly once even with repeated disposal", async () => {
    const create = vi.spyOn(URL, "createObjectURL");
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const chapter = await (await open()).chapter(0, doc);
    expect(create).not.toHaveBeenCalled();
    await chapter.loadImages();
    expect(create).toHaveBeenCalledTimes(1);
    const images = Array.from(chapter.root.querySelectorAll("img"));
    expect(images).toHaveLength(2);
    expect(images[0].src).toMatch(/^blob:/);
    expect(images[0].src).toBe(images[1].src);
    chapter.dispose(); chapter.dispose();
    expect(revoke).toHaveBeenCalledExactlyOnceWith(images[0].src);
  });
  it("does not leak an image URL if the view closes during extraction", async () => {
    const book = await open();
    const create = vi.spyOn(URL, "createObjectURL");
    const chapter = await book.chapter(0, doc);
    const loading = chapter.loadImages();
    chapter.dispose();
    await loading;
    expect(create).not.toHaveBeenCalled();
  });
  it("reads unlisted illustrations by signature and refuses non-images and external paths", async () => {
    const book = await open(fixtureEpub({ illustrations: true }));
    const base = book.spine[0];
    const path = book.imagePath(base, "../art/%E6%B5%B7%20%E5%9B%BE.bin?x=1#fig");
    expect(path).toBe("OPS/art/海 图.bin");
    expect(book.imagePath(base, "../art/literal%20name.png")).toBe("OPS/art/literal%20name.png");
    for (const url of ["https://example.org/a.png", "//example.org/a.png", "data:image/png,test", "../../../cover.jpg", "file:/a.png"]) {
      expect(book.imagePath(base, url)).toBeUndefined();
    }
    for (const file of [path!, "OPS/art/pixel.png"]) {
      expect((await book.image(file, 4096)).type).toBe("image/png");
    }
    await expect(book.image("OPS/art/fake.jpg", 4096)).rejects.toThrow("图片格式");
    await expect(book.image(path!, 16)).rejects.toThrow("过大");
  });
  it("keeps unreadable images visible as alt text without changing annotation offsets", async () => {
    const book = await open();
    const chapter = await book.chapter(0, doc);
    const before = chapter.root.textContent;
    const read = vi.spyOn(book, "image").mockRejectedValue(new Error("CRC"));
    await chapter.loadImages();
    expect(read).toHaveBeenCalledTimes(1);
    expect(Array.from(chapter.root.querySelectorAll("img"), im => im.alt)).toEqual(["［图片不可用：海面］", "［图片不可用：同图］"]);
    expect(chapter.root.textContent).toBe(before);
    chapter.dispose();
  });
  it("rejects invalid archives, missing OPF and truncated data", async () => {
    await expect(open(new Uint8Array(60))).rejects.toThrow("压缩包");
    await expect(open(fixtureEpub({ opf: false }))).rejects.toThrow("content.opf");
    await expect(open(fixtureEpub().slice(0,-20))).rejects.toThrow("压缩包");
  });
  it("uses bounded ranges for a large book and rejects incomplete responses", async () => {
    const bytes = fixtureEpub({ padding: 9*1024*1024 });
    const readBinary = vi.fn();
    const fetch = vi.fn(async (_, opts) => {
      const [,a,b] = /bytes=(\d+)-(\d+)/.exec(opts.headers.Range)!;
      expect(Number(b)-Number(a)).toBeLessThan(70000);
      return new Response(bytes.slice(Number(a),Number(b)+1), { status: 206, headers: { 'content-range': `bytes ${a}-${b}/${bytes.length}` } });
    });
    vi.stubGlobal("window", { fetch });
    const src = epubSource(bytes.length, "app://fixture", readBinary);
    const book = await EpubBook.open(src);
    expect((await book.chapter(1, doc)).root.textContent).toContain("第二章正文");
    fetch.mockResolvedValueOnce(new Response("no range"));
    await expect(src.read(0,10)).rejects.toThrow("不完整");
    fetch.mockResolvedValueOnce(new Response(bytes.slice(0,10), {status:206,headers:{'content-range': 'bytes 1-10/11'}}));
    await expect(src.read(0,10)).rejects.toThrow("分片");
    expect(readBinary).not.toHaveBeenCalled();
  });
  it("slices a single compressed Blob when the local resource ignores Range", async () => {
    const bytes = fixtureEpub({ padding: 9*1024*1024 });
    const fetch = vi.fn().mockResolvedValueOnce(new Response(bytes));
    const readBinary = vi.fn();
    vi.stubGlobal("window", { fetch });
    const book = await EpubBook.open(epubSource(bytes.length,"app://fixture",readBinary));
    expect((await book.chapter(1, doc)).root.textContent).toContain("第二章正文");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(readBinary).not.toHaveBeenCalled();
  });
  it("serializes per-book progress with other local writers and restores preferences", async () => {
    let disk: Record<string,unknown> = {};
    const storage = new SerializedPluginData({}, async data => { disk = data; });
    const state = new ReadingState({},storage);
    await Promise.all([state.save("a.epub",1,.55), storage.update({other: true}),state.save("b.epub",0,.1),state.configure({mode:"scrolled"})]);
    const restored = new ReadingState(disk,storage);
    expect(restored.get("a.epub")).toMatchObject({spineIndex:1,ratio:.55});
    expect(restored.get("b.epub")?.ratio).toBe(.1);
    expect(restored.preferences.mode).toBe("scrolled");
    expect(disk.other).toBe(true);
  });
});
