import { describe, expect, it, vi } from "vitest";
import { TFile, type App } from "obsidian";
import { AuthorDisplayService } from "../src/author-display";
import {
  AI_BRIDGE_TOOLS,
  handleAiMcpRequest,
  resolvePrivateMarkdownPath,
  resolvePublicMarkdownPath,
  type AiBridgeContext
} from "../src/ai-bridge";
import {
  renderAgentsMarkdown,
  renderClaudeMdPointer,
  renderMcpConfigJson,
  renderMcpStdioShimScript
} from "../src/ai-workspace";
import { exportSettings, importSettings, mergeSettings } from "../src/config";
import { PRIVATE_FOLDER, UNCLAIMED_AUTHOR } from "../src/constants";
import type { FileAuthorService } from "../src/file-authors";
import { DEFAULT_SETTINGS, type TeamCoreSettings } from "../src/types";

function makeTFile(path: string, size = 120, mtime = 1_700_000_000_000): TFile {
  const parts = path.split("/");
  const name = parts[parts.length - 1] ?? path;
  const dot = name.lastIndexOf(".");
  return {
    path,
    name,
    basename: dot > 0 ? name.slice(0, dot) : name,
    extension: dot > 0 ? name.slice(dot + 1) : "",
    stat: { ctime: mtime, mtime, size }
  } as unknown as TFile;
}

function createMockAiContext(overrides: Partial<TeamCoreSettings> = {}) {
  const settings: TeamCoreSettings = {
    ...DEFAULT_SETTINGS,
    gitUsername: "wangzhe",
    authorDisplayMappings: { wangzhe: "王哲", fjc: "冯骥川" },
    aiBridgeEnabled: true,
    aiBridgeAllowWrite: true,
    aiBridgeAllowPrivateNotes: false,
    ...overrides
  };

  const files = new Map<string, { file: TFile; content: string }>([
    ["技术笔记/FPGA.md", { file: makeTFile("技术笔记/FPGA.md", 200, 1000), content: "# FPGA\n[[技术笔记/DDR]]\n" }],
    ["技术笔记/DDR.md", { file: makeTFile("技术笔记/DDR.md", 150, 2000), content: "# DDR\n" }],
    [`${PRIVATE_FOLDER}/草稿.md`, { file: makeTFile(`${PRIVATE_FOLDER}/草稿.md`, 80, 3000), content: "# 草稿\n私人想法\n" }]
  ]);
  const binaryFiles = new Map<string, Uint8Array>();

  const manualAuthors = new Map<string, string[]>();
  const setAuthors = vi.fn(async (paths: readonly string[], authors: readonly string[]) => {
    for (const p of paths) manualAuthors.set(p, [...authors]);
  });
  const clearAuthors = vi.fn(async (paths: readonly string[]) => {
    for (const p of paths) manualAuthors.delete(p);
  });
  const authorService = {
    getAuthors: async (path: string) => manualAuthors.get(path) ?? (path === "技术笔记/DDR.md" ? [UNCLAIMED_AUTHOR] : ["王哲"]),
    getAuthorsByPaths: async (paths: readonly string[]) => {
      const map = new Map<string, string[]>();
      for (const p of paths) {
        map.set(p, manualAuthors.get(p) ?? (p === "技术笔记/DDR.md" ? [UNCLAIMED_AUTHOR] : ["王哲"]));
      }
      return map;
    },
    setAuthors,
    clearAuthors
  } as unknown as FileAuthorService;

  const triggerPublicSync = vi.fn(async () => {});
  const triggerPrivateSync = vi.fn(async () => {});
  const refreshAuthorDisplays = vi.fn();

  const app = {
    vault: {
      configDir: ".obsidian-custom",
      getMarkdownFiles: () => [...files.values()].map((entry) => entry.file),
      getAbstractFileByPath: (p: string) => files.get(p)?.file ?? null,
      read: async (file: TFile) => files.get(file.path)?.content ?? "",
      create: async (p: string, content: string) => {
        const created = makeTFile(p, content.length, Date.now());
        files.set(p, { file: created, content });
        return created;
      },
      modify: async (file: TFile, content: string) => {
        files.set(file.path, { file, content });
      },
      append: async (file: TFile, content: string) => {
        const prev = files.get(file.path)?.content ?? "";
        files.set(file.path, { file, content: `${prev}${content}` });
      },
      createFolder: async () => {},
      adapter: {
        exists: async (p: string) => files.has(p) || binaryFiles.has(p) || !p.includes("."),
        mkdir: async () => {},
        writeBinary: async (p: string, data: ArrayBuffer) => {
          binaryFiles.set(p, new Uint8Array(data.slice(0)));
        }
      }
    },
    fileManager: {
      renameFile: async (file: TFile, newPath: string) => {
        const entry = files.get(file.path);
        if (!entry) throw new Error("not found");
        files.delete(file.path);
        const moved = makeTFile(newPath, entry.content.length, Date.now());
        files.set(newPath, { file: moved, content: entry.content });
      },
      trashFile: async (file: TFile) => {
        files.delete(file.path);
      }
    },
    metadataCache: {
      resolvedLinks: {
        "技术笔记/FPGA.md": { "技术笔记/DDR.md": 1 }
      },
      unresolvedLinks: {
        "技术笔记/FPGA.md": { "缺失页面": 1 }
      },
      getFileCache: (file: TFile) => {
        if (file.path === "技术笔记/FPGA.md") {
          return {
            tags: [{ tag: "#fpga" }],
            headings: [{ level: 1, heading: "FPGA" }],
            frontmatter: { status: "active" }
          };
        }
        return null;
      }
    }
  } as unknown as App;

  const ctx: AiBridgeContext = {
    app,
    getSettings: () => settings,
    getSnapshot: () => ({ state: "synced", pendingFiles: [] }),
    getAuthorService: () => authorService,
    getAuthorDisplay: () => new AuthorDisplayService(settings.authorDisplayMappings),
    getLocalChangeSnapshot: async () => ({ publicChanges: [], privateChanges: [], privateSyncEnabled: settings.privateSyncEnabled }),
    triggerPublicSync,
    triggerPrivateSync,
    refreshAuthorDisplays
  };

  return { ctx, settings, files, setAuthors, clearAuthors, triggerPublicSync, triggerPrivateSync, refreshAuthorDisplays };
}

