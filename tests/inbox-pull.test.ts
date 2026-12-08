import { describe, expect, it, vi } from "vitest";
import type { App, RequestUrlParam, RequestUrlResponse, TFile } from "obsidian";
import {
  assertRemoteAdminPermission,
  DEFAULT_INBOX_NOTE_PATH,
  deriveInboxApiBaseUrl,
  extractNoteSections,
  formatInboxItemsMarkdown,
  formatKanbanItemsMarkdown,
  insertInboxItemsIntoMarkdown,
  isKanbanMarkdown,
  pullRemoteInboxToPrivateNote,
  resolveInboxTargetPath
} from "../src/inbox-pull";

function createMockApp() {
  const files = new Map<string, string>();
  const makeFile = (p: string): TFile => ({
    path: p,
    basename: p.split("/").pop()?.replace(/\.md$/, "") ?? p,
    stat: { ctime: 0, mtime: 0, size: files.get(p)?.length ?? 0 }
  } as unknown as TFile);

  const app = {
    vault: {
      adapter: {
        exists: async (p: string) => files.has(p),
        mkdir: async () => {}
      },
      createFolder: async () => {},
      getAbstractFileByPath: (p: string) => (files.has(p) ? makeFile(p) : null),
      read: async (f: TFile) => files.get(f.path) ?? "",
      create: async (p: string, content: string) => {
        files.set(p, content);
        return makeFile(p);
      },
      append: async (f: TFile, content: string) => {
        files.set(f.path, `${files.get(f.path) ?? ""}${content}`);
      },
      modify: async (f: TFile, content: string) => {
        files.set(f.path, content);
      }
    }
  } as unknown as App;

  return { app, files };
}

