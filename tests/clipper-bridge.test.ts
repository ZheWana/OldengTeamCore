import { describe, expect, it, vi } from "vitest";
import type { App, TFile } from "obsidian";
import {
  buildClipperContext,
  encodeClipperPairingCode,
  handleClipperSave,
  sanitizeClipFilename
} from "../src/clipper-bridge";
import { PRIVATE_FOLDER } from "../src/constants";
import { DEFAULT_SETTINGS, type TeamCoreSettings } from "../src/types";

function makeTFile(path: string): TFile {
  const name = path.split("/").pop() ?? path;
  const dot = name.lastIndexOf(".");
  return {
    path,
    name,
    basename: dot > 0 ? name.slice(0, dot) : name,
    extension: dot > 0 ? name.slice(dot + 1) : "",
    stat: { ctime: 1000, mtime: 1000, size: 100 }
  } as unknown as TFile;
}

function createClipperTestApp() {
  const textFiles = new Map<string, { file: TFile; content: string }>([
    ["01-硬件与电路/电力电子/笔记.md", { file: makeTFile("01-硬件与电路/电力电子/笔记.md"), content: "# 笔记\n" }],
    [`${PRIVATE_FOLDER}/个人看板.md`, {
      file: makeTFile(`${PRIVATE_FOLDER}/个人看板.md`),
      content: "---\nkanban-plugin: board\n---\n\n## 灵感\n\n- [ ] 已有任务\n\n%% kanban:settings\n```\n{\"kanban-plugin\":\"board\"}\n```\n%%\n"
    }]
  ]);
  const binaryFiles = new Map<string, Uint8Array>();
  const openedFiles: string[] = [];

  const app = {
    vault: {
      configDir: ".obsidian",
      getName: () => "OldengVault",
      getMarkdownFiles: () => [...textFiles.values()].map((e) => e.file),
      getAbstractFileByPath: (p: string) => textFiles.get(p)?.file ?? null,
      read: async (f: TFile) => textFiles.get(f.path)?.content ?? "",
      process: async (f:TFile, apply:(text:string)=>string) => {
        const content=apply(textFiles.get(f.path)!.content);
        textFiles.set(f.path,{file:f,content});
        return content;
      },
      create: async (p: string, content: string) => {
        const created = makeTFile(p);
        textFiles.set(p, { file: created, content });
        return created;
      },
      modify: async (f: TFile, content: string) => {
        textFiles.set(f.path, { file: f, content });
      },
      createFolder: async () => {},
      adapter: {
        exists: async (p: string) => textFiles.has(p) || binaryFiles.has(p),
        mkdir: async () => {},
        writeBinary: async (p: string, data: ArrayBuffer) => {
          binaryFiles.set(p, new Uint8Array(data.slice(0)));
        }
      }
    },
    workspace: {
      getLeaf: () => ({
        openFile: async (file: TFile) => {
          openedFiles.push(file.path);
        }
      })
    }
  } as unknown as App;

  return { app, textFiles, binaryFiles, openedFiles };
}

