import { describe, expect, it } from "vitest";
import { validateFile } from "../src/book-library";
import { ebookTitleMatches } from "../src/book-title";

describe("ebook import guards", () => {
  it.each([["a.pdf", "PK\x03\x04"], ["a.epub", "%PDF-"], ["a.pdf", "%PDF"], ["a.epub", "PK\x05\x06"]])("rejects incorrect headers for %s", async (name, data) => {
    await expect(validateFile(new File([data], name), "ebook")).rejects.toThrow(/不是有效的 (PDF|EPUB)/);
  });
  it.each([["a.PDF", "%PDF-1.7"], ["a.EPUB", "PK\x03\x04abc"]])("accepts the header of %s", async (name, data) => {
    await validateFile(new File([data], name), "ebook");
  });
  it.each([
    ["山_海（原书第2版）_高清扫描版.pdf", "《山海》：旅行笔记", true],
    ["Sea-Log — notes.epub", "SEA LOG: Volume I", true],
    ["潮汐图解.epub", "潮汐", true], ["潮汐.pdf", "图解潮汐", true],
    ["航海日志.pdf", "山海", false], ["---.epub", "潮汐", false]
  ] as const)("compares %s to %s", (file, title, matches) => {
    expect(ebookTitleMatches(file, title)).toBe(matches);
  });
});