describe("Minimal QQ inbox pull (no Kanban UI)", () => {
  it("derives inbox API URL from gitUrl", () => {
    expect(deriveInboxApiBaseUrl("https://zhewana.cn/git/knowledge.git")).toBe("https://zhewana.cn/team-core-inbox/api");
    expect(deriveInboxApiBaseUrl("not-a-url")).toBeUndefined();
    expect(deriveInboxApiBaseUrl("")).toBeUndefined();
  });

  it("formats inbox items as clean Obsidian callouts with zero HTML comments", () => {
    const md = formatInboxItemsMarkdown([
      { id: "1", text: "第一行\n第二行", tags: ["FPGA", "#高速"], source: "qq", createdAt: "2026-12-06T12:30:00Z" }
    ]);
    expect(md).toContain("> [!note]");
    expect(md).toContain("· qq");
    expect(md).toContain("> 第一行\n> 第二行");
    expect(md).toContain("> #FPGA #高速");
    expect(md).not.toContain("<!--");
  });

  it("pulls remote items into 私人笔记/灵感收件箱.md and acknowledges IDs", async () => {
    const { app, files } = createMockApp();
    const calls: RequestUrlParam[] = [];
    const requestImpl = vi.fn(async (param: RequestUrlParam): Promise<RequestUrlResponse> => {
      calls.push(param);
      if (param.method === "GET") {
        return {
          status: 200,
          headers: {},
          arrayBuffer: new ArrayBuffer(0),
          json: {},
          text: JSON.stringify({
            username: "wangzhe",
            items: [
              { id: "id-1", text: "记录一个时序想法", tags: ["FPGA"], source: "qq", createdAt: "2026-12-06T12:00:00Z" },
              { id: "id-2", text: "补写单元测试", source: "qq", createdAt: "2026-12-06T12:05:00Z" }
            ]
          })
        };
      }
      return { status: 200, headers: {}, arrayBuffer: new ArrayBuffer(0), json: {}, text: "{\"ok\":true}" };
    });

    const res = await pullRemoteInboxToPrivateNote(
      app,
      { gitUrl: "https://zhewana.cn/git/knowledge.git", gitUsername: "wangzhe", gitPassword: "pw" },
      { requestImpl: requestImpl as unknown as typeof import("obsidian").requestUrl }
    );

    expect(res).toEqual({ pulled: 2, feedbackPulled: 0, notePath: DEFAULT_INBOX_NOTE_PATH });
    const content = files.get(DEFAULT_INBOX_NOTE_PATH) ?? "";
    expect(content).toContain("# 灵感收件箱");
    expect(content).toContain("记录一个时序想法");
    expect(content).toContain("#FPGA");
    expect(content).toContain("补写单元测试");

    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe("https://zhewana.cn/team-core-inbox/api/inbox");
    expect(calls[1].url).toBe("https://zhewana.cn/team-core-inbox/api/inbox/ack");
    expect(JSON.parse(String(calls[1].body))).toEqual({ ids: ["id-1", "id-2"] });
  });

  it("does not write or ack when remote inbox is empty", async () => {
    const { app, files } = createMockApp();
    const requestImpl = vi.fn(async (): Promise<RequestUrlResponse> => ({
      status: 200,
      headers: {},
      arrayBuffer: new ArrayBuffer(0),
      json: {},
      text: JSON.stringify({ username: "wangzhe", items: [] })
    }));

    const res = await pullRemoteInboxToPrivateNote(
      app,
      { gitUrl: "https://zhewana.cn/git/knowledge.git", gitUsername: "wangzhe", gitPassword: "pw" },
      { requestImpl: requestImpl as unknown as typeof import("obsidian").requestUrl }
    );
    expect(res.pulled).toBe(0);
    expect(files.size).toBe(0);
    expect(requestImpl).toHaveBeenCalledTimes(1);
  });

  it("detects Kanban boards vs normal notes and scans columns or headings", () => {
    const kanban = [
      "---",
      "",
      "kanban-plugin: board",
      "",
      "---",
      "",
      "## 灵感",
      "",
      "- [ ] 已有卡片",
      "",
      "## 在做",
      "",
      "## 放弃",
      "",
      "%% kanban:settings",
      "```",
      "{\"kanban-plugin\":\"board\"}",
      "```",
      "%%"
    ].join("\n");

    expect(isKanbanMarkdown(kanban)).toBe(true);
    expect(extractNoteSections(kanban)).toEqual({ isKanban: true, sections: ["灵感", "在做", "放弃"] });

    const normal = "# 灵感记录\n\n## 硬件想法\n\n内容\n\n### 子主题\n\n## 软件想法\n";
    expect(isKanbanMarkdown(normal)).toBe(false);
    expect(extractNoteSections(normal)).toEqual({ isKanban: false, sections: ["灵感记录", "硬件想法", "子主题", "软件想法"] });
  });

  it("inserts multi-line inbox items as clean Kanban cards under the chosen column while preserving kanban settings", () => {
    const kanban = [
      "---",
      "kanban-plugin: board",
      "---",
      "",
      "## 灵感",
      "",
      "- [ ] 已有卡片",
      "",
      "## 在做",
      "",
      "- [ ] 正在做",
      "",
      "%% kanban:settings",
      "```",
      "{\"kanban-plugin\":\"board\"}",
      "```",
      "%%"
    ].join("\n");

    const single = formatKanbanItemsMarkdown([
      { id: "1", text: "第一行想法\n第二行补充", tags: ["电影"], source: "qq-bot", createdAt: "2026-12-06T15:04:00Z" }
    ]);
    expect(single).toContain("- [ ] 第一行想法<br>第二行补充 #电影 · ");
    expect(single).toContain("qq-bot");

    const updated = insertInboxItemsIntoMarkdown(kanban, [
      { id: "1", text: "新灵感A", tags: ["硬件"], source: "qq-bot" },
      { id: "2", text: "新灵感B\n附注" }
    ], "灵感");

    expect(updated.indexOf("- [ ] 已有卡片")).toBeLessThan(updated.indexOf("- [ ] 新灵感A #硬件 · qq-bot"));
    expect(updated.indexOf("- [ ] 新灵感B<br>附注")).toBeLessThan(updated.indexOf("## 在做"));
    expect(updated).toContain("## 在做\n\n- [ ] 正在做");
    expect(updated.trimEnd().endsWith("%%")).toBe(true);
  });

  it("inserts callouts under a selected heading in normal notes and confines target path to 私人笔记/", () => {
    expect(resolveInboxTargetPath("公共笔记.md")).toBe(DEFAULT_INBOX_NOTE_PATH);
    expect(resolveInboxTargetPath("私人笔记/个人看板")).toBe("私人笔记/个人看板.md");

    const normal = "# 日记\n\n## 灵感\n\n已有内容\n\n## 待办\n\n- [ ] 买菜\n";
    const updated = insertInboxItemsIntoMarkdown(normal, [
      { id: "1", text: "测试标题插入", source: "qq" }
    ], "灵感");
    expect(updated.indexOf("已有内容")).toBeLessThan(updated.indexOf("测试标题插入"));
    expect(updated.indexOf("测试标题插入")).toBeLessThan(updated.indexOf("## 待办"));
  });

  it("formats feedback items distinctly and routes them to the configured feedback Kanban column", () => {
    const kanban = [
      "---",
      "kanban-plugin: board",
      "---",
      "",
      "## 灵感",
      "",
      "- [ ] 个人想法",
      "",
      "## AI可做",
      "",
      "- [ ] 已有任务",
      "",
      "%% kanban:settings",
      "```",
      "{\"kanban-plugin\":\"board\"}",
      "```",
      "%%"
    ].join("\n");

    const updated = insertInboxItemsIntoMarkdown(
      kanban,
      [
        { id: "1", text: "普通灵感", source: "qq-bot" },
        { id: "2", text: "大纲导图想支持导出 PNG", tags: ["导图"], source: "qq-feedback", kind: "feedback", sender: "alice" }
      ],
      "灵感",
      "AI可做"
    );

    expect(updated.indexOf("普通灵感")).toBeGreaterThan(updated.indexOf("## 灵感"));
    expect(updated.indexOf("普通灵感")).toBeLessThan(updated.indexOf("## AI可做"));
    expect(updated).toContain("- [ ] 【反馈 · alice】大纲导图想支持导出 PNG #导图 · qq-feedback");
    expect(updated.indexOf("【反馈 · alice】")).toBeGreaterThan(updated.indexOf("## AI可做"));
    expect(updated.indexOf("【反馈 · alice】")).toBeLessThan(updated.indexOf("%% kanban:settings"));

    const callout = formatInboxItemsMarkdown([
      { id: "2", text: "希望增加快捷反馈", source: "qq-feedback", kind: "feedback", sender: "bob", createdAt: "2026-12-08T00:10:00Z" }
    ]);
    expect(callout).toContain("> [!tip] 反馈 · bob");
    expect(callout).toContain("> 希望增加快捷反馈");
  });

  it("blocks destructive remote operations for non-admin accounts via /api/whoami while allowing admins and 404 fallthrough", async () => {
    const baseSettings = {
      gitUrl: "https://example.com/team-core-git/knowledge.git",
      gitUsername: "alice",
      gitPassword: "secret"
    };

    await expect(
      assertRemoteAdminPermission(baseSettings, "清空远端测试数据", async () => ({
        status: 200,
        text: JSON.stringify({ username: "alice", isAdmin: false })
      }) as never)
    ).rejects.toThrow("仅管理员可执行「清空远端测试数据」（当前账号：alice）");

    await expect(
      assertRemoteAdminPermission(baseSettings, "清空远端测试数据", async () => ({
        status: 403,
        text: "Forbidden"
      }) as never)
    ).rejects.toThrow("无权执行「清空远端测试数据」");

    await expect(
      assertRemoteAdminPermission({ ...baseSettings, gitUsername: "wangzhe" }, "清空远端测试数据", async () => ({
        status: 200,
        text: JSON.stringify({ username: "wangzhe", isAdmin: true })
      }) as never)
    ).resolves.toBeUndefined();

    await expect(
      assertRemoteAdminPermission(baseSettings, "清空远端测试数据", async () => ({
        status: 404,
        text: "Not Found"
      }) as never)
    ).resolves.toBeUndefined();
  });
});
