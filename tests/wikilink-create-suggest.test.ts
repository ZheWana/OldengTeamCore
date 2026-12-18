import { describe, expect, it, vi } from "vitest";
import { TFile, TFolder, type App, type Editor } from "obsidian";
import { WikiLinkCreateSuggest, tryExpandWikiLinkToFolderOnTab } from "../src/wikilink-create-suggest";

vi.mock("obsidian", async (importOriginal) => ({
  ...await importOriginal<typeof import("obsidian")>(),
  EditorSuggest: class {
    constructor(readonly app: App) {}
  },
  Notice: class {}
}));

function folder(path: string): TFolder {
  return Object.assign(new TFolder(), { path, name: path.split("/").at(-1) });
}

function note(path: string): TFile {
  return Object.assign(new TFile(), {
    path, basename: path.split("/").at(-1)!.slice(0, -3),
    parent: folder(path.slice(0, path.lastIndexOf("/") + 1).slice(0, -1) || "/")
  });
}

function fixture(files: string[] = [], folders: string[] = []) {
  const notes = files.map(note);
  const loaded = [...notes, ...folders.map(folder)];
  const create = vi.fn();
  const createFolder = vi.fn().mockResolvedValue(undefined);
  const app = {
    vault: {
      configDir: ".obsidian", getMarkdownFiles: () => notes, getAllLoadedFiles: () => loaded,
      getAbstractFileByPath: (path: string) => loaded.find(item => item.path === path),
      adapter: { exists: async () => false }, createFolder, create
    },
    workspace: { getActiveFile: () => null },
    metadataCache: { getFirstLinkpathDest: (target: string) => notes.find(item => item.path === target + ".md") }
  } as unknown as App;
  const suggest = new WikiLinkCreateSuggest(app);
  const current = note("课题/草稿/当前.md");
  function complete(prefix: string, file = current, suffix = "]]") {
    const replaceRange = vi.fn(), setCursor = vi.fn();
    const cursor = { line: 2, ch: prefix.length };
    const editor = { getLine: () => prefix + suffix, getCursor: () => cursor, replaceRange, setCursor } as unknown as Editor;
    const trigger = suggest.onTrigger(cursor, editor, file);
    const context = trigger && { ...trigger, editor, file };
    suggest.context = context;
    const items = context ? suggest.getSuggestions(context) : [];
    const candidate = items.find(item => item.kind === "create");
    return { trigger, items, candidate, editor, replaceRange, setCursor };
  }
  return { app, suggest, complete, create, createFolder };
}

describe("wiki link creation paths", () => {
  it.each([
    ["新文章", "课题/草稿/新文章.md"],
    ["  实验记录.MD  ", "课题/草稿/实验记录.md"],
    ["/根笔记", "根笔记.md"],
    ["文库/物理/光学/折射率", "文库/物理/光学/折射率.md"],
    ["/ 文库 // 电子 / 放大器.md", "文库/电子/放大器.md"],
    ["专题/./初稿/../正文", "专题/正文.md"],
    ["./资料/笔记", "资料/笔记.md"],
    ["../资料/笔记", "资料/笔记.md"],
    ['问<题>:/数\\据/实*验?\"表', "问题/数据/实验表.md"],
    ["  目录  / 空格   ", "目录/空格.md"],
    ["版本1.2", "课题/草稿/版本1.2.md"],
    // Characterize the current rule: the dot precedes the appended extension.
    ["尾点.  ", "课题/草稿/尾点..md"]
  ])("resolves %s to %s", (query, path) => {
    const { candidate } = fixture().complete("前文【【" + query, undefined, "】】");
    expect(candidate?.targetPath).toBe(path);
  });

  it("uses the vault root for a root-level source", () => {
    expect(fixture().complete("[[概览", note("首页.md")).candidate).toMatchObject({
      title: "概览", targetPath: "概览.md", folderLabel: "知识库根目录"
    });
  });

  it.each(["普通文本", "[[", "[[   ", "[[目录/  ", "[[.md", '[[<>:\"\\?*', "[[新名|别名", "[[笔记#标题", "[[#标题", "[[笔记^块", "[[已关闭]]", "【【已关闭】】"])("leaves %s to the native editor", prefix => {
    expect(fixture().complete(prefix).trigger).toBeNull();
  });

  it("defers partial and case-insensitive matches and rejects existing sanitized paths", () => {
    const { complete } = fixture(["课题/草稿/Design.md", "目录/旧笔记.md"]);
    expect(complete("[[desI").trigger).toBeNull();
    expect(complete("[[目录/旧笔记").trigger).toBeNull();
    expect(complete("[[Design.md").candidate).toBeUndefined();
    expect(complete("[[目录/旧?笔记").candidate).toBeUndefined();
  });

  it("creates nested folders and inserts a qualified link for duplicate basenames", async () => {
    const { complete, suggest, createFolder, create } = fixture(["旧/项目.md"]);
    const { candidate, replaceRange, setCursor } = complete("参见[[新/计划/项目");
    expect(candidate).toBeDefined();
    suggest.selectSuggestion(candidate!);
    const link = "[[新/计划/项目|项目]]";
    expect(replaceRange).toHaveBeenCalledWith(link, { line: 2, ch: 2 }, { line: 2, ch: "参见[[新/计划/项目]]".length });
    expect(setCursor).toHaveBeenCalledWith({ line: 2, ch: 2 + link.length });
    await vi.waitFor(() => expect(create).toHaveBeenCalledWith("新/计划/项目.md", "# 项目\n\n"));
    expect(createFolder).toHaveBeenCalledWith("新/计划");
  });
});

describe("wiki link folder completion", () => {
  it("excludes configuration and asset folders, expands without creating a note", () => {
    const { complete, suggest, create } = fixture([], [".team/专题", ".obsidian/专题", "assets/专题", "私人笔记/assets/专题", "公开/专题"]);
    const { items, replaceRange, setCursor } = complete("【【专题", undefined, "】】");
    const choices = items.filter(item => item.kind === "folder");
    expect(choices.map(item => item.folderPath)).toEqual(["公开/专题"]);
    suggest.selectSuggestion(choices[0]);
    expect(replaceRange).toHaveBeenCalledWith("[[公开/专题/]]", { line: 2, ch: 0 }, { line: 2, ch: 6 });
    expect(setCursor).toHaveBeenCalledWith({ line: 2, ch: "[[公开/专题/".length });
    expect(create).not.toHaveBeenCalled();
  });

  it.each([["[[笔记|射频]]", ""], ["[[射频", "]]"], ["[[资料/射频/射频]]", ""]])("expands %s on second Tab", (prefix, suffix) => {
    const { app, complete } = fixture(["资料/射频/射频.md"], ["资料/射频"]);
    const { editor, replaceRange, setCursor } = complete(prefix, undefined, suffix);
    expect(tryExpandWikiLinkToFolderOnTab(app, editor)).toBe(true);
    expect(replaceRange).toHaveBeenCalledWith("[[资料/射频/]]", { line: 2, ch: 0 }, { line: 2, ch: prefix.length + suffix.length });
    expect(setCursor).toHaveBeenCalledWith({ line: 2, ch: "[[资料/射频/".length });
  });
});
