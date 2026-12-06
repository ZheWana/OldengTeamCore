import { describe, expect, it, vi } from "vitest";
import type { App, RequestUrlParam, RequestUrlResponse, TFile } from "obsidian";
import {
  DEFAULT_INBOX_NOTE_PATH,
  deriveInboxApiBaseUrl,
  formatInboxItemsMarkdown,
  pullRemoteInboxToPrivateNote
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

    expect(res).toEqual({ pulled: 2, notePath: DEFAULT_INBOX_NOTE_PATH });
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
});
