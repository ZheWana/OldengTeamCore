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