describe("AI workspace config & local MCP bridge", () => {
  it("renders AGENTS.md, CLAUDE.md, .mcp.json, and stdio shim without hardcoded configDir or secrets", () => {
    const agents = renderAgentsMarkdown({ authorDisplayMappings: { wangzhe: "王哲", fjc: "冯骥川" } }, ".custom-cfg");
    expect(agents).toContain("`wangzhe` | 王哲");
    expect(agents).toContain("`fjc` | 冯骥川");
    expect(agents).toContain(PRIVATE_FOLDER);
    expect(agents).toContain(".custom-cfg/plugins/team-core/mcp-stdio.mjs");

    const mcpJson = JSON.parse(renderMcpConfigJson(".custom-cfg")) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(mcpJson.mcpServers["oldeng-team-core"]).toEqual({
      command: "node",
      args: [".custom-cfg/plugins/team-core/mcp-stdio.mjs"]
    });
    expect(renderClaudeMdPointer()).toBe("@AGENTS.md\n");
    expect(renderMcpStdioShimScript()).toContain("ai-bridge.json");
  });

  it("keeps AI Bridge toggles local-only and excludes them from shared team config bundles", () => {
    expect(mergeSettings({}).aiBridgeEnabled).toBe(true);
    expect(mergeSettings({}).aiBridgeAllowPrivateNotes).toBe(true);
    const merged = mergeSettings({ aiBridgeEnabled: false, aiBridgeAllowWrite: false, aiBridgeAllowPrivateNotes: true });
    expect(merged.aiBridgeEnabled).toBe(false);
    expect(merged.aiBridgeAllowWrite).toBe(false);
    expect(merged.aiBridgeAllowPrivateNotes).toBe(true);

    const exported = exportSettings(merged);
    const imported = importSettings(exported, { ...DEFAULT_SETTINGS, aiBridgeEnabled: false, aiBridgeAllowPrivateNotes: false });
    expect(imported.aiBridgeEnabled).toBe(false);
    expect(imported.aiBridgeAllowPrivateNotes).toBe(false);
  });

  it("enforces path confinement for private and public Markdown paths", () => {
    expect(resolvePrivateMarkdownPath("想法/记录")).toBe(`${PRIVATE_FOLDER}/想法/记录.md`);
    expect(resolvePrivateMarkdownPath(`${PRIVATE_FOLDER}/a.md`)).toBe(`${PRIVATE_FOLDER}/a.md`);
    expect(() => resolvePrivateMarkdownPath("../public.md")).toThrow();
    expect(() => resolvePublicMarkdownPath(`${PRIVATE_FOLDER}/secret.md`, ".obsidian-custom")).toThrow();
    expect(() => resolvePublicMarkdownPath("assets/a.md", ".obsidian-custom")).toThrow();
    expect(() => resolvePublicMarkdownPath(".obsidian-custom/a.md", ".obsidian-custom")).toThrow();
    expect(resolvePublicMarkdownPath("技术笔记/新文章", ".obsidian-custom")).toBe("技术笔记/新文章.md");
  });

  it("handles MCP handshake, public graph inspection, unclaimed listing, and write guards", async () => {
    const { ctx, settings, setAuthors } = createMockAiContext({ aiBridgeAllowWrite: false, aiBridgeAllowPrivateNotes: false });

    const init = await handleAiMcpRequest(ctx, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
    expect((init?.result as { serverInfo: { name: string } }).serverInfo.name).toBe("oldeng-team-core");

    const list = await handleAiMcpRequest(ctx, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect((list?.result as { tools: unknown[] }).tools.length).toBe(AI_BRIDGE_TOOLS.length);

    const infoRes = await handleAiMcpRequest(ctx, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_note_info", arguments: { path: "技术笔记/DDR.md" } } });
    const info = JSON.parse((infoRes?.result as { content: Array<{ text: string }> }).content[0].text) as {
      authors: string[];
      backlinks: string[];
    };
    expect(info.authors).toEqual([UNCLAIMED_AUTHOR]);
    expect(info.backlinks).toEqual(["技术笔记/FPGA.md"]);

    const unclaimedRes = await handleAiMcpRequest(ctx, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_unclaimed_notes", arguments: {} } });
    const unclaimed = JSON.parse((unclaimedRes?.result as { content: Array<{ text: string }> }).content[0].text) as {
      total_unclaimed: number;
      notes: Array<{ path: string }>;
    };
    expect(unclaimed.total_unclaimed).toBe(1);
    expect(unclaimed.notes[0].path).toBe("技术笔记/DDR.md");

    // Write blocked when aiBridgeAllowWrite is false
    const deniedWrite = await handleAiMcpRequest(ctx, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "set_note_authors", arguments: { paths: ["技术笔记/DDR.md"], authors: ["冯骥川"] } }
    });
    expect((deniedWrite?.result as { isError?: boolean }).isError).toBe(true);
    expect(setAuthors).not.toHaveBeenCalled();

    // Private notes strictly blocked when aiBridgeAllowPrivateNotes is false
    const deniedPrivate = await handleAiMcpRequest(ctx, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "list_private_notes", arguments: {} }
    });
    expect((deniedPrivate?.result as { isError?: boolean }).isError).toBe(true);

    // Enable write and verify set_note_authors, read_note, and write_note succeed
    settings.aiBridgeAllowWrite = true;
    const allowedWrite = await handleAiMcpRequest(ctx, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "set_note_authors", arguments: { paths: ["技术笔记/DDR.md"], authors: ["fjc"] } }
    });
    expect((allowedWrite?.result as { isError?: boolean }).isError).toBeUndefined();
    expect(setAuthors).toHaveBeenCalledWith(["技术笔记/DDR.md"], ["fjc"]);

    const readPublic = await handleAiMcpRequest(ctx, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "read_note", arguments: { path: "技术笔记/FPGA.md" } }
    });
    const readPublicData = JSON.parse((readPublic?.result as { content: Array<{ text: string }> }).content[0].text) as { content: string };
    expect(readPublicData.content).toContain("# FPGA");

    const writePublic = await handleAiMcpRequest(ctx, {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "write_note", arguments: { path: "技术笔记/新笔记", content: "# 新笔记\n", mode: "create_only", authors: ["wangzhe"] } }
    });
    expect((writePublic?.result as { isError?: boolean }).isError).toBeUndefined();
    expect(setAuthors).toHaveBeenCalledWith(["技术笔记/新笔记.md"], ["wangzhe"]);
  });

  it("supports private note listing, reading, writing, and publishing when explicitly authorized", async () => {
    const { ctx, files, setAuthors } = createMockAiContext({
      aiBridgeAllowWrite: true,
      aiBridgeAllowPrivateNotes: true
    });

    const listRes = await handleAiMcpRequest(ctx, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_private_notes", arguments: {} }
    });
    const listData = JSON.parse((listRes?.result as { content: Array<{ text: string }> }).content[0].text) as {
      total_private_notes: number;
    };
    expect(listData.total_private_notes).toBe(1);

    const writeRes = await handleAiMcpRequest(ctx, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "write_private_note", arguments: { path: "周报/2026-W49", content: "# 周报\n完成联调\n", mode: "create_only" } }
    });
    expect((writeRes?.result as { isError?: boolean }).isError).toBeUndefined();
    expect(files.has(`${PRIVATE_FOLDER}/周报/2026-W49.md`)).toBe(true);

    await handleAiMcpRequest(ctx, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "write_private_note", arguments: { path: "周报/2026-W49.md", content: "- 补充测试\n", mode: "append" } }
    });
    const readRes = await handleAiMcpRequest(ctx, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "read_private_note", arguments: { path: "周报/2026-W49.md" } }
    });
    const readData = JSON.parse((readRes?.result as { content: Array<{ text: string }> }).content[0].text) as { content: string };
    expect(readData.content).toContain("补充测试");

    const publishRes = await handleAiMcpRequest(ctx, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "publish_private_note",
        arguments: { source_path: "周报/2026-W49.md", target_path: "团队周报/2026-W49.md", authors: ["wangzhe"] }
      }
    });
    expect((publishRes?.result as { isError?: boolean }).isError).toBeUndefined();
    expect(files.has(`${PRIVATE_FOLDER}/周报/2026-W49.md`)).toBe(false);
    expect(files.has("团队周报/2026-W49.md")).toBe(true);
    expect(setAuthors).toHaveBeenCalledWith(["团队周报/2026-W49.md"], ["wangzhe"]);
  });

  it("supports full-text content_query, list_folders, move_note, and trash_note", async () => {
    const { ctx, files } = createMockAiContext({ aiBridgeAllowWrite: true, aiBridgeAllowPrivateNotes: false });

    const searchRes = await handleAiMcpRequest(ctx, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "search_notes", arguments: { content_query: "DDR" } }
    });
    const searchData = JSON.parse((searchRes?.result as { content: Array<{ text: string }> }).content[0].text) as {
      notes: Array<{ path: string; matches?: Array<{ line: number; snippet: string }> }>;
    };
    expect(searchData.notes.map((n) => n.path)).toContain("技术笔记/FPGA.md");
    expect(searchData.notes[0].matches?.[0].snippet).toContain("DDR");

    const foldersRes = await handleAiMcpRequest(ctx, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "list_folders", arguments: {} }
    });
    const foldersData = JSON.parse((foldersRes?.result as { content: Array<{ text: string }> }).content[0].text) as {
      folders: Array<{ path: string; direct_notes: number }>;
    };
    expect(foldersData.folders).toEqual([{ path: "技术笔记", direct_notes: 2 }]);

    const moveRes = await handleAiMcpRequest(ctx, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "move_note", arguments: { source_path: "技术笔记/DDR.md", target_path: "硬件/DDR4.md" } }
    });
    expect((moveRes?.result as { isError?: boolean }).isError).toBeUndefined();
    expect(files.has("技术笔记/DDR.md")).toBe(false);
    expect(files.has("硬件/DDR4.md")).toBe(true);

    const trashRes = await handleAiMcpRequest(ctx, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "trash_note", arguments: { path: "硬件/DDR4.md" } }
    });
    expect((trashRes?.result as { isError?: boolean }).isError).toBeUndefined();
    expect(files.has("硬件/DDR4.md")).toBe(false);
  });

  it("blocks unintended large truncation unless allow_large_shrink is explicitly set and trips burst breaker", async () => {
    const { ctx, files } = createMockAiContext({ aiBridgeAllowWrite: true, aiBridgeAllowPrivateNotes: false });
    const longBody = `# 长文档\n${"这是一个包含大量技术细节的段落。".repeat(45)}\n`;
    await handleAiMcpRequest(ctx, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "write_note", arguments: { path: "技术笔记/长文.md", content: longBody, mode: "create_only" } }
    });

    const truncatedRes = await handleAiMcpRequest(ctx, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "write_note", arguments: { path: "技术笔记/长文.md", content: "# 长文档\n// 其余省略\n", mode: "overwrite" } }
    });
    expect((truncatedRes?.result as { isError?: boolean }).isError).toBe(true);
    expect((truncatedRes?.result as { content: Array<{ text: string }> }).content[0].text).toContain("防截断护栏");
    expect(files.get("技术笔记/长文.md")?.content).toBe(longBody);

    const allowedShrink = await handleAiMcpRequest(ctx, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "write_note",
        arguments: { path: "技术笔记/长文.md", content: "# 精简版\n", mode: "overwrite", allow_large_shrink: true }
      }
    });
    expect((allowedShrink?.result as { isError?: boolean }).isError).toBeUndefined();

    // Already performed 3 mutations on this context; 12 more reach the 15-call 60s limit, 16th trips breaker
    for (let i = 0; i < 12; i++) {
      const res = await handleAiMcpRequest(ctx, {
        jsonrpc: "2.0",
        id: 10 + i,
        method: "tools/call",
        params: { name: "write_note", arguments: { path: `技术笔记/batch-${i}.md`, content: `# ${i}\n` } }
      });
      expect((res?.result as { isError?: boolean }).isError).toBeUndefined();
    }
    const tripped = await handleAiMcpRequest(ctx, {
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: { name: "write_note", arguments: { path: "技术笔记/batch-overflow.md", content: "# overflow\n" } }
    });
    expect((tripped?.result as { isError?: boolean }).isError).toBe(true);
    expect((tripped?.result as { content: Array<{ text: string }> }).content[0].text).toContain("防暴走熔断");
  });

  it("imports attachments into content-addressed assets/ and blocks non-canonical image links in write_note", async () => {
    const { ctx } = createMockAiContext({ aiBridgeAllowWrite: true, aiBridgeAllowPrivateNotes: false });

    // 1. Absolute local path image -> BLOCKED
    const absBlocked = await handleAiMcpRequest(ctx, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "write_note", arguments: { path: "技术笔记/带图.md", content: "# 图\n![](C:/tmp/a.png)\n" } }
    });
    expect((absBlocked?.result as { isError?: boolean }).isError).toBe(true);
    expect((absBlocked?.result as { content: Array<{ text: string }> }).content[0].text).toContain("import_attachment");

    // 2. Plain local image not in assets/tc-sha256-* -> BLOCKED
    const rawBlocked = await handleAiMcpRequest(ctx, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "write_note", arguments: { path: "技术笔记/带图.md", content: "# 图\n![[diagram.png]]\n" } }
    });
    expect((rawBlocked?.result as { isError?: boolean }).isError).toBe(true);
    expect((rawBlocked?.result as { content: Array<{ text: string }> }).content[0].text).toContain("import_attachment");

    // 3. Import image via import_attachment -> returns canonical ![[assets/tc-sha256-...]]
    const pngBase64 = Buffer.from("fake-png-bytes-for-test").toString("base64");
    const importRes = await handleAiMcpRequest(ctx, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "import_attachment", arguments: { base64_data: pngBase64, filename: "diagram.png" } }
    });
    expect((importRes?.result as { isError?: boolean }).isError).toBeUndefined();
    const imported = JSON.parse((importRes?.result as { content: Array<{ text: string }> }).content[0].text) as {
      path: string;
      wikilink: string;
    };
    expect(imported.path).toMatch(/^assets\/tc-sha256-[0-9a-f]{64}\.png$/);

    // 4. Writing with the canonical imported link + https image + fenced code example -> ALLOWED
    const okWrite = await handleAiMcpRequest(ctx, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "write_note",
        arguments: {
          path: "技术笔记/带图.md",
          content: `# 图\n${imported.wikilink}\n![](https://example.com/ok.png)\n\`\`\`md\n![[example-in-code.png]]\n\`\`\`\n`
        }
      }
    });
    expect((okWrite?.result as { isError?: boolean }).isError).toBeUndefined();
  });

  it("exempts private note drafts and publish_private_note from public burst and shrink guards", async () => {
    const { ctx } = createMockAiContext({ aiBridgeAllowWrite: true, aiBridgeAllowPrivateNotes: true });

    // 1. Overwrite a long private note with a short version -> allowed without allow_large_shrink
    const longDraft = `# 长草稿\n\n${"这是一段私人草稿内容。".repeat(80)}\n`;
    await handleAiMcpRequest(ctx, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "write_private_note", arguments: { path: "私人笔记/长草稿.md", content: longDraft } }
    });
    const shrinkRes = await handleAiMcpRequest(ctx, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "write_private_note", arguments: { path: "私人笔记/长草稿.md", content: "# 精简草稿\n" } }
    });
    expect((shrinkRes?.result as { isError?: boolean }).isError).toBeUndefined();

    // 2. Performing 20 private writes + publish_private_note never trips the 15-call public burst breaker
    for (let i = 0; i < 20; i++) {
      const res = await handleAiMcpRequest(ctx, {
        jsonrpc: "2.0",
        id: 10 + i,
        method: "tools/call",
        params: { name: "write_private_note", arguments: { path: `私人笔记/draft-${i}.md`, content: `# Draft ${i}\n` } }
      });
      expect((res?.result as { isError?: boolean }).isError).toBeUndefined();
    }

    const publishRes = await handleAiMcpRequest(ctx, {
      jsonrpc: "2.0",
      id: 100,
      method: "tools/call",
      params: {
        name: "publish_private_note",
        arguments: { source_path: "私人笔记/draft-0.md", target_path: "技术笔记/已发布文章.md" }
      }
    });
    expect((publishRes?.result as { isError?: boolean }).isError).toBeUndefined();
  });
});
