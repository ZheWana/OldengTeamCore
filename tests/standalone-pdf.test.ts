import { expect, it, vi } from "vitest";
import { standaloneBook, standalonePdf, epubSourceLabel, pdfCitation, insertPdfReply } from "../src/standalone-pdf";

it("validates standalone EPUBs and cites chapters without leaking temporary paths",()=>{
  const path="私人笔记/海#岸.EPUB";
  expect(standaloneBook(path,"","config")).toEqual({path,title:"海#岸.EPUB",card:""});
  expect(standaloneBook(path,"card.md","config")).toBeUndefined();
  for (const bad of ["config/a.epub","../a.epub","C:/a.epub",".trash/a.epub","a\tb.epub"]) expect(standaloneBook(bad,"","config")).toBeUndefined();
  expect(epubSourceLabel(path,"海#岸.EPUB",1,"岛屿")).toBe("[[私人笔记/海%23岸.EPUB]]第 2 章 · 岛屿");
  expect(epubSourceLabel("external-epub:id.epub","海#岸.EPUB",1,"岛屿",true)).toBe("《海#岸.EPUB》第 2 章 · 岛屿");
});

it("opens ordinary, private and on-demand PDFs without manufacturing a card", () => {
  for (const path of ["论文/资料.PDF", "私人笔记/资料.PDF", "assets/资料.PDF"]) {
    expect(standalonePdf(path, undefined, ".custom")).toEqual({path,title:"资料.PDF",card:""});
    expect(standalonePdf(path, "书库/书.md", ".custom")).toBeUndefined();
  }
  for (const path of ["a.epub", "../a.pdf", "config/file.pdf", "a/../b.pdf", "C:/a.pdf"]) {
    expect(standalonePdf(path,"","config")).toBeUndefined();
  }
});

it("keeps the cited PDF path and page when inserting at the visible split cursor", () => {
  const file = {path:"摘录.md"}, containerEl = {getClientRects:()=>[{}]};
  const cursor = {line:0,ch:1};
  const editor = { getValue:()=>"甲乙", getCursor:()=>cursor, posToOffset:()=>1, offsetToPos:vi.fn(), setCursor:vi.fn(),
    replaceRange:vi.fn(), cm:{contentDOM:{isContentEditable:true},state:{readOnly:false},dom:containerEl} };
  const view = {file,containerEl,getMode:()=>"source",editor};
  const app = {workspace:{getLeavesOfType:()=>[{view},{view:{...view,getMode:()=>"preview"}}]},vault:{getFileByPath:()=>file}};
  const path = "研究/资料 A.pdf", body = pdfCitation("**潮汐**\n",path,7);
  expect(body).toBe("**潮汐**\n\n[[研究/资料 A.pdf#page=7]]");
  expect(pdfCitation("原文","论文/A#1[图].pdf",2)).toBe("原文\n\n[[论文/A%231%5B图%5D.pdf#page=2]]");
  const insert = (source=path) => insertPdfReply(app as never, containerEl as never, source, body);
  expect(insert()).toBe(file.path);
  expect(editor.replaceRange).toHaveBeenCalledWith(`\n\n${body}\n\n`,cursor);
  expect(()=>insert("私人笔记/研究.pdf")).toThrow(/私人/);
  expect(()=>insert("私人笔记/研究.epub")).toThrow(/私人/);
  editor.cm.state.readOnly = true;
  expect(()=>insert("研究.epub")).toThrow(/章节引用/);
  expect(()=>insert()).toThrow(/复制/);
  expect(editor.replaceRange).toHaveBeenCalledOnce();
});