describe("Clipper bridge", () => {
  it('refreshes the default board and column before context and save',async()=>{
    const {app,textFiles}=createClipperTestApp();
    const settings={...DEFAULT_SETTINGS},path=`${PRIVATE_FOLDER}/个人看板.md`;
    const deps={app,getSettings:()=>settings,getDisplayName:(s:string)=>s,refreshInboxRoute:async()=>{
      settings.inboxTargetNotePath=path;settings.inboxTargetSection='灵感';
    }};
    expect((await buildClipperContext(deps)).inboxTargetNotePath).toBe(path);
    settings.inboxTargetNotePath='私人笔记/旧.md';settings.inboxTargetSection='旧列';
    await handleClipperSave(deps,{scope:'private',title:'换板测试',url:'https://example.org',markdown:'test',addToKanban:true});
    expect(textFiles.get(path)?.content).toContain('换板测试');
    expect(textFiles.get(path)?.content).not.toContain('旧列');
  });
  const bookMeta = { title: "潮汐", authors: ["林一", "林二"], categories: ["自然", "随笔"],
    coverUrl: "https://example.org/cover.jpg", isbn: "0123456789", rating: 8.6, publisher: "海岸出版社",
    sourceUrl: "https://book.douban.com/subject/123456/" };
  const bookPayload = { bookMeta, scope: "public" as const, markdown: "关于海的简介。",
    images: [{ placeholder: "book-cover", base64: btoa("cover"), mime: "image/jpeg" }] };

  it("creates an indexed public book with a quoted content-addressed cover and concise introduction", async () => {
    const { app, textFiles, binaryFiles, openedFiles } = createClipperTestApp();
    const onPublicAssetImported = vi.fn();
    const saved = await handleClipperSave({app, getSettings: () => ({...DEFAULT_SETTINGS,gitUsername:"Reader"}),
      getDisplayName: () => "Alias", onPublicAssetImported}, bookPayload);
    expect(saved).toMatchObject({path:"书库/《潮汐》.md",scope:"public",importedImages:1,failedImages:0});
    const asset = [...binaryFiles.keys()][0];
    expect(asset).toMatch(/^assets\/tc-sha256-[a-f0-9]{64}\.jpg$/);
    expect(new TextDecoder().decode(binaryFiles.get(asset))).toBe("cover");
    expect(onPublicAssetImported).toHaveBeenCalledExactlyOnceWith(asset);
    const content = textFiles.get(saved.path)!.content;
    for (const field of ['type: book','title: "潮汐"','author: ["林一","林二"]','category: ["自然","随笔"]',
      'status: "想读"','recommended_by: "Reader"','isbn: "0123456789"','rating: 8.6','publisher: "海岸出版社"',
      `source_url: "${bookMeta.sourceUrl}"`, `cover: "[[${asset}]]"`]) expect(content.split("\n")).toContain(field);
    expect(content.split("\n---\n")[1]).toBe("关于海的简介。\n");
    expect(openedFiles).toEqual([saved.path]);
  });

  it("refuses a duplicate before importing the image or touching an existing ebook binding", async () => {
    const { app, textFiles, binaryFiles, openedFiles } = createClipperTestApp();
    const path = "书库/《潮汐》.md";
    const original = '---\ntype: book\nebook: "[[assets/original.epub]]"\n---\n';
    textFiles.set(path,{file:makeTFile(path),content:original});
    await expect(handleClipperSave({app,getSettings:()=>DEFAULT_SETTINGS,getDisplayName:()=>""},bookPayload)).rejects.toThrow("同名书籍卡已存在");
    expect(textFiles.get(path)?.content).toBe(original);
    expect(textFiles.has("书库/《潮汐》-2.md")).toBe(false);
    expect(binaryFiles.size).toBe(0);
    expect(openedFiles).toEqual([]);
  });

  it("defaults books to private even if an old public folder is supplied and separates identical covers", async () => {
    const {app,textFiles,binaryFiles} = createClipperTestApp();
    const onPublicAssetImported = vi.fn();
    const deps = {app,getSettings:()=>DEFAULT_SETTINGS,getDisplayName:()=>"",onPublicAssetImported};
    const saved = await handleClipperSave(deps,{...bookPayload,scope:undefined,folder:"书库"});
    expect(saved.path).toBe("私人笔记/书库/《潮汐》.md");
    const [privateAsset] = binaryFiles.keys();
    expect(privateAsset).toMatch(/^私人笔记\/assets\/tc-sha256-[a-f0-9]{64}\.jpg$/);
    expect(binaryFiles.size).toBe(1);
    expect(textFiles.get(saved.path)?.content).toContain(`cover: "[[${privateAsset}]]"`);
    expect(onPublicAssetImported).not.toHaveBeenCalled();
    const shared = await handleClipperSave(deps,{...bookPayload,folder:"私人笔记/剪藏"});
    expect(shared.path).toBe("书库/《潮汐》.md");
    expect(textFiles.get(shared.path)?.content).not.toContain("私人笔记/");
    expect(binaryFiles.size).toBe(2);
    expect(onPublicAssetImported).toHaveBeenCalledExactlyOnceWith(privateAsset.slice("私人笔记/".length));
  });

  it("prevents private book links in public notes before writing anything", async () => {
    const {app,textFiles,binaryFiles} = createClipperTestApp();
    const deps = {app,getSettings:()=>DEFAULT_SETTINGS,getDisplayName:()=>""};
    await expect(handleClipperSave(deps,{...bookPayload,scope:"private",linkTargetNotePath:"公开看板.md"})).rejects.toThrow("私人书籍卡");
    expect(textFiles.has("私人笔记/书库/《潮汐》.md")).toBe(false);
    expect(binaryFiles.size).toBe(0);
  });

  it.each(["private", "public"] as const)("saves metadata without image side effects when the extension skips a failed %s cover", async scope => {
    const {app,textFiles,binaryFiles} = createClipperTestApp();
    const onPublicAssetImported = vi.fn();
    const saved = await handleClipperSave({app,getSettings:()=>DEFAULT_SETTINGS,getDisplayName:()=>"",onPublicAssetImported},
      {...bookPayload,scope,bookMeta:{...bookMeta,coverUrl:undefined},images:[]});
    expect(saved.path).toBe(`${scope === "private" ? "私人笔记/" : ""}书库/《潮汐》.md`);
    const content = textFiles.get(saved.path)!.content;
    for (const field of ['title: "潮汐"','author: ["林一","林二"]','isbn: "0123456789"','rating: 8.6','关于海的简介。']) expect(content).toContain(field);
    expect(content).not.toMatch(/^cover:/m);
    expect(binaryFiles.size).toBe(0);
    expect(onPublicAssetImported).not.toHaveBeenCalled();
  });

  it("prevents partial cards on missing cover data", async () => {
    const {app,textFiles,binaryFiles} = createClipperTestApp();
    const deps = {app,getSettings:()=>DEFAULT_SETTINGS,getDisplayName:()=>""};
    await expect(handleClipperSave(deps,{...bookPayload,scope:"private",images:[]})).rejects.toThrow("封面本地化失败");
    await expect(handleClipperSave(deps,{...bookPayload,images:[]})).rejects.toThrow("封面本地化失败");
    expect(textFiles.has("书库/《潮汐》.md")).toBe(false);
    expect(binaryFiles.size).toBe(0);
  });

  it("encodes pairing code and sanitizes Windows-illegal filenames", () => {
    const code = encodeClipperPairingCode(27124, "secret-token", "OldengVault");
    expect(code.startsWith("tcclip1.")).toBe(true);
    expect(sanitizeClipFilename('开关电源: LLC/PFC <测试>?*')).toBe("开关电源 LLC PFC 测试");
  });

  it("returns real-time vault folders and saves private clip with content-addressed images and Kanban card", async () => {
    const { app, textFiles, binaryFiles, openedFiles } = createClipperTestApp();
    const settings: TeamCoreSettings = {
      ...DEFAULT_SETTINGS,
      gitUsername: "wangzhe",
      inboxTargetNotePath: `${PRIVATE_FOLDER}/个人看板.md`,
      inboxTargetSection: "灵感"
    };
    const onPublicAssetImported = vi.fn();
    const deps = {
      app,
      getSettings: () => settings,
      getDisplayName: (u: string) => (u === "wangzhe" ? "王哲" : u),
      onPublicAssetImported
    };

    const ctx = await buildClipperContext(deps);
    expect(ctx.vaultName).toBe("OldengVault");
    expect(ctx.displayName).toBe("王哲");
    expect(ctx.inboxIsKanban).toBe(true);
    expect(ctx.publicFolders).toContain("01-硬件与电路/电力电子");

    const imgBase64 = Buffer.from("fake-png-content-123").toString("base64");
    const saved = await handleClipperSave(deps, {
      title: "LLC 谐振变换器详解",
      url: "https://mp.weixin.qq.com/s/test",
      siteName: "微信公众号",
      author: "老登实验室",
      publishedAt: "2026-11-25 14:30",
      scope: "private",
      folder: `${PRIVATE_FOLDER}/剪藏`,
      tags: ["电力电子"],
      markdown: "原理如下：\n\n![[clip-img-0]]\n",
      images: [{ placeholder: "clip-img-0", base64: imgBase64, mime: "image/png", filename: "fig1.png" }],
      addToKanban: true,
      openInObsidian: true
    });

    expect(saved.ok).toBe(true);
    expect(saved.path).toBe(`${PRIVATE_FOLDER}/剪藏/LLC 谐振变换器详解.md`);
    expect(saved.importedImages).toBe(1);
    expect(saved.addedToKanban).toBe(true);
    expect(onPublicAssetImported).not.toHaveBeenCalled();
    expect(openedFiles).toEqual([saved.path]);

    const savedNote = textFiles.get(saved.path)?.content ?? "";
    expect(savedNote).toContain('source: "https://mp.weixin.qq.com/s/test"');
    expect(savedNote).toContain('published_at: "2026-11-25 14:30"');
    expect(savedNote).toContain(`![[${PRIVATE_FOLDER}/assets/tc-sha256-`);
    expect(binaryFiles.size).toBe(1);

    const kanbanContent = textFiles.get(`${PRIVATE_FOLDER}/个人看板.md`)?.content ?? "";
    expect(kanbanContent).toContain(`[[${PRIVATE_FOLDER}/剪藏/LLC 谐振变换器详解|LLC 谐振变换器详解]]`);
  });

  it("saves public clips into assets/ and notifies coordinator for S3 upload", async () => {
    const { app, binaryFiles } = createClipperTestApp();
    const settings: TeamCoreSettings = { ...DEFAULT_SETTINGS, gitUsername: "wangzhe" };
    const onPublicAssetImported = vi.fn();

    const saved = await handleClipperSave(
      { app, getSettings: () => settings, getDisplayName: (u) => u, onPublicAssetImported },
      {
        title: "公共技术笔记",
        scope: "public",
        folder: "01-硬件与电路/电力电子",
        markdown: "内容\n\n![[clip-img-0]]",
        images: [{ placeholder: "clip-img-0", base64: Buffer.from("public-img").toString("base64"), mime: "image/jpeg" }]
      }
    );

    expect(saved.path).toBe("01-硬件与电路/电力电子/公共技术笔记.md");
    expect(saved.importedImages).toBe(1);
    expect(onPublicAssetImported).toHaveBeenCalledTimes(1);
    const assetKey = [...binaryFiles.keys()][0];
    expect(assetKey).toMatch(/^assets\/tc-sha256-[0-9a-f]{64}\.jpg$/);
  });
});
