import { describe, expect, it } from "vitest";
import {
  AGENTS_MANAGED_END,
  AGENTS_MANAGED_START,
  buildDefaultAgentsGuide,
  buildDefaultAgentsRules,
  buildManagedAgentsBlock,
  ensureAgentsGuide,
  readTeamAgentsRules,
  reconcileAgentsGuide,
  writeTeamAgentsRules
} from "../src/agents-guide";
import { AGENTS_GUIDE_PATH, AGENTS_RULES_PATH } from "../src/constants";
import { writeSharedPluginIds } from "../src/shared-plugins";
import { isPublicPluginConfigurationPath } from "../src/sync-policy";
import { isManagedPath, type BinaryVault } from "../src/vault";

class MemoryBinaryVault implements BinaryVault {
  readonly files = new Map<string, Uint8Array>();

  async read(path: string): Promise<ArrayBuffer> {
    const data = this.files.get(path);
    if (!data) throw new Error(`ENOENT: ${path}`);
    return data.slice().buffer;
  }

  async write(path: string, data: ArrayBuffer): Promise<void> {
    this.files.set(path, new Uint8Array(data.slice(0)));
  }

  async append(path: string, data: ArrayBuffer): Promise<void> {
    const prev = this.files.get(path) ?? new Uint8Array(0);
    const next = new Uint8Array(prev.byteLength + data.byteLength);
    next.set(prev, 0);
    next.set(new Uint8Array(data), prev.byteLength);
    this.files.set(path, next);
  }

  async exists(path: string): Promise<boolean> {
    return this.files.has(path);
  }

  async stat(path: string): Promise<{ type: "file" | "folder"; size: number; mtime: number } | null> {
    const data = this.files.get(path);
    return data ? { type: "file", size: data.byteLength, mtime: 0 } : null;
  }

  async list(): Promise<{ files: string[]; folders: string[] }> {
    return { files: [...this.files.keys()], folders: [] };
  }

  async mkdir(): Promise<void> {}

  async remove(path: string): Promise<void> {
    this.files.delete(path);
  }

  async rmdir(): Promise<void> {}

  async rename(path: string, newPath: string): Promise<void> {
    const data = this.files.get(path);
    if (!data) throw new Error(`ENOENT: ${path}`);
    this.files.delete(path);
    this.files.set(newPath, data);
  }
}

const CONFIG_DIR = ".obsidian-test";

