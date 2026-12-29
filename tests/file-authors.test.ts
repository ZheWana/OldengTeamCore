import { describe, expect, it } from "vitest";
import type {Vault} from 'obsidian';
import { UNCLAIMED_AUTHOR } from "../src/constants";
import { currentAuthorName, documentAuthors, FileAuthorService, matchesAuthorFilter, newNoteText, readFileAuthorRegistry, writeFileAuthorRegistry } from "../src/file-authors";
import { writeSharedPluginIds, writeSharedPluginManifestV2, writeSharedPluginState } from "../src/shared-plugins";
import { GitRepository, weeklyArticles } from "../src/git";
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
  it('preserves BOM through a process callback that strips it, skips unclaimed and retires stale paths',async()=>{
    const vault = new MemoryBinaryVault();
    const body='\uFEFF---\r\ntitle: 01\r\n---\r\n正文';
    vault.writeText('note.md',body);vault.writeText('waiting.md','pending');
    await writeFileAuthorRegistry(vault,{version:1,files:{'note.md':['alice'],'deleted.md':['bob']}});
    const notes = {getMarkdownFiles:()=>[],getFileByPath:(path:string)=>({path}),
      process:async({path}:{path:string},apply:(text:string)=>string)=>vault.writeText(path,apply(new TextDecoder().decode(await vault.read(path))))} as unknown as Vault;
    const service = new FileAuthorService(vault,{exists:async()=>true,fileAuthors:async()=>[],
      fileAuthorsIndex:async()=>new Map([['waiting.md',[UNCLAIMED_AUTHOR]]])},undefined,undefined,notes);
    expect(await service.migrateDocuments(['waiting.md'])).toEqual({migrated:['note.md'],skipped:['deleted.md']});
    expect(new TextDecoder('utf8',{ignoreBOM:true}).decode(await vault.read('note.md'))).toBe(body.replace('01','01\r\nauthors: ["alice"]'));
    expect(new TextDecoder().decode(await vault.read('waiting.md'))).toBe('pending');
    await service.clearAuthors(['deleted.md']);
    expect(await vault.exists('.team/file-authors.json')).toBe(false);
  });

  it('fills absent authors only, preserving templates, private notes and guide files',()=>{
    const name=(gitUsername:string)=>currentAuthorName({gitUsername,authorDisplayMappings:{alice:'小艾'}});
    const body='\uFEFF---\r\ntags: [test] # keep\r\n---\r\n正文';
    const signed=newNoteText('a.md',body,name(' alice '));
    expect(signed).toBe(body.replace('# keep','# keep\r\nauthors: ["小艾"]'));
    expect(newNoteText('a.md',signed,'bob')).toBe(signed);
    expect(newNoteText('a.md',body,name(' '))).toBe(body);
    expect(name(' bob ')).toBe('bob');
    for(const path of ['私人笔记/a.md','AGENTS.md','CLAUDE.md','.team/x.md','assets/x.md']) expect(newNoteText(path,body,'bob')).toBe(body);
    for(const field of ['authors:','authors: []','authors: old']){
      const text=`---\n${field}\n---\nbody`;
      expect(newNoteText('a.md',text,'bob')).toBe(text);
    }
  });
  it('filters unset properties independently of historical and legacy names',async()=>{
    const vault=new MemoryBinaryVault();
    vault.writeText('A.md','---\nauthors: ["甲"]\n---\n');vault.writeText('B.md','body');
    await writeFileAuthorRegistry(vault,{version:1,files:{'B.md':['乙']}});
    const service=new FileAuthorService(vault,{exists:async()=>true,fileAuthors:async()=>['乙']});
    const registry=await service.getRegistry(['A.md','B.md'],true);
    expect(matchesAuthorFilter('A.md',registry,'a',true)).toBe(false);
    expect(matchesAuthorFilter('A.md',registry,'a',false)).toBe(true);
    expect(matchesAuthorFilter('B.md',registry,' b ',true)).toBe(true);
    expect(matchesAuthorFilter('B.md',registry,'a',true)).toBe(false);
  });
  it('uses real commits plus local edits, keeps pins, and falls back to mtime only without Git',async()=>{
    const vault=new MemoryBinaryVault(), repo=new GitRepository(vault,makeSettings('writer'),new PluginLogger(),'.obsidian');
    expect((await repo.dashboardActivity(0,0)).initialized).toBe(false);
    await repo.init();
    for(const path of ['a.md','b.md','置顶-x.md'])vault.writeText(path,'text');
    await repo.commit('initial');
    vault.writeText('a.md','---\nauthors: ["甲"]\n---\ntext');
    vault.writeText('b.md','real edit');
    await repo.commit('Migrate file authors to frontmatter');
    const activity=await repo.dashboardActivity(0,0);
    expect(activity.commits).toHaveLength(2);
    vault.writeText('a.md','local');vault.writeText('new.md','new');
    const paths=['a.md','b.md','置顶-x.md','new.md','clean.md'];
    const local=await repo.localArticleChanges(paths);
    expect(local).toEqual(new Set(['a.md','new.md']));
    const files=paths.map(path=>({path,basename:path,stat:{mtime:100}}));
    expect(weeklyArticles(files,50,new Map([['b.md',70]]),local).map(row=>row.file.path)).toEqual(['置顶-x.md','a.md','new.md','b.md']);
    expect(weeklyArticles(files,50,undefined,new Set())).toHaveLength(5);
  });
  it('retires only completed batch writes and never attributes a pure migration to the operator',async()=>{
    const vault=new MemoryBinaryVault(),logger=new PluginLogger();
    const writer=new GitRepository(vault,makeSettings('writer'),logger,'.obsidian');
    await writer.init();vault.writeText('a.md','text');vault.writeText('b.md','other');
    await writeFileAuthorRegistry(vault,{version:1,files:{'a.md':['first'],'b.md':['second']}});
    await writer.commit('create');
    const repo=new GitRepository(vault,makeSettings('admin'),logger,'.obsidian');
    const service=new FileAuthorService(vault,repo),expected=new Map<string,string|undefined>();
    await service.migrateDocuments([], (path,text)=>expected.set(path,text));
    await repo.commitAuthorMigration((await repo.headOid())!,expected);
    const activity=await repo.dashboardActivity(0,0);
    expect(activity.commits.map(commit=>commit.message)).toEqual(['create']);
    expect(activity.latest.get('a.md')).toBe(activity.commits[0].timestamp);
    expect(await repo.fileAuthors('a.md')).toEqual(['writer']);
    expect((await repo.fileAuthorsIndex()).get('a.md')).toEqual(['writer']);
    vault.writeText('a.md','---\nauthors: ["first"]\n---\nreal edit');
    await repo.commit('Migrate file authors to frontmatter');
    expect(await repo.fileAuthors('a.md')).toContain('admin');
    expect((await repo.fileAuthorsIndex()).get('a.md')).toContain('admin');
    await writeFileAuthorRegistry(vault,{version:1,files:{'a.md':['old'],'gone.md':['old']}});
    await expect(service.setAuthors(['a.md','gone.md'],['new'])).rejects.toThrow(/ENOENT/);
    expect((await readFileAuthorRegistry(vault)).files).toEqual({'gone.md':['old']});
  });
  it("retires only verified authors and preserves BOM, CRLF, comments, and conflicting assignments", async () => {
    const vault = new MemoryBinaryVault();
    const repo = new GitRepository(vault, makeSettings("alice"),new PluginLogger(),".obsidian");
    const service = new FileAuthorService(vault,repo);
    const body = '\uFEFF---\r\ntitle: "01" # keep\r\n---\r\n正文\r\n---\r\n';
    vault.writeText('a.md',body);
    vault.writeText('b.md','---\nauthors: [bob]\n---\nuntouched');
    await writeFileAuthorRegistry(vault,{version:1, files:{'a.md':['a: b','林'], 'b.md':['old'], 'missing.md':['joe']}});
    const text = async () => new TextDecoder('utf8',{ignoreBOM:true}).decode(await vault.read('a.md'));
    expect((await service.migrateDocuments([])).skipped).toEqual(['b.md','missing.md']);
    expect(documentAuthors(await text())).toEqual(['a: b','林']);
    expect((await readFileAuthorRegistry(vault)).files).toEqual({'b.md':['old'],'missing.md':['joe']});
    await service.clearAuthors(['a.md']);
    expect(await text()).toBe(body);
    await service.setAuthors(['b.md'],['王']);
    vault.writeText('missing.md','new');
    await service.migrateDocuments([]);
    expect(await vault.exists('.team/file-authors.json')).toBe(false);
    expect(await service.getAuthors('missing.md')).toEqual(['joe']);
  });

  it('commits the V1 to V2 index transition without deleting or resubmitting personal files',async()=>{
    const vault=new MemoryBinaryVault(), dir='.obsidian', path=dir+'/plugins/example/data.json';
    const repo=new GitRepository(vault,makeSettings('admin'),new PluginLogger(),dir);
    await repo.init();
    await writeSharedPluginIds(vault,dir,['example']);
    await writeSharedPluginState(vault,['example']);
    vault.writeText(path,'{"theme":"original"}');
    await repo.commit('legacy');
    expect(await repo.readHeadFile(path)).toBeDefined();
    await writeSharedPluginManifestV2(vault,{version:2,plugins:{}});
    await writeSharedPluginIds(vault,dir,[]);
    await repo.untrackLegacySharedPlugins();
    await repo.stageManagedEventPath('.gitignore');
    await repo.stageManagedEventPath('.team/shared-plugins.json');
    await repo.commitStaged('migration');
    expect(await repo.readHeadFile(path)).toBeUndefined();
    expect(await vault.exists(path)).toBe(true);
    vault.writeText(path,'{"theme":"mine"}');
    expect(await repo.stageSharedPluginWorktreeChanges()).toEqual([]);
    expect(await repo.commit('no changes')).toBeUndefined();
    await expect(writeSharedPluginState(vault,[])).rejects.toThrow(/不能/);
  });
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
