import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { bookAsset, buildBookIndex, linkedBookProgress, parseBookCard } from "../src/book-index";
import { BookLibrary } from "../src/book-library";
import { collectMarkdownReferences } from "../src/vault";

function fixture(notes: Record<string, unknown>, resolvedLinks: Record<string, Record<string, number>> = {}) {
  return {
    vault: {
      configDir: ".obsidian",
      getMarkdownFiles: () => Object.keys(notes).map(path => ({ path })),
      getFileByPath: (path: string) => notes[path] && { path },
      getAbstractFileByPath: (path: string) => notes[path] && { path }
    },
    metadataCache: {
      getFileCache: ({ path }: { path: string }) => ({ frontmatter: notes[path] }),
      getFirstLinkpathDest: (target: string) => {
        const path = Object.keys(notes).find(p => p === target || p.endsWith('/' + target + '.md'));
        return path ? { path } : null;
      },
      resolvedLinks
    }
  } as unknown as App;
}

describe("book metadata and relationships", () => {
  it("accepts numeric and quoted Douban scores within the ten-point scale",()=>{
    const score=(rating:unknown)=>parseBookCard("a.md",{type:"book",rating})?.rating;
    expect([8.6," 8.6 ",10].map(score)).toEqual([8.6,8.6,10]);
    for(const invalid of [null,0,-1,10.1,"暂无评分",[9]]) expect(score(invalid)).toBeUndefined();
  });
  it("renders a local Kanban badge only for linked books with saved progress", () => {
    const card = parseBookCard("A.md", {type:"book",ebook:"[[assets/a.epub]]"});
    const reading = {get:(path:string)=>path==="assets/a.epub"?{spineIndex:1,spineCount:4,ratio:.52,updatedAt:1}:undefined};
    expect(linkedBookProgress(card,reading)).toEqual({percent:38,label:"📖 38%"});
    expect(linkedBookProgress(parseBookCard("B.md",{type:"note",ebook:"assets/a.epub"}),reading)).toBeUndefined();
    expect(linkedBookProgress(parseBookCard("C.md",{type:"book",ebook:"assets/c.epub"}),reading)).toBeUndefined();
    expect(linkedBookProgress(card,{get:()=>({spineIndex:0,ratio:0,updatedAt:2})})).toEqual({percent:0,label:"📖 0%"});
    expect(linkedBookProgress(card,{get:()=>({page:12,pageCount:12,ratio:0,updatedAt:3})})).toEqual({percent:100,label:"📖 100%"});
  });
  it("normalizes optional scalar and list properties without treating a book's author as a recommender", () => {
    const card = parseBookCard("历史/《示例》.md", { type: "book", author: [" 甲 ", "乙", false, "乙"],
      category: " 传记 ", status: "在读", creator: " 小何 ", source_url: "https://example.org/source" });
    expect(card).toMatchObject({ title: "示例", authors: ["甲", "乙"], categories: ["传记"], status: "在读",
      recommendedBy: "小何", sourceUrl: "https://example.org/source" });
    expect(parseBookCard("a.md", { type: "book", title: "Title", author: "A", category: ["X", "Y"] }))
      .toMatchObject({ title: "Title", authors: ["A"], categories: ["X", "Y"], recommendedBy: undefined });
  });

  it("tolerates empty caches, invalid properties and incomplete frontmatter", () => {
    expect(buildBookIndex(fixture({}))).toEqual([]);
    expect(buildBookIndex(fixture({ "a.md": null, "b.md": [], "c.md": 3, "d.md": { type: ["book"] } }))).toEqual([]);
    expect(parseBookCard("broken.md", { type: "book", title: {}, category: [null], status: "unknown", author: 42,
      cover: [], ebook: {}, source_url: "javascript:alert(1)" })).toMatchObject({ title: "broken", authors: [], categories: [],
      status: undefined, cover: undefined, ebook: undefined, sourceUrl: undefined });
  });

  it("supports plain, relative, encoded, wiki and cached paths without disclosing private assets", () => {
    const source = "书库/a.md";
    expect(bookAsset("![[../assets/100%25%20img.png|80]]", source, "cover")).toBe("assets/100% img.png");
    expect(bookAsset("assets/test%.jpg", source, "cover")).toBe("assets/test%.jpg");
    expect(bookAsset("https://example.org/cover?id=42", source, "cover")).toBe("https://example.org/cover?id=42");
    expect(bookAsset("[[book.pdf#page=2|read]]", source, "ebook", () => "assets/book.pdf")).toBe("assets/book.pdf");
    expect(bookAsset("[[assets/book.EPUB]]", source, "ebook")).toBe("assets/book.EPUB");
    for (const path of ["私人笔记/books.pdf", "assets/../私人笔记/book.epub", "https://example.org/a.pdf", "file:///a.pdf", "a.md"]) {
      expect(bookAsset(path, source, "ebook")).toBeUndefined();
    }
    expect(bookAsset("[[a.jpg]]", source, "cover", () => "私人笔记/a.jpg")).toBeUndefined();
  });

  it("excludes generated reading table backlinks from private articles",()=>{
    const card="私人笔记/书库/书.md",ledger="私人笔记/阅读记录.md";
    const app=fixture({[card]:{type:"book"},[ledger]:{type:"reading-ledger"},"私人笔记/正文.md":{}},{[ledger]:{[card]:1},"私人笔记/正文.md":{[card]:1}});
    expect(buildBookIndex(app)[0].articles).toBe(1);
  });
  it("counts a note once per book, separates private annotations and updates from the next cache snapshot", () => {
    const path = "别处/书.md";
    const notes: Record<string, unknown> = {
      "私人笔记/读书批注/一.md": { type: "book-annotation", book: "[[书|alias]]" },
      "书库/批注/二.md": { type: "book-annotation", book: "别处/书.md" },
      "书库/批注/三.md": { type: "book-annotation" },
      "文章.md": { book: ["[[别处/书]]", "[[书]]", "[[其他]]"] },
      "引用.md": undefined, "私人笔记/随笔.md": { book: "[[书]]" },
      ".trash/旧.md": { type: "book" }, ".obsidian/plugin.md": { type: "book" },
      [path]: { type: "book" }, "别处/其他.md": { type: "book" }
    };
    const app = fixture(notes, Object.fromEntries(Object.keys(notes).filter(key => key !== path).map(key => [key, { [path]: 3 }])));
    const books = buildBookIndex(app);
    expect(books).toHaveLength(2);
    expect(books.find(b => b.path === path)).toMatchObject({ publicAnnotations: 1, privateAnnotations: 1, articles: 2 });
    expect(books.find(b => b.path !== path)).toMatchObject({ publicAnnotations: 0, privateAnnotations: 0, articles: 1 });
    delete notes["书库/批注/二.md"];
    delete notes["引用.md"];
    expect(buildBookIndex(app).find(b => b.path === path)).toMatchObject({ publicAnnotations: 0, privateAnnotations: 1, articles: 1 });
  });

  it("keeps imported wiki links in the existing asset audit", () => {
    const src = '---\ntype: book\ncover: "[[assets/a.png]]"\nebook: "[[assets/book.epub]]"\n---\n';
    expect(collectMarkdownReferences(src, "书库/《A》.md")).toEqual(["assets/a.png", "assets/book.epub"]);
  });

  it("rejects duplicate cards and article destinations outside public notes before writing", async () => {
    const app = fixture({ "书库/《书》.md": { type: "book" }, "私人笔记/隐藏.md": { type: "book" }, "私人笔记/书库/《书》.md": { type: "book" } });
    const library = new BookLibrary(app, () => "", vi.fn());
    await expect(library.create({ title: "《书》", author: "", category: "" })).rejects.toThrow("已存在");
    await expect(library.create({ title: "《书》", author: "", category: "",shared:true })).rejects.toThrow("已存在");
    await expect(library.createArticle("私人笔记/书库/《书》.md", "长文", "public")).rejects.toThrow("私人书库");
    for (const folder of ["私人笔记", "assets", "../dir", ".obsidian", "C:/dir", "dir/../../other"]) {
      await expect(library.createArticle("书库/《书》.md", "我的笔记", folder)).rejects.toThrow(/公共|相对目录/);
    }
    await expect(library.createArticle("私人笔记/隐藏.md", "长文", "public")).rejects.toThrow("书籍卡不存在");
  });
});