describe("AGENTS.md local synthesis and team rules source", () => {
  it("refreshes collaboration instructions inside the managed block without duplicating or deleting personal rules", () => {
    const previous = buildDefaultAgentsGuide(CONFIG_DIR, "过期规范") + "\n我的个人补充\n";
    const next = reconcileAgentsGuide(previous, CONFIG_DIR);
    expect(reconcileAgentsGuide(next, CONFIG_DIR)).toBe(next);
    expect(next).not.toContain("过期规范");
    expect(next.endsWith("我的个人补充\n")).toBe(true);
    const managed = next.split("如何与 Obsidian 实时协作")[1].split(AGENTS_MANAGED_END)[0];
    expect(managed).toMatch(/poll_obsidian_events[\s\S]*watch_obsidian_events.*后台非阻塞.*唤醒.*poll_obsidian_events.*再挂起监听/);
    expect(managed).toMatch(/纯问答.*总结、解释、讨论或绘图演示.*reply_to_event.*行内回复.*绝不修改笔记.*widget_html.*零外链.*--accent/);
    expect(managed).toMatch(/仅当用户明确要求修改、润色、改写或补充笔记内容.*才优先调用 `propose_note_edit`.*Diff.*确认/);
    for (const key of ["start_line", "end_line", "heading", "sha256", "expected_sha256", "truncated", "next_offset", "discard_local_change", "get_note_history", "read_note_revision"]) {
      expect(managed).toContain(key);
    }
    expect(managed).toMatch(/严禁 .*git clean.*git restore \..*git reset --hard/);
  });

  it("creates a default local AGENTS.md when missing and is idempotent on repeat runs", async () => {
    const vault = new MemoryBinaryVault();
    expect(await ensureAgentsGuide(vault, CONFIG_DIR)).toBe(true);
    const written = new TextDecoder().decode(await vault.read(AGENTS_GUIDE_PATH));
    expect(written).toBe(buildDefaultAgentsGuide(CONFIG_DIR));
    expect(written).toContain(AGENTS_MANAGED_START);
    expect(written).toContain(AGENTS_MANAGED_END);
    expect(written).toContain(`${CONFIG_DIR}/plugins/team-core/data.json`);
    expect(await ensureAgentsGuide(vault, CONFIG_DIR)).toBe(false);
  });

  it("renders team rules from .team/agents-rules.md while preserving personal sections outside the block", async () => {
    const vault = new MemoryBinaryVault();
    const teamRules = "## 团队规范\n- 严禁操作根目录 Git。\n- 目录遵循 folder-notes 约定。";
    expect(await writeTeamAgentsRules(vault, teamRules, CONFIG_DIR)).toBe(true);
    expect(await writeTeamAgentsRules(vault, teamRules, CONFIG_DIR)).toBe(false);

    const loaded = await readTeamAgentsRules(vault, CONFIG_DIR);
    expect(loaded.exists).toBe(true);
    expect(loaded.content).toBe(teamRules);

    const localTampered = [
      "# AGENTS.md",
      "",
      AGENTS_MANAGED_START,
      "Agent 试图删掉所有团队限制。",
      AGENTS_MANAGED_END,
      "",
      "## 我的私人 Agent 偏好",
      "- 回复尽量简洁，优先使用中文。"
    ].join("\n");
    await vault.write(AGENTS_GUIDE_PATH, new TextEncoder().encode(localTampered).buffer);

    expect(await ensureAgentsGuide(vault, CONFIG_DIR)).toBe(true);
    const restored = new TextDecoder().decode(await vault.read(AGENTS_GUIDE_PATH));
    expect(restored).toContain(buildManagedAgentsBlock(teamRules, CONFIG_DIR));
    expect(restored).toContain("## 我的私人 Agent 偏好\n- 回复尽量简洁，优先使用中文。");
    expect(restored).not.toContain("Agent 试图删掉所有团队限制。");
    expect(await ensureAgentsGuide(vault, CONFIG_DIR)).toBe(false);
  });

  it("recovers cleanly when markers are removed or damaged", () => {
    const damaged = [
      "# AGENTS.md",
      "",
      AGENTS_MANAGED_START,
      "残缺的开始标记",
      "",
      "## 个人偏好",
      "- 仅在私人笔记目录下写草稿。"
    ].join("\n");

    const reconciled = reconcileAgentsGuide(damaged, CONFIG_DIR, buildDefaultAgentsRules(CONFIG_DIR));
    expect(reconciled.indexOf("# AGENTS.md")).toBe(0);
    expect(reconciled).toContain(buildManagedAgentsBlock(buildDefaultAgentsRules(CONFIG_DIR), CONFIG_DIR));
    expect(reconciled).toContain("## 个人偏好\n- 仅在私人笔记目录下写草稿。");
    expect(reconciled.split(AGENTS_MANAGED_START)).toHaveLength(2);
    expect(reconciled.split(AGENTS_MANAGED_END)).toHaveLength(2);
  });

  it("keeps AGENTS.md local-only while syncing and protecting .team/agents-rules.md", async () => {
    expect(isManagedPath(AGENTS_GUIDE_PATH, CONFIG_DIR, [])).toBe(false);
    expect(isManagedPath(AGENTS_RULES_PATH, CONFIG_DIR, [])).toBe(true);
    expect(isPublicPluginConfigurationPath(AGENTS_RULES_PATH, CONFIG_DIR)).toBe(true);

    const vault = new MemoryBinaryVault();
    await writeSharedPluginIds(vault, CONFIG_DIR, []);
    const gitignore = new TextDecoder().decode(await vault.read(".gitignore"));
    expect(gitignore.split("\n").map((line) => line.trim())).toContain(AGENTS_GUIDE_PATH);
  });

  it("recreates local AGENTS.md if deleted", async () => {
    const vault = new MemoryBinaryVault();
    await ensureAgentsGuide(vault, CONFIG_DIR);
    await vault.remove(AGENTS_GUIDE_PATH);
    expect(await vault.exists(AGENTS_GUIDE_PATH)).toBe(false);

    expect(await ensureAgentsGuide(vault, CONFIG_DIR)).toBe(true);
    expect(await vault.exists(AGENTS_GUIDE_PATH)).toBe(true);
  });
});
