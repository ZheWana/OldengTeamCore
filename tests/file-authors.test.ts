import { describe, expect, it } from "vitest";
import { UNCLAIMED_AUTHOR } from "../src/constants";
import { FileAuthorService, writeFileAuthorRegistry } from "../src/file-authors";
import { GitRepository } from "../src/git";
import { PluginLogger } from "../src/logger";
import { DEFAULT_SETTINGS, type TeamCoreSettings } from "../src/types";
import type { BinaryVault } from "../src/vault";

class MemoryBinaryVault implements BinaryVault {
  readonly files = new Map<string, Uint8Array>();

  async exists(path: string): Promise<boolean> {
    if (!path || path === ".") return true;
    if (this.files.has(path)) return true;
    const prefix = `${path}/`;
    for (const key of this.files.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  async stat(path: string): Promise<{ type: "file" | "folder"; size: number; mtime: number } | null> {
    if (!path || path === ".") return { type: "folder", size: 0, mtime: Date.now() };
    const file = this.files.get(path);
    if (file) return { type: "file", size: file.byteLength, mtime: Date.now() };
    const prefix = `${path}/`;
    for (const key of this.files.keys()) {
      if (key.startsWith(prefix)) return { type: "folder", size: 0, mtime: Date.now() };
    }
    return null;
  }

  async list(path: string): Promise<{ files: string[]; folders: string[] }> {
    const prefix = path ? `${path}/` : "";
    const files = new Set<string>();
    const folders = new Set<string>();
    for (const key of this.files.keys()) {
      if (prefix && !key.startsWith(prefix)) continue;
      const rest = prefix ? key.slice(prefix.length) : key;
      const slash = rest.indexOf("/");
      if (slash < 0) files.add(prefix ? `${prefix}${rest}` : rest);
      else folders.add(prefix ? `${prefix}${rest.slice(0, slash)}` : rest.slice(0, slash));
    }
    return { files: [...files], folders: [...folders] };
  }

  async read(path: string): Promise<ArrayBuffer> {
    const data = this.files.get(path);
    if (!data) throw new Error(`ENOENT: ${path}`);
    return data.slice().buffer;
  }

  async write(path: string, data: ArrayBuffer): Promise<void> {
    this.files.set(path, new Uint8Array(data.slice(0)));
  }

  async mkdir(_path: string): Promise<void> {
    // No-op in flat memory vault.
  }

  async remove(path: string): Promise<void> {
    this.files.delete(path);
  }

  async rename(path: string, newPath: string): Promise<void> {
    const bytes = this.files.get(path);
    if (!bytes) throw new Error(`ENOENT: ${path}`);
    this.files.set(newPath, bytes);
    this.files.delete(path);
  }

  async rmdir(path: string, recursive: boolean): Promise<void> {
    if (!recursive) return;
    const prefix = `${path}/`;
    for (const key of [...this.files.keys()]) {
      if (key === path || key.startsWith(prefix)) this.files.delete(key);
    }
  }

  writeText(path: string, text: string): void {
    this.files.set(path, new TextEncoder().encode(text));
  }
}

function makeSettings(username: string): TeamCoreSettings {
  return {
    ...DEFAULT_SETTINGS,
    gitUrl: "https://example.com/team-core-git/knowledge.git",
    gitUsername: username,
    gitPassword: "secret"
  };
}

describe("FileAuthorService rename tracking", () => {
  it("preserves original authors and UNCLAIMED status across uncommitted and committed moves without attributing the mover", async () => {
    const vault = new MemoryBinaryVault();
    const logger = new PluginLogger();

    const initRepo = new GitRepository(vault, makeSettings("admin"), logger, ".obsidian");
    await initRepo.init();
    vault.writeText("旧目录/初始文章.md", "# 初始文章\n\n原始批量导入内容\n");
    await initRepo.commit("Initialize vault");

    const aliceRepo = new GitRepository(vault, makeSettings("alice"), logger, ".obsidian");
    vault.writeText("旧目录/原创笔记.md", "# 原创笔记\n\n这是 Alice 写的正文\n");
    await aliceRepo.commit("Add note by alice");

    // Simulate moving both notes to a new folder BEFORE committing.
    vault.writeText("03-新目录/初始文章.md", "# 初始文章\n\n原始批量导入内容\n");
    await vault.remove("旧目录/初始文章.md");
    vault.writeText("03-新目录/原创笔记.md", "# 原创笔记\n\n这是 Alice 写的正文\n");
    await vault.remove("旧目录/原创笔记.md");

    const bobRepo = new GitRepository(vault, makeSettings("bob"), logger, ".obsidian");
    const service = new FileAuthorService(vault, bobRepo);

    // Before sync: moved notes immediately resolve their original authors via blob OID match.
    expect(await service.getAuthors("03-新目录/原创笔记.md")).toEqual(["alice"]);
    expect(await service.getAuthors("03-新目录/初始文章.md")).toEqual([UNCLAIMED_AUTHOR]);

    // After bob commits the directory reorganization: original authors remain intact, bob is NOT added.
    await bobRepo.commit("Reorganize folders");
    service.invalidate();
    expect(await service.getAuthors("03-新目录/原创笔记.md")).toEqual(["alice"]);
    expect(await service.getAuthors("03-新目录/初始文章.md")).toEqual([UNCLAIMED_AUTHOR]);
  });

  it("migrates manual .team/file-authors.json assignments on rename", async () => {
    const vault = new MemoryBinaryVault();
    const logger = new PluginLogger();
    const repo = new GitRepository(vault, makeSettings("alice"), logger, ".obsidian");
    await writeFileAuthorRegistry(vault, {
      version: 1,
      files: { "旧目录/已认领.md": ["alice", "bob"] }
    });

    const service = new FileAuthorService(vault, repo);
    expect(await service.migrateMovedPath("旧目录/已认领.md", "新目录/已认领.md")).toBe(true);
    const registry = await service.getRegistry();
    expect(registry.files["旧目录/已认领.md"]).toBeUndefined();
    expect(registry.files["新目录/已认领.md"]).toEqual(["alice", "bob"]);
  });

  it("handles add, modify, claim-by-edit, rename+modify, chained renames, duplicate blobs, and delete+recreate accurately", async () => {
    const vault = new MemoryBinaryVault();
    const logger = new PluginLogger();

    // 1. Bulk init with an unclaimed note
    const initRepo = new GitRepository(vault, makeSettings("admin"), logger, ".obsidian");
    await initRepo.init();
    vault.writeText("批量/待认领文章.md", "# 待认领\n\n初始内容\n");
    await initRepo.commit("Initialize vault");

    // 2. Add new notes (including two notes with identical template content)
    const aliceRepo = new GitRepository(vault, makeSettings("alice"), logger, ".obsidian");
    vault.writeText("专题/原创.md", "# 原创\n\nAlice 初稿\n");
    vault.writeText("模板/模板A.md", "# 空白模板\n");
    await aliceRepo.commit("Alice adds notes");

    const bobRepo = new GitRepository(vault, makeSettings("bob"), logger, ".obsidian");
    vault.writeText("模板/模板B.md", "# 空白模板\n");
    await bobRepo.commit("Bob adds identical template");

    const carolRepo = new GitRepository(vault, makeSettings("carol"), logger, ".obsidian");
    const service = new FileAuthorService(vault, carolRepo);

    // Uncommitted brand-new note should not falsely match anything
    vault.writeText("专题/未提交全新.md", "# 全新\n\n完全不同的内容\n");
    expect(await service.getAuthors("专题/未提交全新.md")).toEqual([]);
    await vault.remove("专题/未提交全新.md");

    // 3. Modify: Bob edits Alice's note -> both authors (latest first); Alice edits unclaimed note -> becomes Alice
    vault.writeText("专题/原创.md", "# 原创\n\nAlice 初稿\nBob 补充\n");
    await bobRepo.commit("Bob edits Alice note");
    vault.writeText("批量/待认领文章.md", "# 待认领\n\nAlice 认真重写了内容\n");
    await aliceRepo.commit("Alice rewrites unclaimed note");

    service.invalidate();
    expect(await service.getAuthors("专题/原创.md")).toEqual(["bob", "alice"]);
    expect(await service.getAuthors("批量/待认领文章.md")).toEqual(["alice"]);

    // 4. Rename filename in same folder (pure content match) + chained rename across two commits
    vault.writeText("专题/原创改名.md", "# 原创\n\nAlice 初稿\nBob 补充\n");
    await vault.remove("专题/原创.md");
    await carolRepo.commit("Carol renames file");

    vault.writeText("归档/原创最终位置.md", "# 原创\n\nAlice 初稿\nBob 补充\n");
    await vault.remove("专题/原创改名.md");
    await initRepo.commit("Admin moves file again");

    service.invalidate();
    expect(await service.getAuthors("归档/原创最终位置.md")).toEqual(["bob", "alice"]);
    expect(await service.getAuthors("专题/原创.md")).toEqual([]);

    // 5. Move + modify content simultaneously (same filename, changed body) -> inherits original author AND adds editor
    vault.writeText("新目录/待认领文章.md", "# 待认领\n\nAlice 认真重写了内容\nCarol 搬家时顺手补了一段\n");
    await vault.remove("批量/待认领文章.md");
    // Even before commit, unique missing filename fallback resolves Alice
    service.invalidate();
    expect(await service.getAuthors("新目录/待认领文章.md")).toEqual(["alice"]);
    await carolRepo.commit("Carol moves and edits");
    service.invalidate();
    expect(await service.getAuthors("新目录/待认领文章.md")).toEqual(["carol", "alice"]);

    // 6. Duplicate identical blobs: only move Alice's 模板A.md while Bob's 模板B.md stays untouched
    vault.writeText("模板新目录/模板A.md", "# 空白模板\n");
    await vault.remove("模板/模板A.md");
    service.invalidate();
    expect(await service.getAuthors("模板新目录/模板A.md")).toEqual(["alice"]);
    expect(await service.getAuthors("模板/模板B.md")).toEqual(["bob"]);
    await carolRepo.commit("Carol moves only template A");
    service.invalidate();
    expect(await service.getAuthors("模板新目录/模板A.md")).toEqual(["alice"]);
    expect(await service.getAuthors("模板/模板B.md")).toEqual(["bob"]);

    // 7. Delete then recreate a brand-new file at the same path -> must NOT inherit deleted file's old authors
    await vault.remove("模板/模板B.md");
    await bobRepo.commit("Bob deletes template B");
    vault.writeText("模板/模板B.md", "# 全新重写的文档\n\n与旧文件无关\n");
    await carolRepo.commit("Carol creates fresh file at old path");
    service.invalidate();
    expect(await service.getAuthors("模板/模板B.md")).toEqual(["carol"]);

    // 8. Brand-new empty note (0 bytes) must NEVER inherit author of a deleted/moved empty note with a different name
    vault.writeText("专题/别人的空文件.md", "");
    await aliceRepo.commit("Alice creates empty note");
    await vault.remove("专题/别人的空文件.md");
    vault.writeText("00-导航/未命名.md", "");
    service.invalidate();
    expect(await service.getAuthors("00-导航/未命名.md")).toEqual([]);
    await bobRepo.commit("Bob deletes Alice empty note and creates new empty untitled note");
    service.invalidate();
    expect(await service.getAuthors("00-导航/未命名.md")).toEqual(["bob"]);
  });
});
