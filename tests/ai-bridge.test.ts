import { WIDGET_LIMIT, WIDGET_MAX_HEIGHT, WIDGET_SANDBOX, nextStage, parseReply, resizeHeight, widgetDocument } from "../src/ai-reply";
import { describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { PromptQueue, replaceSelection } from "../src/ai-events";
import { renderWatchEventsScript } from "../src/ai-workspace";
import { callAiBridgeTool } from "../src/ai-bridge";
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
  copyExternalAiPrompt,
  externalAiPrompt,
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

  const triggerSync = vi.fn<AiBridgeContext["triggerSync"]>(async () => ctx.getSnapshot());
  const refreshAuthorDisplays = vi.fn();

  const app = {
    vault: {
      configDir: ".obsidian-custom",
      getConfig: () => "none",
      getMarkdownFiles: () => [...files.values()].map((entry) => entry.file),
      getAbstractFileByPath: (p: string) => files.get(p)?.file ?? null,
      read: async (file: TFile) => files.get(file.path)?.content ?? "",
      process: async (file: TFile, update: (body: string) => string) => {
        const entry = files.get(file.path)!;
        return entry.content = update(entry.content);
      },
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
    triggerSync,
    refreshAuthorDisplays
  };

  return { ctx, settings, files, setAuthors, clearAuthors, triggerSync, refreshAuthorDisplays };
}

describe("MCP 2.0", () => {
  const path = "技术笔记/DDR.md";
  const selection = { text: "DDR", fromLine: 1, toLine: 1, beforeContext: "# ", afterContext: "\n" };

  it("keeps private book excerpts and clip paths behind the book card permission, including replay", async () => {
    const { ctx, settings } = createMockAiContext();
    const queue = ctx.events = new PromptQueue(() => settings.aiBridgeAllowPrivateNotes);
    const book = { title: "摘录", bookPath: "私人笔记/书库/摘录.md", quote: "图表", page: 4, imagePath: "C:/fixture/ai-clips/crop.png" };
    const wake = vi.fn();
    queue.watch(wake);
    expect(() => queue.push(path, "讲解", null, book)).toThrow(/不匹配/);
    expect(() => queue.push(book.bookPath, "讲解", null, book)).toThrow(/私人笔记/);
    expect(wake).not.toHaveBeenCalled();
    settings.aiBridgeAllowPrivateNotes = true;
    const { id } = queue.push(book.bookPath, "讲解", null, book);
    expect(wake).toHaveBeenCalledWith(expect.objectContaining({ type: "book_prompt", id, book, path: book.bookPath, selection: null }));
    expect(queue.poll()[0].book).toEqual(book);
    ctx.reply = vi.fn(async () => {});
    await expect(callAiBridgeTool(ctx, "propose_note_edit", { event_id: id, replacement: "改写书卡" })).rejects.toThrow(/reply_to_event/);
    await callAiBridgeTool(ctx, "reply_to_event", { event_id: id, message: "解释", visual_type: "none" });
    expect(ctx.reply).toHaveBeenCalledWith(queue.get(id), expect.objectContaining({ message: "解释" }));
    settings.aiBridgeAllowPrivateNotes = false;
    expect(queue.poll(false)).toEqual([]);
    await expect(callAiBridgeTool(ctx, "reply_to_event", { event_id: id, message: "迟到", visual_type: "none" })).rejects.toMatchObject({ code: "not_found" });
    expect(ctx.reply).toHaveBeenCalledOnce();
  });

  it("routes a read-only answer with a fenced drawing and cancels late replies", async () => {
    const { ctx, files } = createMockAiContext({ aiBridgeAllowWrite: false });
    ctx.events = new PromptQueue(() => false);
    const { id } = ctx.events.push(path, "画函数", selection);
    const original = files.get(path)!.content;
    const reply = ctx.reply = vi.fn(async () => {});
    const args = { event_id: id, visual_type: "diagram", message: "说明\n```interactive-html\n<svg/>\n```" };
    expect(await callAiBridgeTool(ctx, "reply_to_event", args)).toEqual({ event_id: id, displayed: true });
    expect(reply).toHaveBeenCalledWith(ctx.events.get(id), expect.objectContaining({ message: "说明", html: "<svg/>\n" }));
    expect(files.get(path)!.content).toBe(original);
    ctx.events.cancel(id);
    await expect(callAiBridgeTool(ctx, "reply_to_event", args)).rejects.toMatchObject({ code: "not_found" });
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it("limits UTF-8 bytes and validates reply fields before rendering", async () => {
    const { ctx } = createMockAiContext();
    ctx.events = new PromptQueue(() => false);
    const { id } = ctx.events.push(path, "说明", selection);
    const reply = ctx.reply = vi.fn(async () => {});
    const send = (args: Record<string, unknown>) => callAiBridgeTool(ctx, "reply_to_event", { event_id: id, message: "说明", visual_type: "none", ...args });
    for (const bad of [{ event_id: 0 }, { event_id: 1.2 }, { message: " " }, { widget_title: 1 }, { widget_html: false }, { widget_html: "中".repeat(70000) }, { message: "```interactive-html\n" + "x".repeat(WIDGET_LIMIT) + "\n```" }]) {
      await expect(send(bad)).rejects.toMatchObject({ code: "invalid_arguments" });
    }
    await send({ widget_html: "x".repeat(WIDGET_LIMIT) });
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it("requires an explicit visual decision and a widget for every visual answer before display", async () => {
    const { ctx } = createMockAiContext();
    ctx.events = new PromptQueue(() => false);
    const { id } = ctx.events.push(path, "画出流程", selection);
    const reply = ctx.reply = vi.fn(async () => {});
    const send = (args: Record<string, unknown>) => callAiBridgeTool(ctx, "reply_to_event", { event_id: id, message: "说明", ...args });
    for (const args of [{}, { visual_type: "chart" }, { visual_type: ["diagram"] }, { visual_type: null }]) {
      await expect(send(args)).rejects.toMatchObject({ code: "invalid_arguments", message: expect.stringContaining("visual_type") });
    }
    for (const visual_type of ["diagram", "interactive_chart", "comparison"]) {
      for (const args of [{}, { widget_html: "  " }, { message: "```interactive-html\n<svg>" }, { message: "```interactive-html\n  \n```" }]) {
        await expect(send({ visual_type, ...args })).rejects.toMatchObject({
          code: "invalid_arguments", message: "visual_type 不为 none 时必须提供自包含的 widget_html"
        });
      }
    }
    expect(reply).not.toHaveBeenCalled();
    await send({ visual_type: "comparison", widget_html: "<table><tr><td>A</td><td>B</td></tr></table>" });
    expect(reply).toHaveBeenCalledOnce();
  });

  it.each([
    '<script defer src="https://cdn.example/chart.js"></script>',
    "<SCRIPT title='a > b'\nSRC = '//cdn.example/chart.js'></SCRIPT>",
    '<link href="//cdn.example/style.css" rel="stylesheet">',
    '<link rel="stylesheet" href="https://example.com/style.css">',
    '<img src=http://example.com/demo.png>',
    '<img srcset="data:image/png;base64,AA== 1x, https://example.com/large.png 2x">',
    '<svg><image xlink:href="https&#58;//example.com/photo.jpg"/></svg>',
    '<style>@import "https://example.com/font.css";</style>',
    "<style>@import url( '//cdn.example/style.css' );</style>",
    '<div style="background:url(https://example.com/demo.png)"></div>'
  ])("rejects external widget resources in attributes or fenced Markdown: %s", widget_html => {
    const base = { event_id: 1, message: "说明", visual_type: "none" };
    const block = "```interactive-html\n" + widget_html + "\n```";
    const error = expect.objectContaining({
      code: "invalid_arguments", message: "widget_html 禁止加载外部脚本/样式/图片（沙箱会拦截导致白板），请改用纯内联 HTML/SVG/Canvas 或 data: 图片"
    });
    expect(() => parseReply({ ...base, widget_html })).toThrow(error);
    expect(() => parseReply({ ...base, message: block, visual_type: "diagram" })).toThrow(error);
    expect(() => parseReply({ ...base, message: block, widget_html: "<svg/>" })).toThrow(error);
    expect(() => parseReply({ ...base, message: "```interactive-html\n<svg/>\n```\n\n" + block })).toThrow(error);
  });

  it("allows links, literal URLs, data images and inline SVG/Canvas even with none", () => {
    const widget_html = `<a href="https://example.com">https://example.com</a>
      <p>示例 @import "https://example.com/x.css"</p><!-- <script src="//cdn.example/x.js"></script> -->
      <svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(#grid)"/></svg>
      <img src="data:image/png;base64,AA=="><canvas></canvas>
      <script>const label = "https://example.com"; document.querySelector('canvas').getContext('2d').fillRect(0,0,4,4)</script>`;
    for (const visual_type of ["none", "interactive_chart"]) {
      expect(parseReply({ event_id: 1, message: "说明", visual_type, widget_html })).toMatchObject({ message: "说明", html: widget_html });
    }
  });

  it("bounds sandbox resizing, denies external resources and permits scripts without same origin", () => {
    expect(WIDGET_SANDBOX).toBe("allow-scripts");
    const doc = widgetDocument("<svg/>", "--accent:blue");
    expect(doc).toContain("default-src 'none'");
    expect(doc).toContain("display:flow-root");
    expect(doc).toContain("scrollHeight");
    expect(doc).not.toContain("allow-same-origin");
    const resize = (height: number) => resizeHeight({ type: "tc-widget-resize", height });
    expect([resize(-10), resize(301.1), resize(1180), resize(100000), resize(NaN)]).toEqual([120, 302, 1180, WIDGET_MAX_HEIGHT, undefined]);
    expect(resizeHeight({ type: "other", height: 400 })).toBeUndefined();
  });

  it("allows follow-up and proposals without replacing a pending user decision", () => {
    const waiting = nextStage("composing", "send");
    const reply = nextStage(waiting, "reply");
    expect(nextStage(reply, "follow")).toBe("composing");
    expect(nextStage(waiting, "propose")).toBe("diff");
    expect(nextStage(reply, "propose")).toBe("diff");
    expect(() => nextStage("diff", "reply")).toThrow();
  });

  it("bounds replay, soft consumes, preserves sequence on clear and purges revoked private prompts", () => {
    let allowed = true;
    const q = new PromptQueue(() => allowed);
    for (let i = 0; i < 51; i++) q.push(path, String(i), null);
    expect(q.get(1)).toBeUndefined();
    expect(q.poll(true, false)).toHaveLength(50);
    const consumed = q.poll();
    expect(consumed).toHaveLength(50);
    expect(consumed[49]).toMatchObject({ id: 51, consumedAt: expect.any(Number) });
    expect(q.poll()).toEqual([]);
    expect(q.poll(false)).toHaveLength(50);
    q.clear();
    const receive = vi.fn();
    q.watch(receive);
    expect(q.push(path, "one", selection)).toEqual({ id: 52, delivered: true });
    expect(q.push(`${PRIVATE_FOLDER}/a.md`, "two", null).delivered).toBe(false);
    expect(receive).toHaveBeenCalledTimes(1);
    allowed = false;
    expect(q.poll()).toMatchObject([{ id: 52 }]);
    expect(() => q.push(`${PRIVATE_FOLDER}/a.md`, "three", null)).toThrow();
    allowed = true;
    expect(q.get(53)).toBeUndefined();
  });

  it("wakes the generated CLI on an authenticated SSE frame across processes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bridge-test-"));
    let sent = 0;
    const server = createServer((req, res) => {
      if (req.url !== "/events/stream" || req.headers.authorization !== "Bearer fixture") { res.writeHead(401).end(); return; }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": heartbeat\n\n");
      sent = performance.now();
      res.write('data: {"id":8,"prompt":"修改"}\n\n');
    });
    try {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as { port: number };
      await writeFile(join(dir, "ai-bridge.json"), JSON.stringify({ port, token: "fixture" }));
      await writeFile(join(dir, "watch-events.mjs"), renderWatchEventsScript());
      const { stdout } = await promisify(execFile)(process.execPath, [join(dir, "watch-events.mjs"), "--timeout", "0"], { timeout: 4000 });
      expect(JSON.parse(stdout)).toEqual({ id: 8, prompt: "修改" });
      expect(performance.now() - sent).toBeLessThan(1000);
    } finally {
      server.closeAllConnections();
      server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("auto-reconnects watch-events across a brief bridge reload and emits disconnect guidance when grace expires", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bridge-reload-"));
    let firstRes: import("node:http").ServerResponse | undefined;
    const server1 = createServer((req, res) => {
      if (req.url !== "/events/stream" || req.headers.authorization !== "Bearer t1") { res.writeHead(401).end(); return; }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": ready\n\n");
      firstRes = res;
    });
    const server2 = createServer((req, res) => {
      if (req.url !== "/events/stream" || req.headers.authorization !== "Bearer t2") { res.writeHead(401).end(); return; }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"id":8,"prompt":"重载后消息"}\n\n');
    });
    try {
      await new Promise<void>(resolve => server1.listen(0, "127.0.0.1", resolve));
      await new Promise<void>(resolve => server2.listen(0, "127.0.0.1", resolve));
      const { port: port1 } = server1.address() as { port: number };
      const { port: port2 } = server2.address() as { port: number };
      await writeFile(join(dir, "watch-events.mjs"), renderWatchEventsScript());
      await writeFile(join(dir, "ai-bridge.json"), JSON.stringify({ port: port1, token: "t1", epoch: "e1" }));

      const watchReload = promisify(execFile)(process.execPath, [join(dir, "watch-events.mjs"), "--timeout", "0", "--reconnect-grace", "5000"], { timeout: 6000 });
      while (!firstRes) await new Promise(r => setTimeout(r, 20));
      firstRes.write('event: bridge_stopped\ndata: {"type":"bridge_stopped","epoch":"e1","message":"Obsidian 插件正在重载"}\n\n');
      firstRes.end();
      await rm(join(dir, "ai-bridge.json"));
      await new Promise(r => setTimeout(r, 120));
      await writeFile(join(dir, "ai-bridge.json"), JSON.stringify({ port: port2, token: "t2", epoch: "e2" }));

      const { stdout } = await watchReload;
      expect(JSON.parse(stdout)).toEqual({ id: 8, prompt: "重载后消息" });

      await rm(join(dir, "ai-bridge.json"));
      const { stdout: stoppedOut } = await promisify(execFile)(process.execPath, [join(dir, "watch-events.mjs"), "--timeout", "0", "--reconnect-grace", "300"], { timeout: 4000 });
      const notice = JSON.parse(stoppedOut) as { type: string; status: string; guidance: string };
      expect(notice.type).toBe("bridge_stopped");
      expect(notice.status).toBe("disconnected");
      expect(notice.guidance).toContain("无需更换频道");
      expect(notice.guidance).toContain("poll_obsidian_events()");
    } finally {
      server1.closeAllConnections();
      server1.close();
      server2.closeAllConnections();
      server2.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("preserves monotonic event IDs across seeded queues", () => {
    let persisted = 0;
    const q1 = new PromptQueue(() => true, seq => { persisted = seq; });
    expect(q1.push(path, "一", null).id).toBe(1);
    expect(q1.push(path, "二", null).id).toBe(2);
    expect(persisted).toBe(2);

    const q2 = new PromptQueue(() => true);
    q2.seedSequence(persisted);
    expect(q2.push(path, "三", null).id).toBe(3);
  });

  it("reanchors across line drift, rejects ambiguity and preserves changes made during preview", async () => {
    const { ctx, files } = createMockAiContext();
    ctx.events = new PromptQueue(() => false);
    const { id } = ctx.events.push(path, "fix", selection);
    const entry = files.get(path)!;
    entry.content = "DDR\r\n# DDR\r\n";
    expect(() => replaceSelection(entry.content.repeat(2), selection, "X")).toThrow(/不唯一/);
    const propose = () => callAiBridgeTool(ctx, "propose_note_edit", { event_id: id, replacement: "RAM" });
    ctx.preview = async () => false;
    expect(await propose()).toMatchObject({ accepted: false });
    expect(entry.content).toBe("DDR\r\n# DDR\r\n");
    ctx.preview = async () => { entry.content += "new"; return true; };
    await expect(propose()).rejects.toMatchObject({ code: "conflict" });
    expect(entry.content).toContain("new");
    ctx.preview = async () => true;
    expect(await propose()).toMatchObject({ accepted: true, pending_sync: true });
    expect(entry.content).toBe("DDR\r\n# RAM\r\nnew");
  });

  it.each([path, `${PRIVATE_FOLDER}/草稿.md`])("hashes the entire note during partial reads and blocks stale appends for %s", async target => {
    const { ctx, files } = createMockAiContext({ aiBridgeAllowPrivateNotes: true });
    const entry = files.get(target)!;
    entry.content = "# a\n```\n# b\n```\n# b\nbody\n## child\n# c";
    const sha256 = createHash("sha256").update(entry.content).digest("hex");
    const suffix = target === path ? "note" : "private_note";
    expect(await callAiBridgeTool(ctx, "get_note_info", { path: target })).toMatchObject({ sha256 });
    expect(await callAiBridgeTool(ctx, `read_${suffix}`, { path: target, heading: "b" })).toMatchObject({ sha256, content: "# b\nbody\n## child" });
    expect(await callAiBridgeTool(ctx, `read_${suffix}`, { path: target, start_line: 5, end_line: 6 })).toMatchObject({ sha256, content: "# b\nbody" });
    const args = { path: target, mode: "append", content: "!", expected_sha256: sha256 };
    expect(await callAiBridgeTool(ctx, `write_${suffix}`, args)).toMatchObject({ pending_sync: true });
    const result = await handleAiMcpRequest(ctx, { jsonrpc: "2.0", id: 42, method: "tools/call", params: { name: `write_${suffix}`, arguments: args } });
    expect(result?.result).toMatchObject({ isError: true, structuredContent: { error_code: "conflict" } });
    expect(entry.content.endsWith("c!")).toBe(true);
  });

  it("returns stable pagination, full totals and explicit end cursors", async () => {
    const { ctx } = createMockAiContext({ aiBridgeAllowPrivateNotes: true });
    await callAiBridgeTool(ctx, "write_private_note", { path: "b", content: "x" });
    await callAiBridgeTool(ctx, "set_note_authors", { paths: ["技术笔记/FPGA.md"], authors: [UNCLAIMED_AUTHOR] });
    for (const tool of ["search_notes", "list_private_notes", "list_unclaimed_notes"]) {
      const first = await callAiBridgeTool(ctx, tool, { limit: 1 });
      const last = await callAiBridgeTool(ctx, tool, { limit: 1, offset: 1 });
      expect(first).toMatchObject({ total_matched: 2, truncated: true, next_offset: 1 });
      expect(last).toMatchObject({ total_matched: 2, truncated: false, next_offset: null });
      expect((first as { notes: unknown[] }).notes).not.toEqual((last as { notes: unknown[] }).notes);
    }
  });

  it("restricts history to public commits and passes only the exact pending note to discard", async () => {
    const { ctx } = createMockAiContext();
    const oid = "a".repeat(40);
    const log = vi.fn(async () => []);
    ctx.history = () => ({ log, readRevision: async () => "past" });
    await callAiBridgeTool(ctx, "get_note_history", { path, limit: 5 });
    expect(log).toHaveBeenCalledWith(path, 5);
    expect(await callAiBridgeTool(ctx, "read_note_revision", { path, oid })).toMatchObject({ content: "past" });
    await expect(callAiBridgeTool(ctx, "read_note_revision", { path: `${PRIVATE_FOLDER}/a.md`, oid })).rejects.toThrow();
    const item = { path, area: "public", category: "documents", status: "added" } as const;
    ctx.getLocalChangeSnapshot = async () => ({ publicChanges: [item], privateChanges: [], privateSyncEnabled: false });
    ctx.discard = vi.fn(async () => "removed");
    await expect(callAiBridgeTool(ctx, "discard_local_change", { path: "other.md" })).rejects.toThrow();
    await callAiBridgeTool(ctx, "discard_local_change", { path });
    expect(ctx.discard).toHaveBeenCalledExactlyOnceWith(item);
  });

  it("reports a fallback to local trash and refuses an unknown deletion policy", async () => {
    const { ctx, files } = createMockAiContext();
    Object.assign(ctx.app.vault, { getConfig: () => "unknown" });
    await expect(callAiBridgeTool(ctx, "trash_note", { path })).rejects.toMatchObject({ code: "unavailable" });
    expect(files.has(path)).toBe(true);
    Object.assign(ctx.app.vault, { getConfig: () => "system" });
    Object.assign(ctx.app.vault.adapter, { trashSystem: async () => false, trashLocal: async (target: string) => { files.delete(target); } });
    expect(await callAiBridgeTool(ctx, "trash_note", { path })).toMatchObject({ destination: ".trash", recoverable: true });
    expect(files.has(path)).toBe(false);
  });

  it("rechecks private permission after a user has reviewed the diff", async () => {
    const { ctx, settings, files } = createMockAiContext({ aiBridgeAllowPrivateNotes: true });
    const target = `${PRIVATE_FOLDER}/草稿.md`;
    const original = files.get(target)!.content;
    ctx.preview = async () => { settings.aiBridgeAllowPrivateNotes = false; return true; };
    await expect(callAiBridgeTool(ctx, "propose_note_edit", { path: target, replacement: "unexpected" })).rejects.toMatchObject({ code: "permission_denied" });
    expect(files.get(target)!.content).toBe(original);
  });

  it("checks only the requested area and keeps private failure details out of public-only sessions", async () => {
    const { ctx, settings, triggerSync } = createMockAiContext({ privateSyncEnabled: true });
    ctx.getSnapshot = () => ({ state: "offline", lastError: "secret.md", pendingFiles: [], localChangeAreas: ["private"],
      areas: { public: { state: "synced" }, private: { state: "offline", lastError: "secret.md" } } });
    expect(await callAiBridgeTool(ctx, "get_vault_overview")).toMatchObject({ sync_state: "synced", last_error: null, local_change_areas: [] });
    expect(await callAiBridgeTool(ctx, "trigger_sync")).toEqual({ synced: "public", state: "synced" });
    settings.aiBridgeAllowPrivateNotes = true;
    ctx.getSnapshot = () => ({ state: "conflict", pendingFiles: [], areas: { public: { state: "conflict" }, private: { state: "synced" } } });
    expect(await callAiBridgeTool(ctx, "trigger_sync", { target: "private" })).toEqual({ synced: "private", state: "synced" });
    await expect(callAiBridgeTool(ctx, "trigger_sync", { target: "invalid" })).rejects.toMatchObject({ code: "invalid_arguments" });
    expect(triggerSync.mock.calls).toEqual([["public"], ["private"]]);
  });

  it("marks all tools, requires explicit unpublish and returns confirmation or conflict without waiting", async () => {
    const { ctx } = createMockAiContext({ aiBridgeAllowPrivateNotes: true });
    for (const tool of AI_BRIDGE_TOOLS) expect(tool.annotations).toMatchObject({ readOnlyHint: expect.any(Boolean), destructiveHint: expect.any(Boolean), idempotentHint: expect.any(Boolean) });
    const move = { source_path: path, target_path: `${PRIVATE_FOLDER}/a.md` };
    await expect(callAiBridgeTool(ctx, "move_note", move)).rejects.toThrow(/allow_unpublish/);
    expect(await callAiBridgeTool(ctx, "move_note", { ...move, allow_unpublish: true })).toMatchObject({ affected_backlinks: 1 });
    ctx.triggerSync = async () => "confirmation_required";
    await expect(callAiBridgeTool(ctx, "trigger_sync")).rejects.toMatchObject({ code: "confirmation_required" });
    ctx.getSnapshot = () => ({ state: "conflict", pendingFiles: [] });
    await expect(callAiBridgeTool(ctx, "trigger_sync")).rejects.toMatchObject({ code: "conflict" });
  });
});

describe("AI workspace config & local MCP bridge", () => {
  it("copies a concise vault-specific handoff while keeping detailed rules in MCP instructions and tool descriptions", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    const notify = vi.fn();
    await copyExternalAiPrompt("协作库 A", { writeText }, notify);
    expect(writeText).toHaveBeenCalledTimes(1);
    const text = writeText.mock.calls[0][0];
    expect(text).toMatch(/oldeng-team-core.*协作库 A.*poll_obsidian_events.*watch_obsidian_events.*AGENTS\.md/);
    expect(text.length).toBeLessThan(150);
    expect(text).not.toMatch(/[\r\n]/);
    expect(externalAiPrompt("协作库 B")).not.toContain("协作库 A");
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("粘贴"));

    const { ctx } = createMockAiContext();
    const init = await handleAiMcpRequest(ctx, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const instructions = (init?.result as { instructions?: string })?.instructions ?? "";
    expect(instructions).toMatch(/主旨是什么.*reply_to_event.*行内回复.*绝不修改笔记.*widget_html.*仅当用户明确要求.*才优先调用 `propose_note_edit`/);
    expect(instructions).toMatch(/expected_sha256.*discard_local_change/);
    const replyTool = AI_BRIDGE_TOOLS.find(t => t.name === "reply_to_event");
    const editTool = AI_BRIDGE_TOOLS.find(t => t.name === "propose_note_edit");
    expect(replyTool?.description).toContain("--accent");
    expect(replyTool?.inputSchema).toMatchObject({
      required: ["event_id", "message", "visual_type"],
      properties: { visual_type: { type: "string", enum: ["none", "diagram", "interactive_chart", "comparison"] } }
    });
    expect(instructions).toMatch(/visual_type.*diagram.*interactive_chart.*comparison.*none.*widget_html/);
    expect(editTool?.description).toContain("expected_sha256");
  });

  it("reports a rejected clipboard write without a success notice", async () => {
    const notify = vi.fn();
    await copyExternalAiPrompt("测试", { writeText: async () => { throw new Error("denied"); } }, notify);
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("复制失败"));
  });

  it("renders AGENTS.md, CLAUDE.md, .mcp.json, and stdio shim without hardcoded configDir or secrets", () => {
    const agents = renderAgentsMarkdown({ authorDisplayMappings: { wangzhe: "王哲", fjc: "冯骥川" } }, ".custom-cfg");
    expect(agents).toContain("`wangzhe` | 王哲");
    expect(agents).toContain("`fjc` | 冯骥川");
    expect(agents).toContain(PRIVATE_FOLDER);
    expect(agents).toContain(".custom-cfg/plugins/team-core/mcp-stdio.mjs");
    expect(agents).toContain("如何与 Obsidian 实时协作");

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
    expect(files.get("技术笔记/长文.md")?.content).toBe('---\nauthors: ["王哲"]\n---\n'+longBody);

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

  it('attributes only new public MCP notes and preserves existing authors on overwrite and publication',async()=>{
    const {ctx,files}=createMockAiContext({aiBridgeAllowPrivateNotes:true});
    const call=async(name:string,args:Record<string,string>)=>{
      const res=await handleAiMcpRequest(ctx,{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}});
      expect(res?.result).toBeDefined();
      expect((res?.result as {isError?:boolean}).isError).toBeUndefined();
    };
    const old='---\nauthors: ["原作者"]\n---\n';
    await call('write_note',{path:'new.md',content:'body'});
    expect(files.get('new.md')?.content).toBe('---\nauthors: ["王哲"]\n---\nbody');
    await call('write_note',{path:'old.md',content:old+'body'});
    await call('write_note',{path:'old.md',content:'---\nauthors: ["别人"]\n---\nedit'});
    expect(files.get('old.md')?.content).toBe(old+'edit');
    for(const path of ['技术笔记/DDR.md','CLAUDE.md']){
      await call('write_note',{path,content:'edited'});
      expect(files.get(path)?.content).toBe('edited');
    }
    await call('write_private_note',{path:'私人笔记/old.md',content:old+'draft'});
    await call('publish_private_note',{source_path:'私人笔记/old.md',target_path:'public.md'});
    expect(files.get('public.md')?.content).toBe(old+'draft');
  });

  it("exempts private note drafts and publish_private_note from public burst and shrink guards", async () => {
    const { ctx, files } = createMockAiContext({ aiBridgeAllowWrite: true, aiBridgeAllowPrivateNotes: true });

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
    expect(files.get('技术笔记/已发布文章.md')?.content).toBe('---\nauthors: ["王哲"]\n---\n# Draft 0\n');
  });
});
