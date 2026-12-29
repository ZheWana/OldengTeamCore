import { NodeVault, coordinatorTestApp, MemoryPrivateRemote, ChunkingPrivateRemote, runGit, startGitHttpServer, settings, logger, encode, decode } from "./sync-fixtures";
import { describe, expect, it, vi } from "vitest";
import { localFetch } from "./sync-lab/resources";
import { Platform, TFile, TFolder, type Vault } from "obsidian";
import * as obsidian from "obsidian";
import { TRANSFER_CHUNK_SIZE } from "../src/constants";
import * as desktopHttp from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { applyFetchedTeamSettings, exportPrivateSettings, exportSettings, importPrivateSettings, importSettings, mergeSettings } from "../src/config";
import type { SyncAttachments } from "../src/sync-attachments";
import { base64UrlDecode, base64UrlEncode, base64UrlEncodeBytes, copyToArrayBuffer, sha256Hex } from "../src/crypto";
import { conflictFilesFromError, GitRepository, isNonFastForwardPushError, isPushReconciliationError, normalizeGitUrl, normalizeRemoteInfo } from "../src/git";
import { createEmptyManifest, mergeAssetManifests, serializeManifest, validateManifest } from "../src/manifest";
import { S3_CHUNKED_DOWNLOAD_THRESHOLD, S3_DOWNLOAD_CHUNK_SIZE, S3Transport } from "../src/s3";
import { createAttachmentStore } from "../src/attachment-store";
import { resumeDownload } from "../src/attachment-checkpoint";
import { TransferCancelled } from "../src/attachment-transfer-machine";
import { recoverInstalls, replaceOrEvict } from "../src/attachment-install";
import { createPrivateRemote, PrivateNotesSynchronizer } from "../src/private-sync";
import { ReadingState } from "../src/reading-state";
import { classifyPrivateLocalChange, classifyPublicFolderDeletionPaths, classifyPublicLocalChange, groupRemoteDeletionPaths, isPublicPluginConfigurationPath, mergePendingPublicMove, planPrivateDraftPublication, planPublicNotePrivatization, pushWithNonFastForwardRetry, shouldCommitManagedChanges, shouldMaterializeRemoteAttachment, shouldNormalizeMovedAttachment, shouldProtectMismatchedLocalAttachment, shouldPublishPrivateDraftRename, shouldTrackPrivateSyncEvent, shouldTrackVaultEvent, SyncCoordinator, takePendingPaths, type RemoteDeletionGroups } from "../src/sync";
import { assetPathForHash, collectMarkdownReferences, collectPrivateAttachmentReferences, ensureAssetsExcluded, hashFromAssetPath, isAssetPath, isConfigPath, isHiddenAssetsFolderPath, isImageAttachmentPath, isManagedPath, isPrivateAssetPath, isPrivatePath, isRootAssetsPath, isTrashPath, legacyHashFromAssetPath, listRemoteOverwriteFiles, normalizeVaultPath, pastedImageExtension, pastedImageTargetPath, planFastRemoteReset, pruneEmptyManagedFolders, repairMovedAttachmentLinks, rewriteAssetReferences } from "../src/vault";
import { applySharedPluginState, mergeSharedPluginIds, mergeSharedPluginState, parseSharedPluginState, readSharedPluginIdsFromGitignore, readSharedPluginState, serializeSharedPluginState, updateSharedPluginsInGitignore, writeSharedPluginState } from "../src/shared-plugins";
import type { TeamCoreSettings } from "../src/types";
import git from "isomorphic-git";
import { assignedOrHistoricalAuthors, clearFileAuthors, countResolvedDocumentAuthors, createEmptyFileAuthorRegistry, FileAuthorService, mergeFileAuthorRegistries, parseFileAuthorRegistry, serializeFileAuthorRegistry, setFileAuthors, validateFileAuthorRegistry, writeFileAuthorRegistry } from "../src/file-authors";
import { Buffer as BrowserBuffer } from "../src/browser-shims";
import { PluginLogger, parseLogEntries } from "../src/logger";
import { AuthorDisplayService, parseAuthorDisplayMappings, serializeAuthorDisplayMappings } from "../src/author-display";
import { SerializedPluginData } from "../src/persistence";
import { compressSync, strToU8 } from "fflate";
import { DOMParser } from "linkedom";

// Obsidian exposes its request-capable global as window. Keep production code
// on that API while giving Node-based transport tests the equivalent runtime.
Object.defineProperty(globalThis, "window", { configurable: true, value: globalThis });

const execFileAsync = promisify(execFile);

class ConcurrentIndexRemote extends MemoryPrivateRemote {
  private injectOnNextIndexWrite: ArrayBuffer | undefined;

  injectConcurrentIndex(data: ArrayBuffer): void {
    this.injectOnNextIndexWrite = data;
  }

  override async writeIndex(data: ArrayBuffer, version: string | undefined) {
    if (this.injectOnNextIndexWrite) {
      this.objects.set("oldeng-team-core-private/v1/index.json", this.injectOnNextIndexWrite);
      this.injectOnNextIndexWrite = undefined;
      this.indexRevision += 1;
    }
    return super.writeIndex(data, version);
  }
}

class HookedIndexRemote extends MemoryPrivateRemote {
  onBeforeIndexWrite: (() => Promise<void>) | undefined;

  override async writeIndex(data: ArrayBuffer, version: string | undefined) {
    await this.onBeforeIndexWrite?.();
    return super.writeIndex(data, version);
  }
}

class CountingIndexRemote extends MemoryPrivateRemote {
  indexWrites = 0;

  override async writeIndex(data: ArrayBuffer, version: string | undefined) {
    this.indexWrites += 1;
    return super.writeIndex(data, version);
  }
}

it("merges two devices into the existing private index, retires old paths and skips identical writes", async () => {
  const root = await mkdtemp(join(tmpdir(), "team-core-reading-"));
  try {
    const remote = new CountingIndexRemote(), vault = new NodeVault(root);
    const key = "oldeng-team-core-private/v1/index.json";
    await remote.write(key,encode(JSON.stringify({version:1,entries:{}})));
    const a = new ReadingState({readingProgress:{"甲.epub":{spineIndex:1,ratio:.2,updatedAt:10}}},new SerializedPluginData({},async()=>{}));
    const writes:Record<string,unknown>[]=[];
    const b = new ReadingState({readingProgress:{"甲.epub":{spineIndex:2,ratio:.3,updatedAt:20},"私人笔记/乙.pdf":{page:2,pageCount:8,ratio:.4,updatedAt:15}}},new SerializedPluginData({},async data=>{writes.push(data);}));
    const sync = (state:ReadingState,enabled=true)=>new PrivateNotesSynchronizer(settings({privateSyncEnabled:enabled}),logger,remote,undefined,state).sync(vault,{version:1,entries:{}});
    await sync(a,false);
    expect(remote.indexWrites).toBe(0);
    await sync(a);
    await sync(b);
    const refreshed:string[]=[];
    a.subscribe(path=>refreshed.push(path));
    await sync(a);
    expect(a.get("甲.epub")?.spineIndex).toBe(2);
    expect(a.get("私人笔记/乙.pdf")?.page).toBe(2);
    expect(refreshed.sort()).toEqual(["甲.epub","私人笔记/乙.pdf"].sort());
    expect(remote.indexWrites).toBe(2);
    await a.relocate("私人笔记/乙.pdf","assets/乙.pdf",false);
    await sync(a);
    await sync(b);
    await sync(b);
    expect(b.get("私人笔记/乙.pdf")).toBeUndefined();
    expect(b.get("assets/乙.pdf")?.page).toBe(2);
    expect(writes).toHaveLength(1);
    expect(writes[0].readingProgressDeleted).toMatchObject({"私人笔记/乙.pdf":expect.any(Number)});
    await a.saveExternal("C:\\下载\\临时论文.pdf",4,.4,7);
    await sync(a);
    expect(remote.indexWrites).toBe(3);
    expect([...remote.objects.keys()]).toEqual([key]);
    const index=JSON.parse(new TextDecoder().decode(remote.objects.get(key)));
    expect(index.personalState).toEqual(b.snapshot());
    expect(index.personalState).not.toHaveProperty("readingPreferences");
    expect(JSON.stringify(index)).not.toContain("临时论文");
  } finally { await rm(root,{recursive:true,force:true}); }
});

it("keeps a new page turn while committing the private index and publishes it on the next sync", async () => {
  const root=await mkdtemp(join(tmpdir(),"team-core-reading-inflight-"));
  try {
    const remote=new CountingIndexRemote(), vault=new NodeVault(root);
    const reading=new ReadingState({readingProgress:{"a.pdf":{page:1,pageCount:9,ratio:0,updatedAt:1}}},new SerializedPluginData({},async()=>{}));
    const sync=new PrivateNotesSynchronizer(settings({privateSyncEnabled:true}),logger,remote,undefined,reading);
    const commit=remote.writeIndex.bind(remote);
    vi.spyOn(remote,"writeIndex").mockImplementationOnce(async(data,version)=>{
      await reading.savePdf("a.pdf",7,.5,9);
      return commit(data,version);
    });
    const first=await sync.sync(vault,{version:1,entries:{}});
    expect(reading.get("a.pdf")?.page).toBe(7);
    await sync.sync(vault,first.state);
    const index=JSON.parse(new TextDecoder().decode((await remote.readIndex()).data));
    expect(index.personalState.readingProgress["a.pdf"].page).toBe(7);
    expect(remote.indexWrites).toBe(2);
  } finally { await rm(root,{recursive:true,force:true}); }
});

class CountingVault extends NodeVault {
  readonly reads: string[] = [];

  override async read(path: string): Promise<ArrayBuffer> {
    this.reads.push(path);
    return super.read(path);
  }
}

class ListCountingVault extends NodeVault {
  readonly listed: string[] = [];

  override async list(path: string): Promise<{ files: string[]; folders: string[] }> {
    this.listed.push(path);
    return super.list(path);
  }
}


describe("browser runtime shims", () => {
  it("provides the Buffer operations required by isomorphic-git", () => {
    expect(BrowserBuffer.from("mobile import").toString("base64")).toBe("bW9iaWxlIGltcG9ydA==");
    expect(BrowserBuffer.concat([BrowserBuffer.from([1]), BrowserBuffer.from([2])])).toEqual(BrowserBuffer.from([1, 2]));
  });
});

describe("diagnostic logging", () => {
  it("keeps operational details while redacting secrets", () => {
    const logger = new PluginLogger(() => false);
    logger.warn("Attachment upload failed", { path: "assets/tc-sha256-image.png", password: "do-not-export", error: "HTTP 413" });
    const exported = JSON.parse(logger.exportText({ gitUrl: "https://git.example.test/team.git" })) as { entries: Array<{ details: { path: string; password: string; error: string } }> };
    expect(exported.entries[0].details).toEqual({ path: "assets/tc-sha256-image.png", password: "[redacted]", error: "HTTP 413" });
  });

  it("loads only valid persisted entries", () => {
    expect(parseLogEntries([
      { timestamp: "2026-08-30T00:00:00.000Z", level: "debug", message: "ok" },
      { timestamp: "bad", level: "unknown", message: "ignored" },
      null
    ])).toHaveLength(1);
  });

  it("retains sync timing evidence when a full attachment import exceeds the diagnostic cap", () => {
    const logger = new PluginLogger(() => false);
    logger.debug("Git fetch completed", { durationMs: 10_000, remoteRefChanged: true });
    for (let index = 0; index < 1_000; index += 1) {
      logger.debug("Attachment download completed", { path: `assets/${index}.png`, durationMs: 1 });
      logger.debug("Sync progress advanced", { phase: "下载远端附件", current: index + 1, total: 1_000 });
    }
    const exported = JSON.parse(logger.exportText()) as { entries: Array<{ message: string }> };
    expect(exported.entries).toHaveLength(800);
    expect(exported.entries.some((entry) => entry.message === "Git fetch completed")).toBe(true);
  });

  it("serializes settings and diagnostics writes without losing either change", async () => {
    const writes: Record<string, unknown>[] = [];
    const store = new SerializedPluginData({ retained: "value", diagnosticLogs: ["old"] }, async (data) => {
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
      writes.push(data);
    });
    await Promise.all([
      store.update({ gitUrl: "https://git.example.test/updated.git", autoSync: true }),
      store.update({ diagnosticLogs: ["new"] })
    ]);
    expect(writes.at(-1)).toEqual({ retained: "value", diagnosticLogs: ["new"], gitUrl: "https://git.example.test/updated.git", autoSync: true });
  });

  it("removes retired local-only plugin fields without discarding unrelated data", async () => {
    const writes: Record<string, unknown>[] = [];
    const store = new SerializedPluginData({ gitUsername: "alice", assetRetention: [{ obsolete: true }], diagnosticLogs: ["keep"] }, async (data) => {
      writes.push(data);
    });
    await store.remove(["assetRetention"]);
    expect(writes).toEqual([{ gitUsername: "alice", diagnosticLogs: ["keep"] }]);
  });
});

async function applyFiles(vault: NodeVault, changes: Record<string, string | null>): Promise<void> {
  for (const [path, content] of Object.entries(changes)) {
    if (content === null) await vault.remove(path);
    else await vault.write(path, encode(content));
  }
}

async function createDivergence(root: string, base: Record<string, string>, local: Record<string, string | null>, remote: Record<string, string | null>) {
  const vault = new NodeVault(root);
  const repo = new GitRepository(vault, settings(), logger, ".obsidian");
  await repo.init();
  await applyFiles(vault, base);
  await repo.commit("Base");
  await git.branch({ fs: repo.fs, dir: "", ref: "remote" });

  await git.checkout({ fs: repo.fs, dir: "", ref: "remote" });
  await applyFiles(vault, remote);
  const remoteCommit = await repo.commit("Remote change");
  if (!remoteCommit) throw new Error("Expected a remote commit");

  await git.checkout({ fs: repo.fs, dir: "", ref: "main" });
  await applyFiles(vault, local);
  const localCommit = await repo.commit("Local change");
  if (!localCommit) throw new Error("Expected a local commit");
  await git.writeRef({ fs: repo.fs, dir: "", ref: "refs/remotes/origin/main", value: remoteCommit, force: true });
  return { vault, repo, localCommit, remoteCommit };
}

describe("configuration bundles", () => {
  it("round-trips shared settings without replacing the local identity", () => {
    const source = settings({ gitUsername: "source-user", autoSyncIdleMs: 90_000, installationId: "a".repeat(48) });
    const current = settings({ gitUsername: "local-user", autoSyncIdleMs: 60_000, installationId: "b".repeat(48) });
    const imported = importSettings(exportSettings(source), current);

    expect(imported).toEqual({ ...source, gitUsername: "local-user", installationId: current.installationId });
  });

  it("rejects malformed bundles and invalid timing values", () => {
    expect(() => importSettings("not-base64", settings())).toThrow();
    const encoded = exportSettings(settings({ autoSyncIdleMs: 0 }));
    expect(() => importSettings(encoded, settings())).toThrow("同步窗口");
  });

  it("migrates the retired save debounce into the single automatic sync window", () => {
    const migrated = mergeSettings({ debounceMs: 75_000, syncIntervalMs: 900_000 });
    expect(migrated.autoSyncIdleMs).toBe(75_000);
    expect("debounceMs" in migrated).toBe(false);
    expect("syncIntervalMs" in migrated).toBe(false);
  });

  it("exports a compressed, self-identifying bundle", () => {
    const source = settings({
      gitUrl: "https://git.example.test/team-core/knowledge.git",
      gitPassword: "shared-password",
      attachmentStorageProvider: "webdav",
      attachmentWebdavUrl: "https://dav.example.test/team/",
      attachmentWebdavUsername: "team-user",
      attachmentWebdavPassword: "team-secret",
      authorDisplayMappings: { xuchenrui: "许宸瑞", gaochenrui: "高晨瑞" }
    });
    const exported = exportSettings(source);
    expect(exported.startsWith("tc1.")).toBe(true);
    expect(exported.length).toBeLessThan(JSON.stringify(source).length * 1.34);
    const imported = importSettings(exported, settings({ gitUsername: "local-user" }));
    expect(imported.gitPassword).toBe(source.gitPassword);
    expect(imported.attachmentStorageProvider).toBe("webdav");
    expect(imported.attachmentWebdavPassword).toBe("team-secret");
  });

  it("never exports diagnostic logs or other plugin-local runtime data", () => {
    const source = settings({ authorDisplayMappings: { xuchenrui: "许宸瑞" }, installationId: "a".repeat(48) });
    const polluted = {
      ...source,
      diagnosticLogs: Array.from({ length: 800 }, (_, index) => ({ index, message: "x".repeat(250) })),
      futureRuntimeCache: "y".repeat(20_000)
    } as TeamCoreSettings;
    expect(exportSettings(polluted)).toBe(exportSettings(settings({ authorDisplayMappings: source.authorDisplayMappings })));
    expect("diagnosticLogs" in mergeSettings(polluted)).toBe(false);
    expect("futureRuntimeCache" in mergeSettings(polluted)).toBe(false);
  });

  it("keeps attachment recovery metadata out of plugin-local data", () => {
    const restored = mergeSettings({
      pendingDeletionPaths: ["notes/obsolete.md", "notes/../私人笔记/secret.md"],
      pendingDeletionFolders: ["notes", "私人笔记"],
      pendingPublicMoves: [{ from: "notes/a.md", to: "archive/a.md" }, { from: "assets/a.png", to: "私人笔记/assets/a.png" }],
      assetRetention: [{ sha256: "a".repeat(64), size: 42, markedAt: "2026-09-06T00:00:00.000Z" }]
    });
    expect(restored.pendingDeletionPaths).toEqual(["notes/obsolete.md"]);
    expect(restored.pendingDeletionFolders).toEqual(["notes"]);
    expect(restored.pendingPublicMoves).toEqual([{ from: "notes/a.md", to: "archive/a.md" }]);
    expect("assetRetention" in restored).toBe(false);
  });

  it("preserves a valid interrupted pull-first replay transaction", () => {
    const restored = mergeSettings({
      publicSyncTransaction: {
        version: 1,
        id: "A".repeat(24),
        baseOid: "B".repeat(40),
        phase: "restoring",
        startedAt: "2026-09-07T05:00:00.000Z",
        stashOid: "C".repeat(40),
        remoteOid: "D".repeat(40),
        mergedOid: "E".repeat(40)
      }
    });
    expect(restored.publicSyncTransaction).toEqual({
      version: 1,
      id: "a".repeat(24),
      baseOid: "b".repeat(40),
      phase: "restoring",
      startedAt: "2026-09-07T05:00:00.000Z",
      stashOid: "c".repeat(40),
      remoteOid: "d".repeat(40),
      mergedOid: "e".repeat(40)
    });
    expect(mergeSettings({
      publicSyncTransaction: {
        version: 1,
        id: "a".repeat(24),
        baseOid: "b".repeat(40),
        phase: "restoring",
        startedAt: "2026-09-07T05:00:00.000Z",
        mergedOid: "not-an-oid"
      }
    }).publicSyncTransaction).toBeUndefined();
  });

  it("preserves the automatic-sync choice and defaults legacy settings to enabled", () => {
    const source = settings({ autoSync: false });
    expect(importSettings(exportSettings(source), settings({ autoSync: true })).autoSync).toBe(true);
    expect(importSettings(exportSettings(source), settings({ autoSync: false })).autoSync).toBe(false);
    expect(mergeSettings({ autoSync: false }).autoSync).toBe(false);
    expect(mergeSettings({}).autoSync).toBe(false);
  });

  it("imports Git author display mappings without replacing the local login identity", () => {
    const source = settings({ gitUsername: "source-user", authorDisplayMappings: { xuchenrui: "许宸瑞" } });
    const imported = importSettings(exportSettings(source), settings({ gitUsername: "local-user" }));
    expect(imported.gitUsername).toBe("local-user");
    expect(imported.authorDisplayMappings).toEqual({ xuchenrui: "许宸瑞" });
  });

  it("keeps private-note credentials out of shared configuration bundles", () => {
    const source = settings({
      privateSyncEnabled: true,
      privateWebdavUrl: "https://dav.example.test/private/",
      privateWebdavUsername: "private-user",
      privateWebdavPassword: "private-secret"
    });
    const current = settings({ privateWebdavPassword: "local-private-secret" });

    expect(exportSettings(source)).toBe(exportSettings(settings()));
    const imported = importSettings(exportSettings(source), current);
    expect(imported.privateWebdavPassword).toBe("local-private-secret");
    expect(imported.privateSyncEnabled).toBe(false);
  });

  it("round-trips the independent private-note configuration bundle", () => {
    const source = settings({
      privateSyncEnabled: true,
      privateSyncProvider: "s3",
      privateS3Endpoint: "https://private-s3.example.test",
      privateS3Region: "us-east-1",
      privateS3Bucket: "private-notes",
      privateS3Prefix: "alice",
      privateS3AccessKey: "private-access",
      privateS3SecretKey: "private-secret",
      privateSyncWithTeam: true
    });
    const imported = importPrivateSettings(exportPrivateSettings(source), settings({ gitUsername: "local-user" }));

    expect(exportPrivateSettings(source).startsWith("tcp1.")).toBe(true);
    expect(imported.privateSyncEnabled).toBe(true);
    expect(imported.privateSyncWithTeam).toBe(true);
    expect(imported.privateSyncProvider).toBe("s3");
    expect(imported.privateS3SecretKey).toBe("private-secret");
    expect(imported.gitUsername).toBe("local-user");
    expect(imported.privateSyncState.entries).toEqual({});
  });

  it("rejects a malformed Git author display mapping in a configuration bundle", () => {
    const encoded = `tc1.${base64UrlEncodeBytes(compressSync(strToU8(JSON.stringify({ version: 1, settings: { authorDisplayMappings: "not-a-map" } }))))}`;
    expect(() => importSettings(encoded, settings())).toThrow("映射无效");
  });
});

describe("private-note synchronization", () => {
  it("uses the same private S3 prefix for files and index, and stops on a legacy bucket-root baseline", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-private-prefix-"));
    const objects = new Map<string, Buffer>();
    const requests: string[] = [];
    const server = createServer(async (req, res) => {
      const key = req.url!;
      requests.push(key);
      if (req.method === "PUT") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        objects.set(key, Buffer.concat(chunks));
      }
      res.writeHead(objects.has(key) ? 200 : 404, { etag: '"etag"' });
      res.end(objects.get(key));
    });
    try {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test port");
      const privateSettings = settings({ privateSyncProvider: "s3", privateSyncEnabled: true, privateS3Prefix: "/alice/",
        privateS3Endpoint: `http://127.0.0.1:${address.port}`, privateS3Bucket: "team", privateS3Region: "us-east-1",
        privateS3AccessKey: "key", privateS3SecretKey: "secret" });
      const source = new NodeVault(join(root, "source"));
      const other = new NodeVault(join(root, "other"));
      await source.write("私人笔记/A.md", encode("hello"));
      const sync = new PrivateNotesSynchronizer(privateSettings, logger);
      const { state } = await sync.sync(source, { version: 1, entries: {} });
      expect(objects.size).toBe(2);
      expect(state.s3Prefix).toBe("alice");
      await sync.pull(other, { version: 1, entries: {} });
      expect(decode(await other.read("私人笔记/A.md"))).toBe("hello");
      expect(requests.every(key => key.startsWith("/team/alice/oldeng-team-core-private/v1/"))).toBe(true);
      requests.length = 0;
      const legacy = { ...state, s3Prefix: undefined };
      await expect(sync.pull(source, legacy, undefined, true)).rejects.toThrow(/前缀/);
      await expect(sync.sync(source, legacy)).rejects.toThrow(/前缀/);
      const upgraded = mergeSettings(privateSettings);
      await expect(sync.sync(source, upgraded.privateSyncState)).rejects.toThrow(/前缀/);
      expect(() => exportPrivateSettings(upgraded)).toThrow(/前缀/);
      const legacyBundle = `tcp1.${base64UrlEncodeBytes(compressSync(strToU8(JSON.stringify({ version: 1, settings: privateSettings }))))}`;
      expect(() => importPrivateSettings(legacyBundle, settings())).toThrow(/旧版/);
      const fresh = mergeSettings(importPrivateSettings(exportPrivateSettings(privateSettings), settings()));
      expect(fresh.privateSyncState.s3Prefix).toBe("alice");
      expect(requests).toEqual([]);
      const cleared = importPrivateSettings(exportPrivateSettings({ ...privateSettings, privateS3Prefix: "" }), { ...privateSettings, privateSyncState: legacy });
      expect(cleared.privateSyncState).toEqual(legacy);
      await createPrivateRemote({ ...privateSettings, privateS3Prefix: "bob" }, logger).readIndex();
      expect(requests).toEqual(["/team/bob/oldeng-team-core-private/v1/index.json"]);
    } finally { server.close(); await rm(root, { recursive: true, force: true }); }
  });

  it("keeps an unreadable transaction and its staging data untouched", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-private-journal-"));
    try {
      const vault = new NodeVault(root);
      const remote = new MemoryPrivateRemote();
      const journal = "private-sync-transaction.json";
      const backup = `${journal}.staging/before/backup`;
      await vault.write(journal, encode("{}"));
      await vault.write(backup, encode("keep"));
      const read = vault.read.bind(vault);
      vi.spyOn(vault, "read").mockImplementation(path => path === journal ? Promise.reject(new Error("locked")) : read(path));
      const init = vi.spyOn(remote, "initialize");
      await expect(new PrivateNotesSynchronizer(settings(), logger, remote).sync(vault, { version: 1, entries: {} })).rejects.toThrow(/事务日志.*locked/);
      expect(await vault.exists(journal)).toBe(true);
      expect(decode(await read(backup))).toBe("keep");
      expect(init).not.toHaveBeenCalled();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("does not pass the private store or journal into public config imports, or vice versa", () => {
    const current = settings({ privateSyncEnabled: true, privateWebdavUrl: "https://example.com/dav/", privateSyncState: {
      version: 1, baselineEstablished: true, entries: { "old.md": { deletedAt: 1 } }, pendingPaths: ["draft.md"]
    } });
    const bundle = (fields: object) => `tcp1.${base64UrlEncodeBytes(compressSync(strToU8(JSON.stringify({ version: 1, settings: fields }))))}`;
    const rotated = importPrivateSettings(bundle({ privateWebdavUrl: "https://example.com/dav", privateWebdavPassword: "new", gitUrl: "other", autoSync: true,
      aiBridgeAllowWrite: true, privateSyncState: { version: 1, entries: {} } }), current);
    expect(rotated).toEqual({ ...current, privateWebdavUrl: "https://example.com/dav", privateWebdavPassword: "new" });
    expect(importSettings(exportSettings(settings()), rotated).privateSyncState).toBe(current.privateSyncState);
    expect(applyFetchedTeamSettings(rotated, settings({ gitUrl: "new" }))).toEqual({ ...rotated, gitUrl: "new" });
    expect(importPrivateSettings(bundle({ privateWebdavUsername: "another" }), rotated).privateSyncState).toMatchObject({ entries: {}, baselineEstablished: false, pendingPaths: [] });
    expect(() => importPrivateSettings(bundle({ privateSyncWithTeam: "false" }), current)).toThrow(/字段/);
  });

  it.each(["offline","empty"])("keeps local files when public reset preflight fails: %s",async reason=>{
    const root=await mkdtemp(join(tmpdir(),"team-core-reset-"));
    const info=vi.spyOn(GitRepository.prototype,"remoteInfo");
    try {
      if(reason==="offline") info.mockRejectedValueOnce(new Error("offline"));
      else info.mockResolvedValueOnce(normalizeRemoteInfo({heads:{other:"a".repeat(40)}}));
      const vault=new NodeVault(root),cfg=settings();
      await vault.write("keep.md",encode("local"));
      await vault.write(".git/HEAD",encode("ref: refs/heads/main\n"));
      const sync=new SyncCoordinator(coordinatorTestApp(vault),()=>cfg,{onSnapshot(){},onNotice(){},onRestartRequired(){},onPrivateSyncState(){}},logger);
      await expect(sync.resetPublicNotes()).rejects.toThrow(reason==="offline"?/offline/:/默认分支/);
      expect(decode(await vault.read("keep.md"))).toBe("local");
      expect(await vault.exists(".git/HEAD")).toBe(true);
    } finally {info.mockRestore();await rm(root,{recursive:true,force:true});}
  });

  it("accepts mixed-case WebDAV response headers without evaluating JSON getters",async()=>{
    const request=vi.spyOn(obsidian,"requestUrl").mockResolvedValueOnce({status:200,headers:{ETag:'"abc"'},arrayBuffer:encode("{}"),text:"{}",get json(){throw new Error("unexpected parse");}});
    try {
      const remote=createPrivateRemote(settings({privateSyncProvider:"webdav",privateWebdavUrl:"https://example.test/"}),logger);
      expect((await remote.readIndex()).version).toBe('"abc"');
    } finally {request.mockRestore();}
  });

  it.each([true, false])("isolates public clone (reset=%s) from a live private WebDAV store and journal", async force => {
    const root = await mkdtemp(join(tmpdir(), "team-core-isolation-"));
    const vault = new NodeVault(join(root, "client"));
    const requests: string[] = [];
    const entry = { sha256: await sha256Hex("cloud"), size: 5, updatedAt: 1 };
    const dav = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      res.writeHead(200, { etag: '"v1"' });
      res.end(req.url?.endsWith("index.json") ? JSON.stringify({ version: 1, entries: { "A.md": entry } }) : "cloud");
    });
    let git: Awaited<ReturnType<typeof startGitHttpServer>> | undefined;
    try {
      await new Promise<void>(resolve => dav.listen(0, "127.0.0.1", resolve));
      const address = dav.address();
      if (!address || typeof address === "string") throw new Error("Missing test port");
      const bare = join(root, "repo.git");
      await runGit(["init", "--bare", "--initial-branch=main", bare]);
      await runGit(["config", "http.receivepack", "true"], bare);
      git = await startGitHttpServer(root, async () => undefined);
      const current = settings({ gitUrl: git.url, gitPassword: "", privateSyncEnabled: true, privateSyncWithTeam: true,
        privateWebdavUrl: `http://127.0.0.1:${address.port}/`,
        privateSyncState: { version: 1, entries: { "A.md": entry }, baselineEstablished: true, pendingPaths: ["A.md", "draft.md", "assets/photo.png"] } });
      const baseline = structuredClone(current.privateSyncState);
      const persist = vi.fn((state: TeamCoreSettings["privateSyncState"]) => { current.privateSyncState = state; });
      const coordinator = (client: NodeVault) => new SyncCoordinator(coordinatorTestApp(client), () => current, {
        onPrivateSyncState: persist, onNotice: vi.fn(), onSnapshot: vi.fn(), onRestartRequired: vi.fn()
      }, logger);
      const seed = new NodeVault(join(root, "seed"));
      await seed.write("public.md", encode("team"));
      await seed.write("私人笔记/secret.md", encode("never publish"));
      await coordinator(seed).initializeEmptyRemote();
      expect(requests).toEqual([]);
      expect(await runGit(["ls-tree", "-r", "--name-only", "main"], bare)).not.toContain("secret.md");
      const sync = coordinator(vault);
      await sync.prepareLocalVault();
      const guide = decode(await vault.read("AGENTS.md")) + "\nPersonal rules\n";
      await vault.write("AGENTS.md", encode(guide));
      expect((await sync.inspectConnection()).localHasManagedFiles).toBe(false);
      current.pendingDeletionPaths = ["assets/old.png"];
      current.pendingDeletionFolders = ["assets"];
      current.pendingPublicMoves = [{ from: "old.md", to: "new.md" }];
      current.publicSyncTransaction = { version: 1, id: "a".repeat(24), baseOid: "b".repeat(40), phase: "stashed", startedAt: new Date().toISOString() };
      if (force) await vault.write("old/public.md", encode("old"));
      for (const path of baseline.pendingPaths!) await vault.write(`私人笔记/${path}`, encode(`local ${path}`));
      if (force) await sync.resetPublicNotes();
      else await sync.cloneRemote();
      expect(decode(await vault.read("AGENTS.md"))).toBe(guide);
      expect(decode(await vault.read("public.md"))).toBe("team");
      expect(await vault.exists("old/public.md")).toBe(false);
      expect(requests).toEqual([]);
      expect(persist).not.toHaveBeenCalled();
      expect(current.privateSyncState).toEqual(baseline);
      expect(current).toMatchObject({ pendingDeletionPaths: [], pendingDeletionFolders: [], pendingPublicMoves: [], publicSyncTransaction: undefined });
      await expect(sync.cloneRemote()).rejects.toThrow(/已有 Git/);
      expect(await vault.exists(".git/HEAD")).toBe(true);
      expect(sync.snapshot().localChangeAreas).toEqual(["private"]);
      for (const path of baseline.pendingPaths!) expect(decode(await vault.read(`私人笔记/${path}`))).toBe(`local ${path}`);

      const recover = vi.spyOn(GitRepository.prototype, "recoverManagedWorktree");
      try {
        await sync.resetPrivateNotes();
        expect(recover).not.toHaveBeenCalled();
      } finally { recover.mockRestore(); }
      expect(requests.some(request => request.endsWith("index.json"))).toBe(true);
      expect(requests.every(request => request.startsWith("GET "))).toBe(true);
      expect(decode(await vault.read("私人笔记/A.md"))).toBe("cloud");
      expect(await vault.exists("私人笔记/draft.md")).toBe(false);
      expect(await vault.exists("私人笔记/assets/photo.png")).toBe(false);
      expect(current.privateSyncState.pendingPaths).toEqual([]);
      expect(decode(await vault.read("public.md"))).toBe("team");
    } finally {
      dav.close();
      await git?.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("never turns an unreadable private directory into remote deletions", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-private-list-"));
    try {
      const vault = new NodeVault(root);
      const remote = new MemoryPrivateRemote();
      const sync = new PrivateNotesSynchronizer(settings({ privateSyncEnabled: true }), logger, remote);
      await vault.write("私人笔记/deep/A.md", encode("keep"));
      const { state } = await sync.sync(vault, { version: 1, entries: {} });
      const publish = vi.spyOn(remote, "writeIndex");
      const list = vault.list.bind(vault);
      const listing = vi.spyOn(vault, "list").mockImplementation(path => path.endsWith("deep") ? Promise.reject(new Error("read failed")) : list(path));
      await expect(sync.sync(vault, state, undefined, true)).rejects.toThrow("read failed");
      listing.mockResolvedValue({ files: [], folders: [] });
      await expect(sync.sync(vault, state, undefined, true)).rejects.toThrow(/扫描不完整/);
      listing.mockRestore();
      await vault.remove("私人笔记/deep/A.md");
      await vault.write("私人笔记/deep/A.md/draft.md", encode("keep this folder"));
      await expect(sync.pull(vault, state, undefined, true)).rejects.toThrow(/文件夹占用/);
      expect(decode(await vault.read("私人笔记/deep/A.md/draft.md"))).toBe("keep this folder");
      await vault.rmdir("私人笔记", true);
      const current = settings({ privateSyncEnabled: true, privateSyncState: state });
      const coordinator = new SyncCoordinator(coordinatorTestApp(vault), () => current, {
        onSnapshot() {}, onNotice() {}, onRestartRequired() {}, onPrivateSyncState() {}
      }, logger);
      await coordinator.prepareLocalVault();
      expect(await vault.exists("私人笔记")).toBe(false);
      await expect(sync.restoreBaselinePath(vault, state, "deep/A.md")).rejects.toThrow(/目录缺失/);
      await expect(sync.pull(vault, state)).rejects.toThrow(/目录缺失/);
      vi.spyOn(remote, "readIndex").mockRejectedValueOnce(new Error("offline"));
      await expect(sync.pull(vault, state, undefined, true)).rejects.toThrow("offline");
      await expect(sync.sync(vault, state, undefined, true)).rejects.toThrow(/目录缺失/);
      await sync.pull(vault, state, undefined, true);
      expect(decode(await vault.read("私人笔记/deep/A.md"))).toBe("keep");
      expect(publish).not.toHaveBeenCalled();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("refuses to wipe private drafts from a missing or empty remote index even without history", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-private-empty-"));
    try {
      const vault = new NodeVault(root);
      const remote = new MemoryPrivateRemote();
      const sync = new PrivateNotesSynchronizer(settings({ privateSyncEnabled: true }), logger, remote);
      await vault.write("私人笔记/draft.md", encode("keep"));
      for (const entries of [undefined, {}, { "old.md": { deletedAt: 1 } }]) {
        if (entries) await remote.writeIndex(encode(JSON.stringify({ version: 1, entries })), (await remote.readIndex()).version);
        await expect(sync.pull(vault, { version: 1, entries: {} }, undefined, true)).rejects.toThrow(/清单/);
        expect(decode(await vault.read("私人笔记/draft.md"))).toBe("keep");
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("classifies public and private local changes without exposing storage internals", () => {
    expect(classifyPublicLocalChange("notes/plan.md", ".obsidian")).toBe("documents");
    expect(classifyPublicLocalChange(".team/assets-manifest.json", ".obsidian")).toBe("attachments");
    expect(classifyPublicLocalChange(".gitignore", ".obsidian")).toBe("settings");
    expect(classifyPublicLocalChange(".obsidian/plugins/dataview/main.js", ".obsidian")).toBe("settings");
    expect(classifyPublicLocalChange("exports/index.csv", ".obsidian")).toBe("other");
    expect(classifyPrivateLocalChange("draft.md")).toBe("documents");
    expect(classifyPrivateLocalChange("assets/sha256-aabbcc.png")).toBe("attachments");
    expect(classifyPrivateLocalChange("research/data.csv")).toBe("other");
  });

  it("separates knowledge-content and public-configuration deletion prompts", () => {
    expect(groupRemoteDeletionPaths([
      "assets/tc-sha256-deadbeef.png",
      "notes/plan.md",
      ".team/assets-manifest.json",
      ".team/shared-plugins.json",
      ".gitignore",
      ".obsidian/plugins/dataview/main.js"
    ], ".obsidian")).toEqual({
      knowledgePaths: [".team/assets-manifest.json", "assets/tc-sha256-deadbeef.png", "notes/plan.md"],
      configurationPaths: [".gitignore", ".obsidian/plugins/dataview/main.js", ".team/shared-plugins.json"],
      folders: [],
      moves: []
    });
  });

  it("marks all shared plugin configuration surfaces for explicit confirmation", () => {
    expect(isPublicPluginConfigurationPath(".obsidian/plugins/dataview/data.json", ".obsidian")).toBe(true);
    expect(isPublicPluginConfigurationPath(".team/shared-plugins.json", ".obsidian")).toBe(true);
    expect(isPublicPluginConfigurationPath(".gitignore", ".obsidian")).toBe(true);
    expect(isPublicPluginConfigurationPath(".team/file-authors.json", ".obsidian")).toBe(false);
    expect(isPublicPluginConfigurationPath("notes/readme.md", ".obsidian")).toBe(false);
  });

  it("keeps deleted folder roots only when they contain pending deletion paths", () => {
    expect(groupRemoteDeletionPaths([
      "projects/alpha/a.md",
      "projects/alpha/sub/b.md",
      "notes/plan.md"
    ], ".obsidian", ["projects/alpha", "empty-folder"])).toMatchObject({
      folders: ["projects/alpha"]
    });
  });

  it("coalesces public rename event chains into one confirmed move", () => {
    const first = mergePendingPublicMove([], "notes/a.md", "notes/b.md");
    expect(first).toEqual([{ from: "notes/a.md", to: "notes/b.md" }]);
    expect(mergePendingPublicMove(first, "notes/b.md", "archive/a.md"))
      .toEqual([{ from: "notes/a.md", to: "archive/a.md" }]);
    expect(mergePendingPublicMove(first, "notes/b.md", "notes/a.md")).toEqual([]);
  });

  it("expands folder descendants before applying the public-deletion threshold", () => {
    expect(classifyPublicFolderDeletionPaths([
      "projects/alpha/a.md",
      "projects/alpha/b.md",
      "projects/alpha/c.md",
      "projects/alpha/d.md",
      "assets/tc-sha256-deadbeef.png",
      "私人笔记/draft.md",
      ".obsidian/plugins/personal/main.js",
      ".obsidian/plugins/dataview/main.js"
    ], ".obsidian", ["dataview"])).toEqual({
      managedPaths: [
        ".obsidian/plugins/dataview/main.js",
        "projects/alpha/a.md",
        "projects/alpha/b.md",
        "projects/alpha/c.md",
        "projects/alpha/d.md"
      ],
      assetPaths: ["assets/tc-sha256-deadbeef.png"]
    });
  });

  it("does not queue private Vault events while private synchronization is disabled", () => {
    expect(shouldTrackPrivateSyncEvent(settings({ privateSyncEnabled: false }))).toBe(false);
    expect(shouldTrackPrivateSyncEvent(settings({ privateSyncEnabled: true }))).toBe(true);
  });

  it("uses WebDAV ETags for conditional private-index creation", async () => {
    const requests: Array<{ method?: string; headers: import("node:http").IncomingHttpHeaders }> = [];
    const server = createServer((request, response) => {
      requests.push({ method: request.method, headers: request.headers });
      if (request.method === "MKCOL") { response.writeHead(405); response.end(); return; }
      if (request.method === "GET") { response.writeHead(404); response.end(); return; }
      if (request.method === "PUT") { response.writeHead(201, { etag: '"created"' }); response.end(); return; }
      response.writeHead(405); response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Unable to resolve WebDAV test server port");
    try {
      const remote = createPrivateRemote(settings({
        privateSyncProvider: "webdav",
        privateWebdavUrl: `http://127.0.0.1:${address.port}/private/`
      }), logger);
      await remote.initialize();
      const index = await remote.readIndex();
      expect(index).toEqual({ data: undefined, version: undefined });
      await expect(remote.writeIndex(encode("{}"), index.version)).resolves.toBe("written");
      const put = requests.find((request) => request.method === "PUT");
      expect(put?.headers["if-none-match"]).toBe("*");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("rejects a WebDAV weak ETag before attempting an unsafe conditional write", async () => {
    let putCalls = 0;
    const server = createServer((request, response) => {
      if (request.method === "MKCOL") { response.writeHead(405); response.end(); return; }
      if (request.method === "GET") { response.writeHead(200, { etag: 'W/"weak"' }); response.end("{}\n"); return; }
      if (request.method === "PUT") { putCalls += 1; response.writeHead(204); response.end(); return; }
      response.writeHead(405); response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Unable to resolve WebDAV test server port");
    try {
      const remote = createPrivateRemote(settings({ privateSyncProvider: "webdav", privateWebdavUrl: `http://127.0.0.1:${address.port}/private/` }), logger);
      await expect(remote.readIndex()).rejects.toThrow("弱 ETag");
      expect(putCalls).toBe(0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("streams a large private WebDAV upload without a whole-file request body", async () => {
    let received = 0;
    const server = createServer((request, response) => {
      if (request.method !== "PUT") { response.writeHead(405); response.end(); return; }
      request.on("data", (chunk: Buffer) => { received += chunk.byteLength; });
      request.on("end", () => { response.writeHead(201); response.end(); });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Unable to resolve WebDAV upload test server port");
    try {
      const remote = createPrivateRemote(settings({ privateSyncProvider: "webdav", privateWebdavUrl: `http://127.0.0.1:${address.port}/private/` }), logger);
      const data = new Uint8Array(6 * 1024 * 1024 + 31).fill(19);
      const hash = await sha256Hex(data);
      const sourceChunks: number[] = [];
      await remote.writeFromChunks!("oldeng-team-core-private/v1/files/large", hash, data.byteLength, "application/octet-stream", async (onChunk) => {
        const first = data.subarray(0, 6 * 1024 * 1024);
        const second = data.subarray(first.byteLength);
        sourceChunks.push(first.byteLength, second.byteLength);
        await onChunk(first.buffer.slice(first.byteOffset, first.byteOffset + first.byteLength), 0, data.byteLength);
        await onChunk(second.buffer.slice(second.byteOffset, second.byteOffset + second.byteLength), first.byteLength, data.byteLength);
      });
      expect(sourceChunks).toEqual([6 * 1024 * 1024, 31]);
      expect(received).toBe(data.byteLength);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }, 15_000);

  it("rejects an early WebDAV success response before a private source is fully verified", async () => {
    const originalFetch = window.fetch;
    const chunks = [new Uint8Array(1024).fill(1), new Uint8Array(1024).fill(2), new Uint8Array(1024).fill(3)];
    const data = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
    let cursor = 0;
    for (const chunk of chunks) { data.set(chunk, cursor); cursor += chunk.byteLength; }
    window.fetch = async (_url, request) => {
      const stream = request?.body as ReadableStream<Uint8Array>;
      await stream.getReader().read();
      return new Response(undefined, { status: 201 });
    };
    try {
      const remote = createPrivateRemote(settings({ privateSyncProvider: "webdav", privateWebdavUrl: "https://webdav.example.test/private/" }), logger);
      await expect(remote.writeFromChunks!("oldeng-team-core-private/v1/files/early", await sha256Hex(data), data.byteLength, "application/octet-stream", async (onChunk) => {
        let offset = 0;
        for (const chunk of chunks) {
          await onChunk(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength), offset, data.byteLength);
          offset += chunk.byteLength;
        }
      })).rejects.toThrow("完整上传前");
    } finally {
      window.fetch = originalFetch;
    }
  });

  it("journals page turns once without scheduling a sync or delaying the existing timer",async()=>{
    const current=settings({autoSync:true,privateSyncEnabled:true});
    const persisted=vi.fn();
    const coordinator=new SyncCoordinator(coordinatorTestApp({} as NodeVault),()=>current,{
      onSnapshot(){},onNotice(){},onRestartRequired(){},onPrivateSyncState:persisted
    },logger);
    const file={path:"私人笔记/阅读记录.md",stat:{size:123}} as TFile;
    const scheduled=vi.spyOn(coordinator as unknown as {scheduleSync():void},"scheduleSync").mockImplementation(()=>{});
    coordinator.markFileChanged(file,true);
    coordinator.markFileChanged(file,true);
    await (coordinator as unknown as {flushPrivateStatePersistence():Promise<void>}).flushPrivateStatePersistence();
    expect(persisted).toHaveBeenCalledTimes(1);
    expect(current.privateSyncState.pendingPaths).toEqual(["阅读记录.md"]);
    expect(scheduled).not.toHaveBeenCalled();
    coordinator.markFileChanged(file);
    expect(scheduled).toHaveBeenCalledOnce();
  });

  it("recovers after a page turn races publication of a merged book without double counting time",async()=>{
    const root=await mkdtemp(join(tmpdir(),"team-core-reading-race-"));
    try {
      const a=new NodeVault(join(root,"a")), b=new NodeVault(join(root,"b"));
      const remote=new HookedIndexRemote(),sync=new PrivateNotesSynchronizer(settings(),logger,remote);
      const path="私人笔记/book.md";
      const card=(time:number,body="原文")=>encode(`---\ntype: book # metadata\nebook: '[[book.epub]]'\nreading_minutes: ${time}\n---\n${body}`);
      await a.write(path,card(1));
      const first=await sync.sync(a,{version:1,entries:{}});
      const second=await sync.sync(b,{version:1,entries:{}});
      await a.write(path,card(2,"改过的正文"));
      await sync.sync(a,first.state,undefined,true);
      await b.write(path,card(3));
      remote.onBeforeIndexWrite=()=>b.write(path,card(4));
      await expect(sync.sync(b,second.state,undefined,true)).rejects.toThrow(/期间已被修改/);
      expect(await b.read(path)).toEqual(card(4));
      remote.onBeforeIndexWrite=undefined;
      const retried=await sync.sync(b,second.state,undefined,true);
      expect(await b.read(path)).toEqual(card(4,"改过的正文"));
      expect((await sync.sync(b,retried.state,undefined,true)).uploaded).toBe(0);
    } finally {await rm(root,{recursive:true,force:true});}
  });

  it("finishes an interrupted board replacement from verified staging after restart",async()=>{
    const root=await mkdtemp(join(tmpdir(),"team-core-layout-restart-"));
    try {
      const a=new NodeVault(join(root,"a")), b=new NodeVault(join(root,"b"));
      const remote=new MemoryPrivateRemote(),sync=new PrivateNotesSynchronizer(settings(),logger,remote);
      const path="私人笔记/board.md";
      const layout=(width:number,mode:string)=>encode(`---\nkanban-plugin: board\n---\n## A\n%% kanban:settings\n\`\`\`\n${JSON.stringify({"lane-widths":{A:width},"team-core-open-mode":mode})}\n\`\`\`\n%%\n`);
      await a.write(path,layout(240,"kanban"));
      const first=await sync.sync(a,{version:1,entries:{}});
      const second=await sync.sync(b,{version:1,entries:{}});
      await a.write(path,layout(320,"kanban"));
      await sync.sync(a,first.state,undefined,true);
      await b.write(path,layout(240,"markdown"));
      const rename=b.rename.bind(b);
      b.rename=async(from,to)=>{
        if (to===path) throw new Error("device unavailable");
        await rename(from,to);
      };
      await expect(sync.sync(b,second.state,undefined,true)).rejects.toThrow(/回滚未完成/);
      expect(await b.exists("private-sync-transaction.json")).toBe(true);
      const restarted=new NodeVault(join(root,"b"));
      await new PrivateNotesSynchronizer(settings(),logger,remote).sync(restarted,second.state,undefined,true);
      expect(await restarted.read(path)).toEqual(layout(320,"markdown"));
      expect(await restarted.exists("private-sync-transaction.json")).toBe(false);
    } finally {await rm(root,{recursive:true,force:true});}
  });

  it("merges book progress and board settings through the private CAS and verified transaction",async()=>{
    const root=await mkdtemp(join(tmpdir(),"team-core-md-"));
    try {
      const a=new NodeVault(join(root,"a")),b=new NodeVault(join(root,"b"));
      const remote=new ConcurrentIndexRemote(), sync=new PrivateNotesSynchronizer(settings(),logger,remote);
      const book="私人笔记/book.md",board="私人笔记/board.md";
      const card=(pos:number,time:number,body="正文")=>`---\ntype: book\nebook: '[[a.pdf]]'\nreading_position: ${pos}\nreading_count: 80\nreading_progress: 0.5\nreading_updated: ${time}\n---\n${body}`;
      const layout=(width:number,color:string)=>`---\nkanban-plugin: board\n---\n## A\n%% kanban:settings\n\`\`\`\n${JSON.stringify({"lane-widths":{A:width},"team-core-lane-colors":[color]})}\n\`\`\`\n%%\n`;
      await a.write(book,encode(card(5,1)));await a.write(board,encode(layout(200,"#112233")));
      const initial=await sync.sync(a,{version:1,entries:{}});
      const other=await sync.sync(b,{version:1,entries:{}});
      await a.write(book,encode(card(6,5,"新正文")));await a.write(board,encode(layout(240,"#112233")));
      const changed=await sync.sync(a,initial.state,undefined,true);
      await b.write(book,encode(card(3,10)));await b.write(board,encode(layout(200,"#445566")));
      remote.injectConcurrentIndex((await remote.readIndex()).data!);
      const merged=await sync.sync(b,other.state,undefined,true);
      expect(merged.uploaded).toBe(2);
      expect(decode(await b.read(book))).toContain("reading_position: 3");
      expect(decode(await b.read(book))).toContain("新正文");
      expect(decode(await b.read(board))).toBe(layout(240,"#445566"));
      await sync.sync(a,changed.state);
      expect(await a.read(book)).toEqual(await b.read(book));
      expect(await a.read(board)).toEqual(await b.read(board));
    } finally {await rm(root,{recursive:true,force:true});}
  });

  it.each([true,false])("keeps both board versions pending across restarts while syncing unrelated files in both directions (ancestor available: %s)",async hasAncestor=>{
    const root=await mkdtemp(join(tmpdir(),"team-core-pending-"));
    try {
      const a=new NodeVault(join(root,"a")),b=new NodeVault(join(root,"b"));
      const remote=new MemoryPrivateRemote(),sync=new PrivateNotesSynchronizer(settings(),logger,remote);
      const file="私人笔记/board.md",board=(s:string)=>encode(`---\nkanban-plugin: board\n---\n## A\n- [ ] ${s}`);
      await a.write(file,board("base"));
      const first=await sync.sync(a,{version:1,entries:{}}),second=await sync.sync(b,{version:1,entries:{}});
      await a.write(file,board("remote"));await a.write("私人笔记/from-a.md",encode("A"));
      const changed=await sync.sync(a,first.state,undefined,true);
      if (!hasAncestor) await remote.remove(first.state.entries["board.md"].objectKey!);
      await b.write(file,board("local"));await b.write("私人笔记/from-b.md",encode("B"));
      const held=await sync.sync(b,second.state,undefined,true);
      expect(held).toMatchObject({preservedLocal:1,conflictsResolved:0,uploaded:1,downloaded:1});
      expect(held.state.entries["board.md"]).toEqual(second.state.entries["board.md"]);
      const restart=await new PrivateNotesSynchronizer(settings(),logger,remote).sync(b,held.state);
      expect(restart.state.pendingPaths).toEqual(["board.md"]);
      expect(await b.read(file)).toEqual(board("local"));
      await sync.sync(a,changed.state);
      expect(await a.read(file)).toEqual(board("remote"));
      expect(decode(await a.read("私人笔记/from-b.md"))).toBe("B");
      expect(decode(await b.read("私人笔记/from-a.md"))).toBe("A");
      await b.write(file,board("remote"));
      expect((await sync.sync(b,restart.state)).state.pendingPaths).toEqual([]);
    } finally {await rm(root,{recursive:true,force:true});}
  });

  it("falls back to normal conflict handling for large and non-UTF8 Markdown",async()=>{
    const root=await mkdtemp(join(tmpdir(),"team-core-plain-md-"));
    try {
      const a=new NodeVault(join(root,"a")),b=new NodeVault(join(root,"b"));
      const remote=new ChunkingPrivateRemote(),sync=new PrivateNotesSynchronizer(settings(),logger,remote);
      const files=["私人笔记/large.md","私人笔记/other.md"];
      for(const path of files)await a.write(path,encode("base"));
      const first=await sync.sync(a,{version:1,entries:{}}),second=await sync.sync(b,{version:1,entries:{}});
      for(const path of files)await a.write(path,encode("remote"));
      await sync.sync(a,first.state,undefined,true);
      await b.write(files[0],new ArrayBuffer(TRANSFER_CHUNK_SIZE+1));
      await b.write(files[1],new Uint8Array([255,254,128]).buffer);
      const result=await sync.sync(b,second.state,undefined,true);
      expect(result.conflictsResolved).toBe(2);
      expect(result.uploaded+result.downloaded).toBe(2);
      expect(result.state.pendingPaths).toEqual([]);
    } finally {await rm(root,{recursive:true,force:true});}
  });

  it.each([true,false])("does not revive a deleted book or silently discard edited text (only reading: %s)",async onlyReading=>{
    const root=await mkdtemp(join(tmpdir(),"team-core-delete-book-"));
    try {
      const a=new NodeVault(join(root,"a")),b=new NodeVault(join(root,"b"));
      const remote=new MemoryPrivateRemote(), sync=new PrivateNotesSynchronizer(settings(),logger,remote);
      const file="私人笔记/book.md";
      await a.write(file,encode('---\ntype: "book"\ntitle: "标题"\nebook: "[[a.epub]]"\n---\n正文'));
      const initial=await sync.sync(a,{version:1,entries:{}});
      const other=await sync.sync(b,{version:1,entries:{}});
      await a.remove(file);await sync.sync(a,initial.state,undefined,true);
      const local=`---\ntype: book\ntitle: 标题\nebook: "[[a.epub]]"\nreading_minutes: 20\n---\n正文${onlyReading?"":"修改"}`;
      await b.write(file,encode(local));
      const before=await remote.readIndex();
      const imported=await sync.pull(b,other.state);
      expect(imported.state.entries["book.md"]).toEqual(other.state.entries["book.md"]);
      const run=sync.sync(b,imported.state);
      if (onlyReading) {
        expect((await run).deletedLocal).toBe(1);
        expect(await b.exists(file)).toBe(false);
      } else {
        const held=await run;
        expect(held.preservedLocal).toBe(1);
        expect(held.state.pendingPaths).toEqual(["book.md"]);
        expect(held.state.entries["book.md"]).toEqual(other.state.entries["book.md"]);
        expect(decode(await b.read(file))).toBe(local);
      }
      expect(await remote.readIndex()).toEqual(before);
    } finally {await rm(root,{recursive:true,force:true});}
  });

  it("uploads incrementally, downloads to another vault, and propagates deletions", async () => {
    const firstRoot = await mkdtemp(join(tmpdir(), "team-core-private-first-"));
    const secondRoot = await mkdtemp(join(tmpdir(), "team-core-private-second-"));
    try {
      const remote = new HookedIndexRemote();
      const firstVault = new NodeVault(firstRoot);
      const secondVault = new NodeVault(secondRoot);
      const first = new PrivateNotesSynchronizer(settings({ privateSyncEnabled: true }), logger, remote);
      const second = new PrivateNotesSynchronizer(settings({ privateSyncEnabled: true }), logger, remote);

      await firstVault.write("私人笔记/drafts/idea.md", encode("first draft"));
      const firstSync = await first.sync(firstVault, { version: 1, entries: {} });
      expect(firstSync.uploaded).toBe(1);
      expect(firstSync.downloaded).toBe(0);

      const noChange = await first.sync(firstVault, firstSync.state);
      expect(noChange.uploaded).toBe(0);
      expect(noChange.downloaded).toBe(0);

      const secondSync = await second.sync(secondVault, { version: 1, entries: {} });
      expect(secondSync.downloaded).toBe(1);
      expect(decode(await secondVault.read("私人笔记/drafts/idea.md"))).toBe("first draft");

      await firstVault.remove("私人笔记/drafts/idea.md");
      const deleteSync = await first.sync(firstVault, { ...noChange.state, pendingPaths: ["drafts/idea.md"] });
      expect(deleteSync.deletedRemote).toBe(1);
      // Deletion publishes a tombstone. Immutable bytes are retained until a
      // separate, reference-aware garbage collector can safely remove them.
      expect([...remote.objects.keys()].some((key) => key.includes("/files/"))).toBe(true);

      const receiveDelete = await second.sync(secondVault, secondSync.state);
      expect(receiveDelete.deletedLocal).toBe(1);
      expect(await secondVault.exists("私人笔记/drafts/idea.md")).toBe(false);
    } finally {
      await rm(firstRoot, { recursive: true, force: true });
      await rm(secondRoot, { recursive: true, force: true });
    }
  });

  it("does not conditionally rewrite an unchanged private manifest", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-private-noop-index-"));
    try {
      const remote = new CountingIndexRemote();
      const vault = new NodeVault(root);
      await vault.write("私人笔记/idea.md", encode("unchanged"));
      const synchronizer = new PrivateNotesSynchronizer(settings({ privateSyncEnabled: true }), logger, remote);
      const baseline = await synchronizer.sync(vault, { version: 1, entries: {} });
      remote.indexWrites = 0;
      const initialize = vi.spyOn(remote, "initialize");
      await synchronizer.sync(vault, baseline.state);
      expect(remote.indexWrites).toBe(0);
      expect(initialize).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stages a large private download in bounded chunks instead of retaining the batch", async () => {
    const secondRoot = await mkdtemp(join(tmpdir(), "team-core-private-chunk-target-"));
    try {
      const remote = new ChunkingPrivateRemote();
      const data = new Uint8Array(8 * 1024 * 1024 + 17).fill(7);
      const hash = await sha256Hex(data);
      const objectKey = `oldeng-team-core-private/v1/files/${base64UrlEncode("large.bin")}-${hash}`;
      remote.objects.set(objectKey, data.buffer.slice(0));
      remote.objects.set("oldeng-team-core-private/v1/index.json", encode(JSON.stringify({
        version: 1,
        entries: { "large.bin": { sha256: hash, size: data.byteLength, updatedAt: 1, objectKey } }
      })));
      const secondVault = new NodeVault(secondRoot);
      const result = await new PrivateNotesSynchronizer(settings({ privateSyncEnabled: true }), logger, remote).sync(secondVault, { version: 1, entries: {} });
      expect(result.downloaded).toBe(1);
      expect(remote.chunkSizes.length).toBeGreaterThan(1);
      expect(Math.max(...remote.chunkSizes)).toBeLessThanOrEqual(1024 * 1024);
      expect((await secondVault.stat("私人笔记/large.bin"))?.size).toBe(data.byteLength);
    } finally {
      await rm(secondRoot, { recursive: true, force: true });
    }
  });

  it("bounds full and incremental scans, uploads and staged downloads to four small files or one large file", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-private-pool-"));
    try {
      const source = new NodeVault(join(root, "source"));
      const target = new NodeVault(join(root, "target"));
      const remote = new ChunkingPrivateRemote();
      const sync = new PrivateNotesSynchronizer(settings({ privateSyncEnabled: true }), logger, remote);
      const paths = Array.from({ length: 9 }, (_, i) => `${i}.md`);
      const large = new Uint8Array(8 * 1024 * 1024 + 1).fill(7);
      for (const path of paths) await source.write(`私人笔记/${path}`, encode(path));
      for (const path of ["a.pdf", "b.pdf"]) await source.write(`私人笔记/${path}`, large.buffer);

      // Yield one turn inside each operation so overlap is observable without timing thresholds.
      const peak = { scan: 0, stat: 0, upload: 0, download: 0, large: 0 };
      let active = 0;
      let exclusive = false;
      const track = async <T>(kind: keyof typeof peak, run: () => Promise<T>): Promise<T> => {
        expect(exclusive).toBe(false);
        if (kind === "large") {
          expect(active).toBe(0);
          exclusive = true;
        }
        active++;
        peak[kind] = Math.max(peak[kind], active);
        try {
          await new Promise<void>(resolve => setTimeout(resolve, 15));
          return await run();
        } finally {
          active--;
          if (kind === "large") exclusive = false;
        }
      };
      const stat = source.stat.bind(source);
      const chunks = source.readInChunks.bind(source);
      const write = remote.write.bind(remote);
      const read = remote.read.bind(remote);
      const upload = remote.writeFromChunks.bind(remote);
      const download = remote.readInChunks.bind(remote);
      let scanning = true;
      let streaming = false;
      vi.spyOn(source, "stat").mockImplementation(path => scanning ? track("stat", () => stat(path)) : stat(path));
      vi.spyOn(source, "readInChunks").mockImplementation((path, size, sink) => streaming ? chunks(path, size, sink)
        : track(size === large.length ? "large" : "scan", () => chunks(path, size, sink)));
      vi.spyOn(remote, "write").mockImplementation((path, data) => track("upload", () => write(path, data)));
      vi.spyOn(remote, "read").mockImplementation(path => path.endsWith("index.json") || streaming ? read(path) : track("download", () => read(path)));
      vi.spyOn(remote, "writeFromChunks").mockImplementation((...args) => track("large", async () => {
        streaming = true;
        try { await upload(...args); } finally { streaming = false; }
      }));
      vi.spyOn(remote, "readInChunks").mockImplementation((...args) => track("large", async () => {
        streaming = true;
        try { await download(...args); } finally { streaming = false; }
      }));
      const progress: number[] = [];
      const uploaded = await sync.sync(source, { version: 1, entries: {} }, n => progress.push(n));
      expect(uploaded.uploaded).toBe(11);
      expect(progress).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
      expect(peak.stat).toBe(4);
      expect(peak.upload).toBe(4);
      expect(remote.writeFromChunks).toHaveBeenCalledTimes(2);
      scanning = false;
      peak.scan = 0;
      await sync.sync(source, { ...uploaded.state, pendingPaths: Object.keys(uploaded.state.entries) });
      expect(peak.scan).toBe(4);
      const pulled = await sync.pull(target, { version: 1, entries: {} });
      expect(pulled.downloaded).toBe(11);
      expect(peak.download).toBe(4);
      expect(remote.readInChunks).toHaveBeenCalledTimes(2);
      expect(peak.large).toBe(1);
      expect(await sha256Hex(await target.read("私人笔记/b.pdf"))).toBe(await sha256Hex(large.buffer));
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 20000);

  it.each(["upload", "download"])("stops queued %s work, drains active workers and keeps the first failure before CAS", async phase => {
    const root = await mkdtemp(join(tmpdir(), "team-core-private-stop-"));
    try {
      const remote = new MemoryPrivateRemote();
      const sync = new PrivateNotesSynchronizer(settings({ privateSyncEnabled: true }), logger, remote);
      const source = new NodeVault(join(root, "source"));
      const target = new NodeVault(join(root, "target"));
      for (let i = 0; i < 10; i++) await source.write(`私人笔记/${i}.md`, encode(String(i)));
      if (phase === "download") {
        await sync.sync(source, { version: 1, entries: {} });
        await target.write("私人笔记/local.md", encode("unpublished"));
      }
      const vault = phase === "upload" ? source : target;
      const index = vi.spyOn(remote, "writeIndex");
      const write = vi.spyOn(remote, "write");
      const first = new Error("first transfer failed");
      let started = 0, finished = 0;
      let release!: () => void;
      const ready = new Promise<void>(resolve => { release = resolve; });
      const fail = async (): Promise<never> => {
        const id = ++started;
        if (id === 4) release();
        await ready;
        if (id !== 1) await new Promise<void>(resolve => setImmediate(resolve));
        finished++;
        throw id === 1 ? first : new Error("later failure");
      };
      if (phase === "upload") write.mockImplementation(fail);
      else {
        const read = remote.read.bind(remote);
        vi.spyOn(remote, "read").mockImplementation(path => path.endsWith("index.json") ? read(path) : fail());
      }
      await expect(sync.sync(vault, { version: 1, entries: {} })).rejects.toBe(first);
      expect(started).toBe(4);
      expect(finished).toBe(4);
      expect(index).not.toHaveBeenCalled();
      expect(await vault.exists("private-sync-transaction.json")).toBe(false);
      if (phase === "download") {
        expect(write).not.toHaveBeenCalled();
        expect(await target.exists("私人笔记/0.md")).toBe(false);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("streams over desktop HTTP/1.1 and withholds the final chunk on a hash mismatch or early response", async () => {
    const completed: string[] = [];
    const server = createServer((req, res) => {
      if (req.url?.endsWith("/early")) { res.writeHead(201).end(); return; }
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        completed.push(`${req.headers["content-length"]}:${Buffer.concat(chunks).toString()}`);
        res.writeHead(201).end();
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const previous = Platform.isDesktop;
    try {
      Object.assign(Platform, { isDesktop: true });
      let earlyReply!: () => void;
      const replied = new Promise<void>(resolve => { earlyReply = resolve; });
      vi.stubGlobal("require", (id: string) => {
        expect(id).toBe("http");
        return { request(url: string, options: desktopHttp.RequestOptions) {
          const req = desktopHttp.request(url, options);
          if (url.endsWith("/early")) req.once("response", earlyReply);
          return req;
        } };
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test port");
      const remote = createPrivateRemote(settings({ privateSyncProvider: "webdav", privateWebdavUrl: `http://127.0.0.1:${address.port}/` }), logger);
      const hash = await sha256Hex("abcdef");
      const upload = (name: string, last: string) => remote.writeFromChunks!(`files/${name}`, hash, 6, "text/plain", async onChunk => {
        await onChunk(encode("abc"), 0, 6);
        if (name === "early") await replied;
        await onChunk(encode(last), 3, 6);
      });
      await upload("valid", "def");
      await expect(upload("changed", "xyz")).rejects.toThrow(/已被修改/);
      await expect(upload("early", "def")).rejects.toThrow(/完整上传前|上传连接已关闭|socket hang up/);
      expect(completed).toEqual(["6:abcdef"]);
    } finally {
      Object.assign(Platform, { isDesktop: previous });
      vi.unstubAllGlobals();
      server.close();
    }
  });

  it("uploads a large private local file through bounded chunks", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-private-large-upload-"));
    try {
      const remote = new MemoryPrivateRemote();
      const vault = new NodeVault(root);
      const data = new Uint8Array(8 * 1024 * 1024 + 1).fill(3);
      await vault.write("私人笔记/large.bin", data.buffer);
      const result = await new PrivateNotesSynchronizer(settings({ privateSyncEnabled: true }), logger, remote).sync(vault, { version: 1, entries: {} });
      expect(result.uploaded).toBe(1);
      const entry = result.state.entries["large.bin"];
      expect(entry?.objectKey).toBeTruthy();
      expect(remote.objects.get(entry!.objectKey!)?.byteLength).toBe(data.byteLength);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("restores one private file to its last synchronized baseline without touching another pending file", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-private-single-revert-"));
    try {
      const remote = new MemoryPrivateRemote();
      const vault = new NodeVault(root);
      const synchronizer = new PrivateNotesSynchronizer(settings({ privateSyncEnabled: true }), logger, remote);
      await vault.write("私人笔记/restore.md", encode("baseline"));
      await expect(synchronizer.restoreBaselinePath(vault, { version: 1, entries: {} }, "restore.md")).rejects.toThrow(/尚未建立/);
      expect(decode(await vault.read("私人笔记/restore.md"))).toBe("baseline");
      await vault.write("私人笔记/keep.md", encode("baseline keep"));
      const baseline = (await synchronizer.sync(vault, { version: 1, entries: {} })).state;
      await vault.write("私人笔记/restore.md", encode("local change"));
      await vault.write("私人笔记/keep.md", encode("keep local change"));
      await synchronizer.restoreBaselinePath(vault, baseline, "restore.md");
      expect(decode(await vault.read("私人笔记/restore.md"))).toBe("baseline");
      expect(decode(await vault.read("私人笔记/keep.md"))).toBe("keep local change");
      await vault.write("私人笔记/new.md", encode("new file"));
      await expect(synchronizer.restoreBaselinePath(vault, baseline, "new.md")).resolves.toBe("removed");
      expect(await vault.exists("私人笔记/new.md")).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("replans after an index compare-and-swap conflict without dropping another device's file", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-private-cas-"));
    try {
      const remote = new ConcurrentIndexRemote();
      const remoteData = encode("from device A");
      const remoteHash = await sha256Hex(remoteData);
      const remoteKey = `oldeng-team-core-private/v1/files/${base64UrlEncode("a.md")}-${remoteHash}`;
      remote.objects.set(remoteKey, remoteData);
      remote.injectConcurrentIndex(encode(JSON.stringify({
        version: 1,
        entries: { "a.md": { sha256: remoteHash, size: remoteData.byteLength, updatedAt: Date.now(), objectKey: remoteKey } }
      })));

      const vault = new NodeVault(root);
      await vault.write("私人笔记/b.md", encode("from device B"));
      const result = await new PrivateNotesSynchronizer(settings({ privateSyncEnabled: true }), logger, remote).sync(vault, { version: 1, entries: {} });
      expect(result.uploaded).toBe(1);
      expect(decode(await vault.read("私人笔记/a.md"))).toBe("from device A");
      const index = JSON.parse(decode(remote.objects.get("oldeng-team-core-private/v1/index.json")!)) as { entries: Record<string, unknown> };
      expect(index.entries).toHaveProperty("a.md");
      expect(index.entries).toHaveProperty("b.md");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not let a failed CAS attempt turn its own download into a newer local edit", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-private-cas-local-effects-"));
    try {
      const remote = new ConcurrentIndexRemote();
      const firstData = encode("remote revision one");
      const secondData = encode("remote revision two");
      const firstHash = await sha256Hex(firstData);
      const secondHash = await sha256Hex(secondData);
      const firstKey = `oldeng-team-core-private/v1/files/${base64UrlEncode("a.md")}-${firstHash}`;
      const secondKey = `oldeng-team-core-private/v1/files/${base64UrlEncode("a.md")}-${secondHash}`;
      remote.objects.set(firstKey, firstData);
      remote.objects.set(secondKey, secondData);
      remote.objects.set("oldeng-team-core-private/v1/index.json", encode(JSON.stringify({
        version: 1,
        entries: { "a.md": { sha256: firstHash, size: firstData.byteLength, updatedAt: 1, objectKey: firstKey } }
      })));
      remote.injectConcurrentIndex(encode(JSON.stringify({
        version: 1,
        entries: { "a.md": { sha256: secondHash, size: secondData.byteLength, updatedAt: Date.now() + 60_000, objectKey: secondKey } }
      })));

      const vault = new NodeVault(root);
      await vault.write("私人笔记/local.md", encode("local update that forces CAS"));
      await new PrivateNotesSynchronizer(settings({ privateSyncEnabled: true }), logger, remote).sync(vault, { version: 1, entries: {} });

      expect(decode(await vault.read("私人笔记/a.md"))).toBe("remote revision two");
      const index = JSON.parse(decode(remote.objects.get("oldeng-team-core-private/v1/index.json")!)) as { entries: Record<string, { sha256: string }> };
      expect(index.entries["a.md"].sha256).toBe(secondHash);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not overwrite a private note edited after index CAS but before local materialization", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-private-local-race-"));
    try {
      const remote = new HookedIndexRemote();
      const remoteData = encode("remote revision");
      const remoteHash = await sha256Hex(remoteData);
      const remoteKey = `oldeng-team-core-private/v1/files/${base64UrlEncode("race.md")}-${remoteHash}`;
      remote.objects.set(remoteKey, remoteData);
      remote.objects.set("oldeng-team-core-private/v1/index.json", encode(JSON.stringify({
        version: 1,
        entries: { "race.md": { sha256: remoteHash, size: remoteData.byteLength, updatedAt: 1, objectKey: remoteKey } }
      })));
      const vault = new NodeVault(root);
      await vault.write("私人笔记/local.md", encode("local update that forces CAS"));
      remote.onBeforeIndexWrite = () => vault.write("私人笔记/race.md", encode("user edit after commit"));
      await expect(new PrivateNotesSynchronizer(settings({ privateSyncEnabled: true }), logger, remote).sync(
        vault,
        { version: 1, entries: {} }
      )).rejects.toThrow("同步期间已被修改");
      expect(decode(await vault.read("私人笔记/race.md"))).toBe("user edit after commit");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("pulls remote private notes without uploading local-only files", async () => {
    const firstRoot = await mkdtemp(join(tmpdir(), "team-core-private-pull-first-"));
    const secondRoot = await mkdtemp(join(tmpdir(), "team-core-private-pull-second-"));
    try {
      const remote = new MemoryPrivateRemote();
      const firstVault = new NodeVault(firstRoot);
      await firstVault.write("私人笔记/remote.md", encode("remote note"));
      await new PrivateNotesSynchronizer(settings({ privateSyncEnabled: true }), logger, remote).sync(firstVault, { version: 1, entries: {} });

      const secondVault = new NodeVault(secondRoot);
      await secondVault.write("私人笔记/local-only.md", encode("local note"));
      const result = await new PrivateNotesSynchronizer(settings({ privateSyncEnabled: true }), logger, remote).pull(secondVault, { version: 1, entries: {} });

      expect(result.uploaded).toBe(0);
      expect(decode(await secondVault.read("私人笔记/remote.md"))).toBe("remote note");
      expect(await secondVault.exists("私人笔记/local-only.md")).toBe(true);
      expect(result.preservedLocal).toBe(1);
      expect(result.state.pendingPaths).toEqual(["local-only.md"]);
      const index = JSON.parse(decode(remote.objects.get("oldeng-team-core-private/v1/index.json")!)) as { entries: Record<string, unknown> };
      expect(index.entries).not.toHaveProperty("local-only.md");
    } finally {
      await rm(firstRoot, { recursive: true, force: true });
      await rm(secondRoot, { recursive: true, force: true });
    }
  });

  it("fails closed for one malformed remote entry without changing local or remote state", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-private-malformed-index-"));
    try {
      const remote = new MemoryPrivateRemote();
      const vault = new NodeVault(root);
      await vault.write("私人笔记/local.md", encode("local bytes"));
      remote.objects.set("oldeng-team-core-private/v1/index.json", encode(JSON.stringify({
        version: 1,
        entries: {
          "valid.md": { sha256: "a".repeat(64), size: 1, updatedAt: 1 },
          "broken.md": { sha256: "not-a-hash", size: 1, updatedAt: 1 }
        }
      })));
      await expect(new PrivateNotesSynchronizer(settings({ privateSyncEnabled: true }), logger, remote).sync(vault, { version: 1, entries: {} }))
        .rejects.toThrow("broken.md");
      expect(decode(await vault.read("私人笔记/local.md"))).toBe("local bytes");
      expect(decode(remote.objects.get("oldeng-team-core-private/v1/index.json")!)).toContain("broken.md");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("hashes only event-journaled private files during an ordinary incremental sync", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-private-incremental-"));
    try {
      const remote = new MemoryPrivateRemote();
      const initialVault = new NodeVault(root);
      await initialVault.write("私人笔记/changed.md", encode("before"));
      await initialVault.write("私人笔记/unrelated.md", encode("do not read"));
      const synchronizer = new PrivateNotesSynchronizer(settings({ privateSyncEnabled: true }), logger, remote);
      const baseline = await synchronizer.sync(initialVault, { version: 1, entries: {} });
      const vault = new CountingVault(root);
      await vault.write("私人笔记/changed.md", encode("after"));
      vault.reads.length = 0;
      const result = await synchronizer.sync(vault, { ...baseline.state, pendingPaths: ["changed.md"] });
      expect(result.uploaded).toBe(1);
      expect(vault.reads.filter((path) => path.startsWith("私人笔记/")).every((path) => path === "私人笔记/changed.md")).toBe(true);
      expect(vault.reads.filter((path) => path.startsWith("私人笔记/")).length).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("retains locally changed matching paths during normal import and only overwrites in reset mode", async () => {
    const firstRoot = await mkdtemp(join(tmpdir(), "team-core-private-safe-pull-first-"));
    const secondRoot = await mkdtemp(join(tmpdir(), "team-core-private-safe-pull-second-"));
    try {
      const remote = new MemoryPrivateRemote();
      const firstVault = new NodeVault(firstRoot);
      await firstVault.write("私人笔记/shared.md", encode("remote version"));
      const remoteState = (await new PrivateNotesSynchronizer(settings({ privateSyncEnabled: true }), logger, remote)
        .sync(firstVault, { version: 1, entries: {} })).state;

      const secondVault = new NodeVault(secondRoot);
      await secondVault.write("私人笔记/shared.md", encode("local unsynced version"));
      const synchronizer = new PrivateNotesSynchronizer(settings({ privateSyncEnabled: true }), logger, remote);
      const safePull = await synchronizer.pull(secondVault, remoteState);
      expect(safePull.downloaded).toBe(0);
      expect(safePull.preservedLocal).toBe(1);
      expect(decode(await secondVault.read("私人笔记/shared.md"))).toBe("local unsynced version");

      const forcedPull = await new PrivateNotesSynchronizer(settings({ privateSyncEnabled: true }), logger, remote, ".config/plugins/team-core/private-sync-transaction.json")
        .pull(secondVault, remoteState, undefined, true);
      expect(forcedPull.downloaded).toBe(1);
      expect(forcedPull.preservedLocal).toBe(0);
      expect(decode(await secondVault.read("私人笔记/shared.md"))).toBe("remote version");
    } finally {
      await rm(firstRoot, { recursive: true, force: true });
      await rm(secondRoot, { recursive: true, force: true });
    }
  });

  it("stops before writing a downloaded file whose bytes do not match the private manifest", async () => {
    const firstRoot = await mkdtemp(join(tmpdir(), "team-core-private-hash-first-"));
    const secondRoot = await mkdtemp(join(tmpdir(), "team-core-private-hash-second-"));
    try {
      const remote = new MemoryPrivateRemote();
      const firstVault = new NodeVault(firstRoot);
      await firstVault.write("私人笔记/idea.md", encode("expected bytes"));
      await new PrivateNotesSynchronizer(settings({ privateSyncEnabled: true }), logger, remote).sync(firstVault, { version: 1, entries: {} });
      const fileKey = [...remote.objects.keys()].find((key) => key.includes("/files/"));
      if (!fileKey) throw new Error("Expected private remote file");
      remote.objects.set(fileKey, encode("tampered bytes"));

      const secondVault = new NodeVault(secondRoot);
      await expect(new PrivateNotesSynchronizer(settings({ privateSyncEnabled: true }), logger, remote).sync(secondVault, { version: 1, entries: {} }))
        .rejects.toThrow("校验失败");
      expect(await secondVault.exists("私人笔记/idea.md")).toBe(false);
    } finally {
      await rm(firstRoot, { recursive: true, force: true });
      await rm(secondRoot, { recursive: true, force: true });
    }
  });

  it("rolls back every private local write when a later transaction operation fails", async () => {
    const firstRoot = await mkdtemp(join(tmpdir(), "team-core-private-transaction-source-"));
    const secondRoot = await mkdtemp(join(tmpdir(), "team-core-private-transaction-target-"));
    try {
      const remote = new MemoryPrivateRemote();
      const firstVault = new NodeVault(firstRoot);
      await firstVault.write("私人笔记/a.md", encode("remote a"));
      await firstVault.write("私人笔记/b.md", encode("remote b"));
      await firstVault.write("私人笔记/c.md", encode("same bytes"));
      await new PrivateNotesSynchronizer(settings({ privateSyncEnabled: true }), logger, remote).sync(firstVault, { version: 1, entries: {} });

      const secondVault = new NodeVault(secondRoot);
      const rename = secondVault.rename.bind(secondVault);
      let failed = false;
      secondVault.rename = async (path: string, newPath: string): Promise<void> => {
        if (newPath === "私人笔记/b.md" && !failed) {
          failed = true;
          // Created by a different writer before the transaction reached c.md.
          await secondVault.write("私人笔记/c.md", encode("same bytes"));
          throw new Error("simulated disk failure");
        }
        await rename(path, newPath);
      };
      await expect(new PrivateNotesSynchronizer(settings({ privateSyncEnabled: true }), logger, remote).sync(secondVault, { version: 1, entries: {} }))
        .rejects.toThrow("simulated disk failure");
      expect(await secondVault.exists("私人笔记/a.md")).toBe(false);
      expect(await secondVault.exists("私人笔记/b.md")).toBe(false);
      expect(decode(await secondVault.read("私人笔记/c.md"))).toBe("same bytes");
      expect(await secondVault.exists("private-sync-transaction.json")).toBe(false);
    } finally {
      await rm(firstRoot, { recursive: true, force: true });
      await rm(secondRoot, { recursive: true, force: true });
    }
  });
});

describe("Git author display mappings", () => {
  it("uses canonical case-insensitive mappings and preserves unmapped names", () => {
    const mappings = parseAuthorDisplayMappings("xuchenrui = 许宸瑞\nWangZhe = 王哲");
    expect(mappings).toEqual({ wangzhe: "王哲", xuchenrui: "许宸瑞" });
    expect(serializeAuthorDisplayMappings(mappings)).toBe("wangzhe = 王哲\nxuchenrui = 许宸瑞");
    const display = new AuthorDisplayService(mappings);
    expect(display.display("XuChenRui")).toBe("许宸瑞");
    expect(display.displayMany(["xuchenrui", "许宸瑞", "unknown"])).toEqual(["许宸瑞", "unknown"]);
  });

  it("rejects malformed and duplicate mapping rows", () => {
    expect(() => parseAuthorDisplayMappings("xuchenrui 许宸瑞")).toThrow("第 1 行");
    expect(() => parseAuthorDisplayMappings("xuchenrui = 许宸瑞\nXuChenRui = 许宸瑞")).toThrow("重复");
  });
});

describe("Git URL normalization", () => {
  it("trims whitespace and trailing slashes before Smart HTTP appends paths", () => {
    expect(normalizeGitUrl("  https://git.example.test/knowledge.git/// ")).toBe("https://git.example.test/knowledge.git");
  });

  it("normalizes isomorphic-git remote discovery into branch and tag maps", () => {
    expect(normalizeRemoteInfo({ heads: { main: "a".repeat(40) }, tags: { v1: "b".repeat(40) }, HEAD: "refs/heads/main" })).toEqual({
      heads: { main: "a".repeat(40) },
      tags: { v1: "b".repeat(40) },
      defaultBranch: "refs/heads/main"
    });
    expect(normalizeRemoteInfo({ refs: { heads: { main: "a".repeat(40) } } }).heads.main).toBe("a".repeat(40));
  });
});

describe("crypto helpers", () => {
  it("produces the standard SHA-256 digest and URL-safe text encoding", async () => {
    expect(await sha256Hex("hello")).toBe("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
    const encoded = base64UrlEncode("团队 / team");
    expect(encoded).not.toMatch(/[+/=]/);
    expect(base64UrlDecode(encoded)).toBe("团队 / team");
  });

  it("copies only the addressed bytes into an owned ArrayBuffer", () => {
    const source = new Uint8Array([1, 2, 3, 4]);
    const copied = copyToArrayBuffer(source.subarray(1, 3));
    source[1] = 9;
    expect([...new Uint8Array(copied)]).toEqual([2, 3]);
  });
});

describe("file author assignments", () => {
  it("stores canonical file-level authors and falls back to Git history", () => {
    const empty = createEmptyFileAuthorRegistry();
    expect(assignedOrHistoricalAuthors(empty, "notes/a.md", ["Git Author"])).toEqual(["Git Author"]);

    const assigned = setFileAuthors(empty, ["notes/b.md", "notes/a.md"], [" Alice ", "Bob", "Alice"]);
    expect(assignedOrHistoricalAuthors(assigned, "notes/a.md", ["Git Author"])).toEqual(["Alice", "Bob"]);
    expect(serializeFileAuthorRegistry(assigned)).toContain('"notes/a.md"');
    expect(Object.keys(parseFileAuthorRegistry(serializeFileAuthorRegistry(assigned)).files)).toEqual(["notes/a.md", "notes/b.md"]);

    const cleared = clearFileAuthors(assigned, ["notes/a.md"]);
    expect(assignedOrHistoricalAuthors(cleared, "notes/a.md", ["Git Author"])).toEqual(["Git Author"]);
    expect(() => validateFileAuthorRegistry({ version: 1, files: { "私人笔记/a.md": ["Alice"] } })).toThrow("路径无效");
    expect(() => validateFileAuthorRegistry({ version: 1, files: { "notes/a.md": [] } })).toThrow("不能为空");
  });

  it("merges independent file assignments and rejects competing edits", () => {
    const base = setFileAuthors(createEmptyFileAuthorRegistry(), ["notes/base.md"], ["Base"]);
    const ours = setFileAuthors(base, ["notes/local.md"], ["Alice"]);
    const theirs = setFileAuthors(base, ["notes/remote.md"], ["Bob"]);
    expect(mergeFileAuthorRegistries(base, ours, theirs)?.files).toEqual({
      "notes/base.md": ["Base"],
      "notes/local.md": ["Alice"],
      "notes/remote.md": ["Bob"]
    });

    const localEdit = setFileAuthors(base, ["notes/base.md"], ["Alice"]);
    const remoteEdit = setFileAuthors(base, ["notes/base.md"], ["Bob"]);
    expect(mergeFileAuthorRegistries(base, localEdit, remoteEdit)).toBeUndefined();
  });

  it("counts assigned document authors before falling back to file history", () => {
    const resolved = new Map<string, readonly string[]>([
      ["notes/manual.md", ["Manual Author"]],
      ["notes/history.md", ["Git Author", "Coauthor", "Git Author"]]
    ]);
    expect(Object.fromEntries(countResolvedDocumentAuthors(resolved))).toEqual({
      "Manual Author": 1,
      "Git Author": 1,
      Coauthor: 1
    });
  });

  it("resolves title and chart authors through one cached service", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-author-service-"));
    try {
      const vault = new NodeVault(root);
      await vault.write(".team/file-authors.json", encode(JSON.stringify({ version: 1, files: { "notes/manual.md": ["Manual Author"] } })));
      const calls: string[] = [];
      const service = new FileAuthorService(vault, {
        exists: async () => true,
        fileAuthors: async (path) => { calls.push(path); return ["Git Author"]; }
      });
      expect(await service.getAuthors("notes/manual.md")).toEqual(["Manual Author"]);
      expect(await service.getAuthors("notes/history.md")).toEqual(["Git Author"]);
      expect(await service.getAuthors("notes/history.md")).toEqual(["Git Author"]);
      expect(calls).toEqual(["notes/history.md"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses one full-history index for chart authors while preserving manual assignments", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-author-index-"));
    try {
      const vault = new NodeVault(root);
      await vault.write(".team/file-authors.json", encode(JSON.stringify({ version: 1, files: { "notes/manual.md": ["Manual Author"] } })));
      let indexCalls = 0;
      const service = new FileAuthorService(vault, {
        exists: async () => true,
        fileAuthors: async () => { throw new Error("per-file lookup should not run"); },
        fileAuthorsIndex: async () => {
          indexCalls += 1;
          return new Map([["notes/history.md", ["Git Author", "Coauthor"]]]);
        }
      });
      const counts = await service.getDocumentAuthorCounts(["notes/manual.md", "notes/history.md"]);
      expect(Object.fromEntries(counts)).toEqual({ "Manual Author": 1, "Git Author": 1, Coauthor: 1 });
      expect(indexCalls).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reuses an existing hidden team directory when saving assignments", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-file-authors-"));
    try {
      const vault = new NodeVault(root);
      await vault.mkdir(".team");
      const originalMkdir = vault.mkdir.bind(vault);
      let mkdirCalls = 0;
      vault.mkdir = async (path: string): Promise<void> => {
        mkdirCalls += 1;
        if (await vault.exists(path)) throw new Error("Folder already exists");
        await originalMkdir(path);
      };
      const registry = setFileAuthors(createEmptyFileAuthorRegistry(), ["notes/a.md"], ["Alice"]);
      await writeFileAuthorRegistry(vault, registry);
      expect(mkdirCalls).toBe(0);
      expect(parseFileAuthorRegistry(decode(await vault.read(".team/file-authors.json")))).toEqual(registry);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("manifest and vault path rules", () => {
  it("adds assets to Obsidian excluded-file filters without replacing existing filters", () => {
    let filters: unknown = ["*.tmp"];
    const vault = {
      getConfig: (key: string) => key === "userIgnoreFilters" ? filters : undefined,
      setConfig: (key: string, value: unknown) => { if (key === "userIgnoreFilters") filters = value; }
    } as unknown as Vault;
    expect(ensureAssetsExcluded(vault)).toBe(true);
    expect(filters).toEqual(["*.tmp", "assets", "私人笔记/assets"]);
    expect(ensureAssetsExcluded(vault)).toBe(false);
    expect(filters).toEqual(["*.tmp", "assets", "私人笔记/assets"]);
  });

  it("recognizes only the root assets folder for explorer hiding", () => {
    expect(isRootAssetsPath("assets")).toBe(true);
    expect(isRootAssetsPath("/assets/")).toBe(true);
    expect(isRootAssetsPath("assets/screenshots/image.png")).toBe(false);
    expect(isRootAssetsPath("notes/assets")).toBe(false);
    expect(isHiddenAssetsFolderPath("assets")).toBe(true);
    expect(isHiddenAssetsFolderPath("私人笔记/assets")).toBe(true);
    expect(isHiddenAssetsFolderPath("私人笔记")).toBe(false);
    expect(isHiddenAssetsFolderPath("notes/assets")).toBe(false);
  });

  it("recognizes pasted image attachment extensions outside assets", () => {
    expect(isImageAttachmentPath("Pasted image.png")).toBe(true);
    expect(isImageAttachmentPath("notes/photo.JPG")).toBe(true);
    expect(isImageAttachmentPath("notes/readme.md")).toBe(false);
    expect(isImageAttachmentPath("assets/photo.png")).toBe(true);
    const hash = "a".repeat(64);
    expect(pastedImageExtension("image", "image/jpeg")).toBe("jpg");
    expect(pastedImageExtension("photo.WEBP", "application/octet-stream")).toBe("webp");
    expect(pastedImageTargetPath(hash, "png", "notes/readme.md")).toBe(`assets/tc-sha256-${hash}.png`);
    expect(pastedImageTargetPath(hash, "png", "私人笔记/readme.md")).toBe(`私人笔记/assets/tc-sha256-${hash}.png`);
  });

  it("prunes ordinary empty folders while preserving local-only roots", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-empty-folders-"));
    try {
      class ConcurrentEditVault extends NodeVault {
        override async rmdir(path: string, recursive = false): Promise<void> {
          if (path === "edited") await this.write("edited/new.md", encode("new"));
          return super.rmdir(path, recursive);
        }
      }
      const vault = new ConcurrentEditVault(root);
      await vault.mkdir("edited");
      await vault.mkdir("gone/nested");
      await vault.mkdir("kept");
      await vault.write("kept/note.md", encode("note"));
      await vault.mkdir("assets");
      await vault.mkdir("私人笔记/empty");
      await vault.mkdir(".obsidian/plugins");
      expect(await pruneEmptyManagedFolders(vault, ".obsidian")).toEqual(["gone", "gone/nested"]);
      expect(await vault.exists("gone")).toBe(false);
      expect(decode(await vault.read("edited/new.md"))).toBe("new");
      expect(await vault.exists("kept")).toBe(true);
      expect(await vault.exists("assets")).toBe(true);
      expect(await vault.exists("私人笔记/empty")).toBe(true);
      expect(await vault.exists(".obsidian/plugins")).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("finds hidden files that must be cleared before a confirmed remote overwrite", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-overwrite-files-"));
    try {
      const vault = new NodeVault(root);
      await vault.write(".team/assets-manifest.json", encode(serializeManifest(createEmptyManifest())));
      await vault.write(".gitignore", encode("assets/\n"));
      await vault.write("assets/hidden.png", encode("asset"));
      await vault.write("notes/readme.md", encode("note"));
      await vault.write(".obsidian/app.json", encode("{}\n"));
      await vault.write("私人笔记/draft.md", encode("draft"));
      await vault.write(".trash/deleted.md", encode("deleted"));
      await vault.write(".git/HEAD", encode("ref: refs/heads/main\n"));

      expect(await listRemoteOverwriteFiles(vault, ".obsidian")).toEqual([
        ".gitignore",
        ".team/assets-manifest.json",
        "assets/hidden.png",
        "notes/readme.md"
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("plans confirmed remote reset by top-level public roots", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-fast-reset-"));
    try {
      const vault = new NodeVault(root);
      await vault.write("assets/nested/large.pdf", encode("asset"));
      await vault.write("notes/readme.md", encode("note"));
      await vault.write(".team/assets-manifest.json", encode("{}"));
      await vault.write(".gitignore", encode("assets/\n"));
      await vault.write(".obsidian/app.json", encode("{}"));
      await vault.write("私人笔记/draft.md", encode("draft"));
      await vault.write(".trash/deleted.md", encode("deleted"));
      await vault.write(".git/HEAD", encode("ref: refs/heads/main\n"));

      await expect(planFastRemoteReset(vault, ".obsidian")).resolves.toEqual({
        files: [".gitignore"],
        directories: [".team", "assets", "notes"],
        hasGitDirectory: true
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("normalizes and serializes asset entries deterministically", () => {
    const manifest = validateManifest({
      version: 1,
      files: {
        "assets\\z.pdf": {
          sha256: "b".repeat(64),
          size: 10,
          mime: "application/pdf",
          uploadedAt: "2026-08-25T00:00:00Z",
          uploadedBy: "alice",
          uploadedFrom: "a".repeat(48)
        },
        "assets/a.png": {
          sha256: "a".repeat(64),
          size: 5,
          mime: "image/png",
          uploadedAt: "2026-08-25T00:00:00Z",
          uploadedBy: "alice"
        }
      }
    });
    expect(Object.keys(manifest.files)).toEqual(["assets/z.pdf", "assets/a.png"]);
    expect(manifest.files["assets/z.pdf"].uploadedFrom).toBe("a".repeat(48));
    const serialized = serializeManifest(manifest);
    expect(serialized.indexOf("assets/a.png")).toBeLessThan(serialized.indexOf("assets/z.pdf"));
    expect(validateManifest(createEmptyManifest())).toEqual(createEmptyManifest());
  });

  it("stores attachment retirement windows in the shared manifest and merges them safely", () => {
    const retired = { sha256: "c".repeat(64), size: 42, markedAt: "2026-09-06T00:00:00.000Z" };
    const legacy = validateManifest({ version: 1, files: {} });
    expect(legacy.retired).toEqual({});

    const ours = validateManifest({ version: 1, files: {}, retired: { [`${retired.sha256}:${retired.size}`]: retired } });
    const theirs = validateManifest({
      version: 1,
      files: {
        "assets/remote.png": {
          sha256: "d".repeat(64),
          size: 5,
          mime: "image/png",
          uploadedAt: "2026-09-06T00:00:00.000Z",
          uploadedBy: "bob"
        }
      }
    });
    const merged = mergeAssetManifests(legacy, ours, theirs);
    expect(merged?.retired).toEqual({ [`${retired.sha256}:${retired.size}`]: retired });

    const revived = validateManifest({
      version: 1,
      files: {
        "assets/revived.pdf": {
          sha256: retired.sha256,
          size: retired.size,
          mime: "application/pdf",
          uploadedAt: "2026-09-07T00:00:00.000Z",
          uploadedBy: "alice"
        }
      },
      retired: { [`${retired.sha256}:${retired.size}`]: retired }
    });
    expect(mergeAssetManifests(ours, revived, ours)?.retired).toEqual({});
  });

  it("rejects non-asset paths and invalid hashes", () => {
    expect(() => validateManifest({ version: 1, files: { "notes/a.md": {} } })).toThrow("not an asset");
    expect(() => validateManifest({ version: 1, files: { "assets/a.bin": { sha256: "x", size: 1, mime: "x", uploadedAt: "2026-01-01", uploadedBy: "a" } } })).toThrow("SHA-256");
  });

  it("semantically merges independent attachment paths and rejects competing changes to one path", () => {
    const entry = (hash: string, uploadedBy: string) => ({
      sha256: hash.repeat(64),
      size: 10,
      mime: "image/png",
      uploadedAt: "2026-08-28T00:00:00.000Z",
      uploadedBy
    });
    const base = createEmptyManifest();
    const ours = validateManifest({ version: 1, files: { "assets/local.png": entry("a", "alice") } });
    const theirs = validateManifest({ version: 1, files: { "assets/remote.png": entry("b", "bob") } });
    expect(mergeAssetManifests(base, ours, theirs)).toEqual(validateManifest({
      version: 1,
      files: { "assets/local.png": entry("a", "alice"), "assets/remote.png": entry("b", "bob") }
    }));

    const remoteSamePath = validateManifest({ version: 1, files: { "assets/local.png": entry("c", "bob") } });
    expect(mergeAssetManifests(base, ours, remoteSamePath)).toBeUndefined();

    const sameContentMetadata = validateManifest({ version: 1, files: { "assets/local.png": { ...entry("a", "bob"), uploadedAt: "2026-08-28T01:00:00.000Z" } } });
    expect(mergeAssetManifests(base, ours, sameContentMetadata)?.files["assets/local.png"]).toEqual(ours.files["assets/local.png"]);
  });

  it("extracts wiki and Markdown attachment references", () => {
    const markdown = [
      "![[assets/diagram.png|width=300]]",
      "![PDF](../assets/guide.pdf#page=2)",
      "[[assets/notes.txt]]",
      "![remote](https://example.test/image.png)"
    ].join("\n");
    expect(collectMarkdownReferences(markdown, "notes/readme.md")).toEqual(["assets/diagram.png", "assets/guide.pdf", "assets/notes.txt"]);
    expect(collectPrivateAttachmentReferences("![[私人笔记/assets/draft.png]]", "notes/readme.md")).toEqual(["私人笔记/assets/draft.png"]);
    expect(collectPrivateAttachmentReferences("![[assets/draft.png]]", "私人笔记/readme.md")).toEqual([]);
    expect(isPrivateAssetPath("私人笔记/assets/draft.png")).toBe(true);
    expect(isPrivateAssetPath("assets/draft.png")).toBe(false);
    expect(normalizeVaultPath("/notes\\../assets//a.png")).toBe("assets/a.png");
    expect(isAssetPath("assets/a.png")).toBe(true);
    expect(isManagedPath("notes/readme.md", ".obsidian")).toBe(true);
    expect(isManagedPath("assets/a.png", ".obsidian")).toBe(false);
    expect(isPrivatePath("私人笔记/秘密.md")).toBe(true);
    expect(isManagedPath("私人笔记/秘密.md", ".obsidian")).toBe(false);
    expect(isPrivatePath("私人笔记")).toBe(true);
    expect(isPrivatePath("私人笔记备份/公开.md")).toBe(false);
    expect(isPrivatePath("Private/legacy.md")).toBe(false);
    expect(isManagedPath("Private/legacy.md", ".obsidian")).toBe(true);
    expect(isPrivatePath("PrivateNotes/visible.md")).toBe(false);
    expect(isConfigPath(".settings/plugins/team-core/data.json", ".settings")).toBe(true);
    expect(isManagedPath(".settings/plugins/team-core/data.json", ".settings")).toBe(false);
    expect(isManagedPath(".settings/plugins/calendar/main.js", ".settings", ["calendar"])).toBe(true);
    expect(isManagedPath(".settings/plugins/dataview/main.js", ".settings", ["calendar"])).toBe(false);
    expect(isManagedPath(".settings/community-plugins.json", ".settings", ["calendar"])).toBe(false);
    expect(isConfigPath(".settings-backup/visible.md", ".settings")).toBe(false);
    expect(isTrashPath(".trash/deleted.md")).toBe(true);
    expect(isManagedPath(".trash/deleted.md", ".obsidian")).toBe(false);
  });

  it("uses the managed gitignore block as the shared plugin whitelist", () => {
    const content = ["notes/*.tmp", "assets/", "私人笔记/"].join("\n") + "\n";
    const updated = updateSharedPluginsInGitignore(content, ".obsidian", ["dataview", "calendar", "dataview"]);
    expect(readSharedPluginIdsFromGitignore(updated, ".obsidian")).toEqual(["calendar", "dataview"]);
    expect(updated).toContain("!.obsidian/plugins/calendar/**");
    expect(updated).toContain("!.obsidian/plugins/dataview/**");
    expect(updated).toContain("notes/*.tmp\n");
    expect(updated).not.toContain("!.obsidian/plugins/team-core/");
    const migrated = updateSharedPluginsInGitignore(".obsidian/\nassets/\n", ".obsidian", ["calendar"]);
    expect(migrated.split("\n")).not.toContain(".obsidian/");
    expect(() => updateSharedPluginsInGitignore(content, ".obsidian", ["../secret"])).toThrow();
    expect(mergeSharedPluginIds(["calendar"], ["calendar", "dataview"], ["calendar", "templater-obsidian"])).toEqual(["calendar", "dataview", "templater-obsidian"]);
    expect(mergeSharedPluginIds(["calendar"], [], ["calendar"])).toEqual([]);
    expect(parseSharedPluginState(serializeSharedPluginState(["calendar"]))).toEqual(["calendar"]);
    expect(() => parseSharedPluginState('{"version":1,"enabled":["calendar",3]}')).toThrow("插件 ID 数组");
    expect(mergeSharedPluginState(["calendar"], ["calendar", "dataview"], ["calendar", "templater-obsidian"])).toBe(serializeSharedPluginState(["calendar", "dataview", "templater-obsidian"]));
  });

  it("applies shared plugin enablement while preserving personal plugins", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-plugin-state-"));
    try {
      const vault = new NodeVault(root);
      await vault.write(".obsidian/community-plugins.json", encode("[\"team-core\", \"personal-plugin\", \"calendar\"]"));
      await applySharedPluginState(vault, ".obsidian", ["calendar", "dataview"], ["dataview"]);
      expect(JSON.parse(decode(await vault.read(".obsidian/community-plugins.json")))).toEqual(["team-core", "personal-plugin", "dataview"]);
      await writeSharedPluginState(vault, ["calendar"]);
      expect(await readSharedPluginState(vault)).toEqual(["calendar"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("tracks S3 attachments and only whitelisted configuration paths", () => {
    expect(shouldTrackVaultEvent("assets/new-image.png", ".obsidian", [])).toBe(true);
    expect(shouldTrackVaultEvent("notes/readme.md", ".obsidian", [])).toBe(true);
    expect(shouldTrackVaultEvent(".obsidian/plugins/calendar/main.js", ".obsidian", ["calendar"])).toBe(true);
    expect(shouldTrackVaultEvent(".obsidian/plugins/dataview/main.js", ".obsidian", ["calendar"])).toBe(false);
    expect(shouldTrackVaultEvent(".obsidian/plugins/team-core/data.json", ".obsidian", ["team-core"])).toBe(false);
    expect(shouldTrackVaultEvent("私人笔记/private.md", ".obsidian", [])).toBe(false);
    expect(shouldTrackVaultEvent(".team/assets-manifest.json", ".obsidian", [])).toBe(false);
    expect(shouldTrackVaultEvent(".team/file-authors.json", ".obsidian", [])).toBe(true);
  });

  it("uses explicit change signals before starting an expensive Git staging scan", () => {
    expect(shouldCommitManagedChanges({ pendingNotes: 0, attachmentsChanged: false, gitignoreChanged: false, sharedPluginStateChanged: false })).toBe(false);
    expect(shouldCommitManagedChanges({ pendingNotes: 1, attachmentsChanged: false, gitignoreChanged: false, sharedPluginStateChanged: false })).toBe(true);
    expect(shouldCommitManagedChanges({ pendingNotes: 0, attachmentsChanged: true, gitignoreChanged: false, sharedPluginStateChanged: false })).toBe(true);
    expect(shouldCommitManagedChanges({ pendingNotes: 0, attachmentsChanged: false, gitignoreChanged: true, sharedPluginStateChanged: false })).toBe(true);
    expect(shouldCommitManagedChanges({ pendingNotes: 0, attachmentsChanged: false, gitignoreChanged: false, sharedPluginStateChanged: true })).toBe(true);
  });

  it("publishes private drafts only when they move into a synchronized public path", () => {
    expect(shouldPublishPrivateDraftRename("私人笔记/draft.md", "notes/draft.md", "md", ".obsidian", [])).toBe(true);
    expect(shouldPublishPrivateDraftRename("私人笔记/draft.md", ".obsidian/plugins/calendar/draft.md", "md", ".obsidian", ["calendar"])).toBe(true);
    expect(shouldPublishPrivateDraftRename("私人笔记/draft.md", ".trash/draft.md", "md", ".obsidian", [])).toBe(false);
    expect(shouldPublishPrivateDraftRename("私人笔记/draft.md", ".obsidian/draft.md", "md", ".obsidian", [])).toBe(false);
    expect(shouldPublishPrivateDraftRename("私人笔记/draft.md", ".obsidian/plugins/personal/draft.md", "md", ".obsidian", [])).toBe(false);
    expect(shouldPublishPrivateDraftRename("私人笔记/draft.md", "notes/draft.txt", "txt", ".obsidian", [])).toBe(false);
  });

  it("consumes one pending generation without dropping later events for the same path", () => {
    const pending = new Set(["notes/a.md", "assets/a.png"]);
    expect([...takePendingPaths(pending)].sort()).toEqual(["assets/a.png", "notes/a.md"]);
    expect(pending.size).toBe(0);
    pending.add("notes/a.md");
    expect([...pending]).toEqual(["notes/a.md"]);
  });

  it("normalizes attachments moved into public note folders without publishing local-only moves", () => {
    expect(shouldNormalizeMovedAttachment("assets/image.png", "notes/image.png", ".obsidian")).toBe(true);
    expect(shouldNormalizeMovedAttachment("私人笔记/assets/image.png", "drafts/image.png", ".obsidian")).toBe(true);
    expect(shouldNormalizeMovedAttachment("assets/image.png", "私人笔记/assets/image.png", ".obsidian")).toBe(false);
    expect(shouldNormalizeMovedAttachment("assets/image.png", ".trash/image.png", ".obsidian")).toBe(false);
    expect(shouldNormalizeMovedAttachment("assets/image.png", ".obsidian/plugins/personal/image.png", ".obsidian")).toBe(false);
  });

  it("uses a distinct SHA-256 attachment prefix and preserves link decorations when renaming", () => {
    const hash = "a".repeat(64);
    const destination = assetPathForHash(hash, "PNG");
    expect(destination).toBe(`assets/tc-sha256-${hash}.png`);
    expect(hashFromAssetPath(destination)).toBe(hash);
    expect(hashFromAssetPath(`assets/${hash}.png`)).toBeUndefined();
    expect(legacyHashFromAssetPath(`assets/${hash}.png`)).toBe(hash);
    expect(legacyHashFromAssetPath(`assets/${hash.toUpperCase()}.png`)).toBe(hash);
    expect(hashFromAssetPath("assets/not-a-hash.png")).toBeUndefined();
    expect(hashFromAssetPath(`assets/tc-sha256-${"a".repeat(63)}.png`)).toBeUndefined();
    expect(hashFromAssetPath(`assets/tc-sha256-${"A".repeat(64)}.png`)).toBeUndefined();
    expect(hashFromAssetPath(`assets/tc-sha256-${hash}.bad extension`)).toBeUndefined();
    expect(hashFromAssetPath(`assets/not-tc-sha256-${hash}.png`)).toBeUndefined();
    expect(legacyHashFromAssetPath(`assets/${hash}.bad extension`)).toBeUndefined();

    const markdown = [
      "![[assets/Pasted image.png|width=400]]",
      "[[../assets/Pasted image.png#page=2|Open PDF]]",
      "![image](../assets/Pasted image.png#page=3)",
      "![other](assets/other.png)"
    ].join("\n");
    expect(rewriteAssetReferences(markdown, "notes/readme.md", "assets/Pasted image.png", destination)).toBe([
      `![[assets/tc-sha256-${hash}.png|width=400]]`,
      `[[../assets/tc-sha256-${hash}.png#page=2|Open PDF]]`,
      `![image](../assets/tc-sha256-${hash}.png#page=3)`,
      "![other](assets/other.png)"
    ].join("\n"));
  });

  it("moves a screenshot only on publication and restores the private annotation path on retraction", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-clip-"));
    try {
      const vault = new NodeVault(root);
      const data = encode("crop bytes");
      const hash = await sha256Hex(data);
      const clip = `私人笔记/读书批注/assets/${hash}.png`;
      const target = assetPathForHash(hash,"png");
      const priv = "私人笔记/读书批注/A.md", pub = "书库/批注/A.md";
      const md = `![[${clip}]]`;
      await vault.write(clip,data);
      expect(isManagedPath(clip,".obsidian")).toBe(false);
      expect(collectPrivateAttachmentReferences(md,pub)).toEqual([clip]);
      const shared = await planPrivateDraftPublication(vault,md,priv,pub,[{path:"私人笔记/读书批注/B.md",content:md}]);
      expect(shared.markdown).toBe(`![[${target}]]`);
      expect(shared.attachments[0]).toMatchObject({sourcePath:clip,targetPath:target,removeSource:false});
      expect(await vault.exists(target)).toBe(false);
      await vault.write(target,data);
      const withdrawn=await planPublicNotePrivatization(vault,shared.markdown,pub,priv,[]);
      expect(withdrawn.markdown).toBe(md);
      expect(withdrawn.attachments[0]).toMatchObject({targetPath:clip,createTarget:false,removeSource:true});
    } finally { await rm(root,{recursive:true,force:true}); }
  });

  it("plans private draft publication without breaking attachments shared by other drafts", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-private-publication-"));
    try {
      const vault = new NodeVault(root);
      const sourcePath = "私人笔记/assets/draft image.png";
      const data = encode("private image bytes");
      await vault.write(sourcePath, data);
      const hash = await sha256Hex(data);
      const targetPath = `assets/tc-sha256-${hash}.png`;
      const markdown = [
        "![[私人笔记/assets/draft image.png|320]]",
        "![draft](私人笔记/assets/draft%20image.png#preview)"
      ].join("\n");

      const shared = await planPrivateDraftPublication(vault, markdown, "私人笔记/draft.md", "notes/draft.md", [{
        path: "私人笔记/other.md",
        content: "![[私人笔记/assets/draft image.png]]"
      }]);
      expect(shared.attachments).toHaveLength(1);
      expect(shared.attachments[0]).toMatchObject({ sourcePath, targetPath, createTarget: true, removeSource: false });
      expect(shared.markdown).toBe([
        `![[../${targetPath}|320]]`,
        `![draft](../${targetPath}#preview)`
      ].join("\n"));

      await vault.write(targetPath, data);
      const lastReference = await planPrivateDraftPublication(vault, markdown, "私人笔记/draft.md", "notes/draft.md", []);
      expect(lastReference.attachments[0]).toMatchObject({ targetPath, createTarget: false, removeSource: true });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("publishes real embeddings without rewriting or transferring Markdown code examples", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-private-publication-code-"));
    try {
      const vault = new NodeVault(root);
      const sourcePath = "私人笔记/assets/draft.png";
      const data = encode("embedded image bytes");
      await vault.write(sourcePath, data);
      const targetPath = assetPathForHash(await sha256Hex(data), "png");
      const lines = [
        "用 `[[` 插入双链。",
        "",
        `![[${sourcePath}|700]] \`![[${sourcePath}|220]]\``,
        `![\`caption\`](${sourcePath}#preview)`,
        "",
        "````md",
        "```",
        "![[私人笔记/assets/fenced-example.png]]",
        "````",
        "",
        "> ~~~md",
        "> ![code](私人笔记/assets/quoted-example.png)",
        "> ~~~",
        "",
        "    ![[私人笔记/assets/indented-example.png]]",
        "",
        "``写法 `示例` ![[私人笔记/assets/span-example.png]]``"
      ];
      const originalPath = "私人笔记/draft.md";
      const publicPath = "notes/draft.md";
      const markdown = lines.join("\r\n");
      expect(collectPrivateAttachmentReferences(markdown, originalPath)).toEqual([sourcePath]);
      const plan = await planPrivateDraftPublication(vault, markdown, originalPath, publicPath, [{
        path: "私人笔记/guide.md",
        content: `演示：\`![[${sourcePath}]]\``
      }]);
      expect(plan.attachments).toHaveLength(1);
      expect(plan.attachments[0]).toMatchObject({ sourcePath, targetPath, createTarget: true, removeSource: true });
      lines[2] = `![[../${targetPath}|700]] \`![[${sourcePath}|220]]\``;
      lines[3] = `![\`caption\`](../${targetPath}#preview)`;
      expect(plan.markdown).toBe(lines.join("\r\n"));
      expect(collectMarkdownReferences(plan.markdown, publicPath)).toEqual([targetPath]);
      expect(collectPrivateAttachmentReferences(plan.markdown, publicPath)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses to publish a draft whose private attachment is missing", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-private-publication-missing-"));
    try {
      const vault = new NodeVault(root);
      await vault.mkdir("");
      await expect(planPrivateDraftPublication(
        vault,
        "![[私人笔记/assets/missing.pdf]]",
        "私人笔记/draft.md",
        "draft.md",
        []
      )).rejects.toThrow("私人附件不存在");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("plans public note privatization without breaking attachments shared by public notes", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-note-privatization-"));
    try {
      const vault = new NodeVault(root);
      const data = encode("public attachment bytes");
      const hash = await sha256Hex(data);
      const sourcePath = `assets/tc-sha256-${hash}.pdf`;
      const targetPath = `私人笔记/assets/tc-sha256-${hash}.pdf`;
      await vault.write(sourcePath, data);
      const markdown = `![document](../${sourcePath}#page=2)`;

      const shared = await planPublicNotePrivatization(vault, markdown, "notes/public.md", "私人笔记/public.md", [{
        path: "notes/other.md",
        content: `![[${sourcePath}|Open]]`
      }]);
      expect(shared.attachments).toHaveLength(1);
      expect(shared.attachments[0]).toMatchObject({ sourcePath, targetPath, createTarget: true, removeSource: false });
      expect(shared.markdown).toBe(`![document](${targetPath}#page=2)`);

      const privateReference = await planPublicNotePrivatization(vault, markdown, "notes/public.md", "私人笔记/public.md", [{
        path: "私人笔记/draft.md",
        content: `![[${sourcePath}|Draft attachment]]`
      }]);
      expect(privateReference.attachments[0]).toMatchObject({ sourcePath, removeSource: false });

      await vault.write(targetPath, data);
      const lastReference = await planPublicNotePrivatization(vault, markdown, "notes/public.md", "私人笔记/public.md", []);
      expect(lastReference.attachments[0]).toMatchObject({ sourcePath, targetPath, createTarget: false, removeSource: true });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("S3 transport", () => {
  it("refuses a single-part upload if the signed content differs from the attachment hash", async () => {
    const methods: string[] = [];
    const server = createServer((request, response) => {
      methods.push(request.method!);
      response.writeHead(404).end();
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test port");
      const store = new S3Transport(settings({ s3Endpoint: `http://127.0.0.1:${address.port}` }), logger);
      await expect(store.ensureUploaded(await sha256Hex("before"), encode("edited"), "text/plain")).rejects.toThrow("changed before upload");
      expect(methods).toEqual(["HEAD"]);
    } finally { server.close(); }
  });

  it("deletes only direct SHA-256 objects even when a private store is nested under the public prefix", async () => {
    const valid = `vault/sha256/${"a".repeat(64)}`;
    const other = ["vault/sha256/oldeng-team-core-private/v1/index.json", `${valid}/extra`, "vault/sha256/other.txt", `other/${valid}`];
    const deleted: string[] = [];
    const server = createServer((req, res) => {
      if (req.method === "DELETE") { deleted.push(req.url!); res.writeHead(204).end(); return; }
      res.end(`<ListBucketResult>${[valid, ...other].map(key => `<Contents><Key>${key}</Key></Contents>`).join("")}</ListBucketResult>`);
    });
    try {
      vi.stubGlobal("DOMParser", DOMParser);
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test port");
      const store = new S3Transport(settings({ s3Endpoint: `http://127.0.0.1:${address.port}` }), logger);
      const keys = await store.listManagedObjects();
      expect(keys).toEqual([valid]);
      await expect(store.deleteManagedObjects([valid, ...other])).rejects.toThrow(/non-attachment/);
      expect(deleted).toEqual([]);
      await store.deleteManagedObjects(keys);
      expect(deleted).toEqual([`/team-kb/${valid}`]);
    } finally { server.close(); vi.unstubAllGlobals(); }
  });

  it("signs S3 index conditions and preserves the returned ETag", async () => {
    const requests: Array<{ method?: string; headers: import("node:http").IncomingHttpHeaders }> = [];
    const server = createServer((request, response) => {
      requests.push({ method: request.method, headers: request.headers });
      if (request.method === "GET") {
        response.writeHead(200, { etag: '"index-v1"', "content-type": "application/json" });
        response.end("{}");
        return;
      }
      if (request.method === "PUT") { response.writeHead(200); response.end(); return; }
      response.writeHead(405); response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Unable to resolve S3 test server port");
    try {
      const transport = new S3Transport(settings({ s3Endpoint: `http://127.0.0.1:${address.port}` }), logger);
      const index = await transport.readObjectWithVersion("oldeng-team-core-private/v1/index.json");
      expect(index.version).toBe('"index-v1"');
      const get = requests.find((request) => request.method === "GET");
      expect(get?.headers["cache-control"]).toBe("no-cache, no-store");
      expect(get?.headers.pragma).toBe("no-cache");
      expect(get?.headers.authorization).not.toMatch(/SignedHeaders=[^,]*(?:cache-control|pragma)/);
      await expect(transport.writeObjectIfUnchanged("oldeng-team-core-private/v1/index.json", encode("{}"), "application/json", index.version)).resolves.toBe("written");
      const put = requests.find((request) => request.method === "PUT");
      expect(put?.headers["if-match"]).toBe('"index-v1"');
      expect(put?.headers.authorization).toMatch(/SignedHeaders=[^,]*if-match/);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("downloads ranged chunks with incremental verification", async () => {
    const data = new TextEncoder().encode("0123456789abcdefghijklmnopqrstuv");
    const hash = await sha256Hex(data);
    const ranges: string[] = [];
    const authorizationHeaders: string[] = [];
    const server = createServer((request, response) => {
      if (request.method === "HEAD") {
        response.writeHead(200, { "content-length": String(data.byteLength) });
        response.end();
        return;
      }
      const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? "");
      if (!range) { response.writeHead(416); response.end(); return; }
      authorizationHeaders.push(String(request.headers.authorization ?? ""));
      const start = Number(range[1]);
      const end = Number(range[2]);
      ranges.push(`${start}-${end}`);
      response.writeHead(206, {
        "content-length": String(end - start + 1),
        "content-range": `bytes ${start}-${end}/${data.byteLength}`
      });
      response.end(data.subarray(start, end + 1));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Unable to resolve S3 test server port");
    try {
      const chunks: Uint8Array[] = [];
      const transport = new S3Transport(settings({ s3Endpoint: `http://127.0.0.1:${address.port}` }), logger);
      await transport.downloadInChunks(hash, data.byteLength, async (chunk) => { chunks.push(new Uint8Array(chunk)); }, 8);
      expect(ranges[0]).toBe("0-7");
      expect(ranges.slice(1).sort((a,b) => parseInt(a)-parseInt(b))).toEqual(["8-15", "16-23", "24-31"]);
      expect(authorizationHeaders).toHaveLength(4);
      expect(authorizationHeaders.every((value) => !/SignedHeaders=[^,]*range/.test(value))).toBe(true);
      expect(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))).toEqual(Buffer.from(data));
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("uploads large objects through bounded S3 multipart parts and completes only after hashing the source", async () => {
    const partNumbers: string[] = [];
    const requests: Array<{ method: string | undefined; query: string }> = [];
    let completed = false;
    let sha256Metadata: string | undefined;
    const size = 6 * 1024 * 1024 + 257;
    const data = new Uint8Array(size).fill(11);
    const hash = await sha256Hex(data);
    const server = createServer((request, response) => {
      const address = request.headers.host ?? "127.0.0.1";
      const url = new URL(request.url ?? "/", `http://${address}`);
      requests.push({ method: request.method, query: url.search });
      if (request.method === "HEAD") {
        if (completed) response.writeHead(200, { "content-length": String(size), "x-amz-meta-sha256": sha256Metadata ?? "" });
        else response.writeHead(404);
        response.end();
        return;
      }
      if (request.method === "POST" && url.searchParams.has("uploads")) {
        sha256Metadata = typeof request.headers["x-amz-meta-sha256"] === "string" ? request.headers["x-amz-meta-sha256"] : undefined;
        response.writeHead(200, { "content-type": "application/xml" });
        response.end("<InitiateMultipartUploadResult><UploadId>upload-1</UploadId></InitiateMultipartUploadResult>");
        return;
      }
      if (request.method === "PUT" && url.searchParams.has("partNumber")) {
        partNumbers.push(url.searchParams.get("partNumber") ?? "");
        request.resume();
        request.on("end", () => { response.writeHead(200, { etag: `\"part-${partNumbers[partNumbers.length - 1]}\"` }); response.end(); });
        return;
      }
      if (request.method === "POST" && url.searchParams.has("uploadId")) {
        completed = true;
        request.resume();
        request.on("end", () => { response.writeHead(200); response.end(); });
        return;
      }
      response.writeHead(405); response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Unable to resolve multipart test server port");
    try {
      const transport = new S3Transport(settings({ s3Endpoint: `http://127.0.0.1:${address.port}` }), logger);
      await transport.ensureUploadedFromChunks(hash, size, "application/octet-stream", async (onChunk) => {
        const first = data.subarray(0, 6 * 1024 * 1024);
        const second = data.subarray(first.byteLength);
        await onChunk(first.buffer.slice(first.byteOffset, first.byteOffset + first.byteLength), 0, size);
        await onChunk(second.buffer.slice(second.byteOffset, second.byteOffset + second.byteLength), first.byteLength, size);
      });
      expect(partNumbers).toEqual(["1", "2"]);
      expect(requests.some((request) => request.method === "POST" && request.query.includes("uploads="))).toBe(true);
      expect(requests.some((request) => request.method === "POST" && request.query.includes("uploadId=upload-1"))).toBe(true);
      expect(completed).toBe(true);
      expect(sha256Metadata).toBe(hash);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("aborts a multipart upload when the source changes after planning", async () => {
    let aborted = false;
    const size = 6 * 1024 * 1024;
    const expected = new Uint8Array(size).fill(1);
    const changed = new Uint8Array(size).fill(2);
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
      if (request.method === "HEAD") { response.writeHead(404); response.end(); return; }
      if (request.method === "POST" && url.searchParams.has("uploads")) {
        response.writeHead(200); response.end("<UploadId>upload-2</UploadId>"); return;
      }
      if (request.method === "PUT") { request.resume(); request.on("end", () => { response.writeHead(200, { etag: '"part"' }); response.end(); }); return; }
      if (request.method === "DELETE" && url.searchParams.get("uploadId") === "upload-2") { aborted = true; response.writeHead(204); response.end(); return; }
      response.writeHead(405); response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Unable to resolve multipart abort test server port");
    try {
      const transport = new S3Transport(settings({ s3Endpoint: `http://127.0.0.1:${address.port}` }), logger);
      await expect(transport.ensureUploadedFromChunks(await sha256Hex(expected), size, "application/octet-stream", (onChunk) =>
        onChunk(changed.buffer, 0, size)
      )).rejects.toThrow("changed");
      expect(aborted).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("does not reuse a same-sized S3 object without matching SHA-256 metadata", async () => {
    let initiated = false;
    let completed = false;
    const size = 6 * 1024 * 1024;
    const data = new Uint8Array(size).fill(7);
    const hash = await sha256Hex(data);
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
      if (request.method === "HEAD") {
        response.writeHead(200, completed
          ? { "content-length": String(size), "x-amz-meta-sha256": hash }
          : { "content-length": String(size) });
        response.end();
        return;
      }
      if (request.method === "POST" && url.searchParams.has("uploads")) {
        initiated = true;
        response.writeHead(200); response.end("<UploadId>upload-meta</UploadId>"); return;
      }
      if (request.method === "PUT") { request.resume(); request.on("end", () => { response.writeHead(200, { etag: '"part"' }); response.end(); }); return; }
      if (request.method === "POST" && url.searchParams.get("uploadId") === "upload-meta") {
        completed = true;
        request.resume(); request.on("end", () => { response.writeHead(200); response.end(); }); return;
      }
      response.writeHead(405); response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Unable to resolve S3 metadata test server port");
    try {
      const transport = new S3Transport(settings({ s3Endpoint: `http://127.0.0.1:${address.port}` }), logger);
      await transport.ensureUploadedFromChunks(hash, size, "application/octet-stream", (onChunk) => onChunk(data.buffer, 0, size));
      expect(initiated).toBe(true);
      expect(completed).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("aborts before completion when a source cannot satisfy the S3 multipart part limit", async () => {
    let initiated = false;
    let aborted = false;
    const chunkSize = 8 * 1024 * 1024;
    const size = chunkSize * 10_000 + 1;
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
      if (request.method === "HEAD") { response.writeHead(404); response.end(); return; }
      if (request.method === "POST" && url.searchParams.has("uploads")) {
        initiated = true;
        response.writeHead(200); response.end("<UploadId>upload-limit</UploadId>"); return;
      }
      if (request.method === "DELETE" && url.searchParams.get("uploadId") === "upload-limit") {
        aborted = true;
        response.writeHead(204); response.end(); return;
      }
      response.writeHead(405); response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Unable to resolve S3 part-limit test server port");
    try {
      const transport = new S3Transport(settings({ s3Endpoint: `http://127.0.0.1:${address.port}` }), logger);
      const chunk = new ArrayBuffer(chunkSize);
      await expect(transport.ensureUploadedFromChunks("a".repeat(64), size, "application/octet-stream", (onChunk) => onChunk(chunk, 0, size))).rejects.toThrow("required");
      expect(initiated).toBe(true);
      expect(aborted).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("uses 2 MiB downloads and keeps 8 MiB upload parts", () => {
    expect(TRANSFER_CHUNK_SIZE).toBe(8 * 1024 * 1024);
    expect(S3_DOWNLOAD_CHUNK_SIZE).toBe(2 * 1024 * 1024);
    expect(S3_CHUNKED_DOWNLOAD_THRESHOLD).toBe(S3_DOWNLOAD_CHUNK_SIZE);
  });

  it("uses immutable content-addressed object keys", () => {
    const transport = new S3Transport(settings(), { debug() {}, warn() {}, error() {} });
    expect(transport.enabled()).toBe(true);
    expect(transport.objectKey("A".repeat(64))).toBe("vault/sha256/" + "a".repeat(64));
    expect(transport.objectUrl("A".repeat(64))).toBe("https://s3.example.test/team-kb/vault/sha256/" + "a".repeat(64));
    expect(transport.managedObjectPrefix()).toBe("vault/sha256/");
    expect(() => transport.objectKey("not-a-hash")).toThrow("hash");
  });

  it("does not repeat a bucket already present in a virtual-hosted endpoint", () => {
    const transport = new S3Transport(settings({ s3Endpoint: "https://team-kb.s3.example.test/" }), { debug() {}, warn() {}, error() {} });
    expect(transport.objectUrl("a".repeat(64))).toBe("https://team-kb.s3.example.test/vault/sha256/" + "a".repeat(64));
  });
});

describe("public WebDAV attachment storage", () => {
  it("isolates public and private WebDAV credentials and unknown-range policies on the same server", async () => {
    const calls: string[] = [];
    const server = createServer((req, res) => {
      const area = req.url!.split("/")[1];
      const credentials = Buffer.from((req.headers.authorization ?? "").slice(6), "base64").toString();
      calls.push(`${area} ${req.method} ${credentials}`);
      if (req.method === "HEAD") res.writeHead(200, { "content-length": 3 }).end();
      else res.writeHead(206, { "content-range": "bytes 0-2/*" }).end("abc");
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test port");
      const root = `http://127.0.0.1:${address.port}`;
      const config = settings({
        attachmentStorageProvider: "webdav", attachmentWebdavUrl: `${root}/team`, attachmentWebdavUsername: "公共", attachmentWebdavPassword: "one",
        privateSyncProvider: "webdav", privateWebdavUrl: `${root}/personal`, privateWebdavUsername: "个人", privateWebdavPassword: "two"
      });
      const team = createAttachmentStore(config, logger), personal = createPrivateRemote(config, logger);
      const delivered = vi.fn(async () => {}), rejected = vi.fn(async () => {});
      await Promise.all([
        team.downloadInChunks(await sha256Hex("abc"), 3, delivered),
        expect(personal.readInChunks!("files/test", 3, rejected)).rejects.toThrow("私人笔记分片响应无效")
      ]);
      expect(delivered).toHaveBeenCalledOnce();
      expect(rejected).not.toHaveBeenCalled();
      expect(calls.sort()).toEqual(["personal GET 个人:two", "team GET 公共:one", "team HEAD 公共:one"]);
    } finally { server.close(); }
  });

  it("shares collection setup across concurrent uploads, retries a failed setup and skips it for existing files", async () => {
    const objects = new Set<string>();
    const collections: string[] = [];
    const server = createServer((req, res) => {
      if (req.method === "MKCOL") {
        collections.push(req.url!);
        res.writeHead(collections.length === 1 ? 423 : 201).end();
      } else if (req.method === "HEAD" && objects.has(req.url!)) res.writeHead(200, { "content-length": "1" }).end();
      else if (req.method === "PUT") { objects.add(req.url!); req.resume(); res.writeHead(201).end(); }
      else res.writeHead(404).end();
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test port");
      const config = settings({ attachmentStorageProvider: "webdav", attachmentWebdavUrl: `http://127.0.0.1:${address.port}/` });
      const store = createAttachmentStore(config, logger);
      await expect(store.ensureUploaded(await sha256Hex("a"), encode("a"), "text/plain")).rejects.toThrow("423");
      expect(objects.size).toBe(0);
      await Promise.all(["a", "b", "c", "d"].map(async text => store.ensureUploaded(await sha256Hex(text), encode(text), "text/plain")));
      expect(objects.size).toBe(4);
      await createAttachmentStore(config, logger).ensureUploaded(await sha256Hex("a"), encode("a"), "text/plain");
      expect(collections).toHaveLength(4);
      expect(new Set(collections).size).toBe(3);
    } finally { server.close(); }
  });

  it("requires a matching HEAD length and digest for WebDAV ranges with unknown totals", async () => {
    const data = encode("range");
    let length = data.byteLength + 1;
    const server = createServer((req, res) => {
      if (req.method === "HEAD") res.writeHead(200, { "content-length": length }).end();
      else res.writeHead(206, { "content-range": "bytes 0-4/*" }).end(new Uint8Array(data));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test port");
      const store = createAttachmentStore(settings({ attachmentStorageProvider: "webdav", attachmentWebdavUrl: `http://127.0.0.1:${address.port}/` }), logger);
      const hash = await sha256Hex(data);
      const onChunk = vi.fn(async () => {});
      await expect(store.downloadInChunks(hash, data.byteLength, onChunk)).rejects.toThrow(/分片下载校验失败/);
      expect(onChunk).not.toHaveBeenCalled();
      length = data.byteLength;
      await store.downloadInChunks(hash, length, onChunk);
      expect(onChunk).toHaveBeenCalledExactlyOnceWith(data, 0, length);
      await expect(store.downloadInChunks("a".repeat(64), length, onChunk)).rejects.toThrow(/哈希校验失败/);
    } finally { server.close(); }
  });

  it("stores, retrieves, and clears content-addressed public attachments under its fixed namespace", async () => {
    const objects = new Map<string, Uint8Array>();
    const methods: string[] = [];
    const server = createServer((request, response) => {
      const path = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`).pathname;
      methods.push(`${request.method} ${path}`);
      if (request.method === "MKCOL") { response.writeHead(405); response.end(); return; }
      if (request.method === "HEAD") {
        const data = objects.get(path);
        response.writeHead(data ? 200 : 404, data ? { "content-length": String(data.byteLength) } : undefined);
        response.end();
        return;
      }
      if (request.method === "PUT") {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => { objects.set(path, new Uint8Array(Buffer.concat(chunks))); response.writeHead(201); response.end(); });
        return;
      }
      if (request.method === "GET") {
        const data = objects.get(path);
        if (!data) { response.writeHead(404); response.end(); return; }
        response.writeHead(200, { "content-length": String(data.byteLength) }); response.end(data); return;
      }
      if (request.method === "PROPFIND" && ((path.endsWith("/v1/sha256/") && request.headers.depth === "1") || request.headers.depth === "0")) {
        const entries = [...objects.keys()].filter(key => request.headers.depth === "1" || key === path).map(key => `<d:response><d:href>${key}</d:href><d:propstat><d:prop><d:resourcetype>${key.endsWith("a".repeat(64)) ? "<d:collection/>" : ""}</d:resourcetype></d:prop><d:status>HTTP/1.1 ${key.endsWith("b".repeat(64)) ? "403 Forbidden" : "200 OK"}</d:status></d:propstat></d:response>`);
        response.writeHead(207); response.end(`<d:multistatus xmlns:d="DAV:">${entries.join("")}</d:multistatus>`); return;
      }
      if (request.method === "DELETE") {
        objects.delete(path);
        response.writeHead(204); response.end(); return;
      }
      response.writeHead(405); response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Unable to resolve public WebDAV test server port");
    try {
      const data = new TextEncoder().encode("team attachment");
      const hash = await sha256Hex(data);
      const store = createAttachmentStore(settings({
        attachmentStorageProvider: "webdav",
        attachmentWebdavUrl: `http://127.0.0.1:${address.port}/team/`,
        attachmentWebdavUsername: "team",
        attachmentWebdavPassword: "secret"
      }), logger);
      await store.ensureUploaded(hash, data.buffer, "text/plain");
      expect(decode(await store.download(hash))).toBe("team attachment");
      const large = new Uint8Array(8 * 1024 * 1024 + 19).fill(23);
      const largeHash = await sha256Hex(large);
      await store.ensureUploadedFromChunks(largeHash, large.byteLength, "application/octet-stream", async (onChunk) => {
        const first = large.subarray(0, 8 * 1024 * 1024);
        const second = large.subarray(first.byteLength);
        await onChunk(first.buffer.slice(first.byteOffset, first.byteOffset + first.byteLength), 0, large.byteLength);
        await onChunk(second.buffer.slice(second.byteOffset, second.byteOffset + second.byteLength), first.byteLength, large.byteLength);
      });
      expect(objects.get(`/team/oldeng-team-core-attachments/v1/sha256/${largeHash}`)?.byteLength).toBe(large.byteLength);
      expect(methods.filter(method => method.startsWith("MKCOL "))).toHaveLength(3);
      expect(methods.some((method) => method.includes(`/team/oldeng-team-core-attachments/v1/sha256/${hash}`))).toBe(true);
      const folder = "/team/oldeng-team-core-attachments/v1/sha256/";
      const keep = [`${folder}oldeng-team-core-private/v1/index.json`, `${folder}other.txt`, folder + "a".repeat(64), "/unrelated/" + hash];
      for (const path of keep) objects.set(path, data);
      vi.stubGlobal("DOMParser", DOMParser);
      await store.removeObject("a".repeat(64));
      objects.set(folder + "b".repeat(64), data);
      await expect(store.listManagedObjects()).rejects.toThrow(/类型/);
      objects.delete(folder + "b".repeat(64));
      const keys = await store.listManagedObjects();
      expect(keys).toHaveLength(2);
      await expect(store.deleteManagedObjects([...keys, "oldeng-team-core-attachments/v1/sha256/other.txt"])).rejects.toThrow();
      expect(methods.some(method => method.startsWith("DELETE"))).toBe(false);
      await store.deleteManagedObjects(keys);
      expect([...objects.keys()]).toEqual(keep);
    } finally {
      vi.unstubAllGlobals();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});

describe("remote attachment materialization", () => {
  it("revalidates uncached small files after a batch fills the snapshot budget", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-upload-budget-"));
    const vault = new CountingVault(root);
    const first = new Uint8Array(8 * 1024 * 1024).fill(42);
    const firstHash = await sha256Hex(first);
    const secondHash = await sha256Hex("original");
    const paths = [assetPathForHash(firstHash, "bin"), assetPathForHash(secondHash, "bin")];
    const upload = vi.spyOn(S3Transport.prototype, "ensureUploaded").mockResolvedValue(undefined);
    try {
      await vault.write(paths[0], first.buffer);
      await vault.write(paths[1], encode("original"));
      const app = coordinatorTestApp(vault);
      Object.assign(app.vault, { getAbstractFileByPath: (path: string) => Object.assign(new TFile(), {
        path, extension: "bin", stat: { size: path === paths[0] ? first.byteLength : 8 }
      }) });
      const sync = new SyncCoordinator(app, () => settings({ autoSync: false }), {
        onSnapshot() {}, onNotice() {}, onRestartRequired() {}, onPrivateSyncState() {}
      }, logger);
      const read = vault.read.bind(vault);
      vault.read = async path => {
        if (path === paths[1] && vault.reads.includes(path)) await vault.write(path, encode("modified"));
        return read(path);
      };
      const { attachments } = sync as unknown as { attachments: SyncAttachments };
      await expect(attachments.prepareAttachments(new Set(), new Set(paths))).rejects.toThrow(/附件在同步时发生变化/);
      expect(upload.mock.calls.map(([hash]) => hash)).toEqual([firstHash]);
      expect(await vault.exists(".team/assets-manifest.json")).toBe(false);
      expect(decode(await read(paths[1]))).toBe("modified");
    } finally {
      upload.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("repairs only uncached relative embeds, preserving labels, code, local paths and URL suffixes", () => {
    const missing = new Set(["assets/100% done.pdf", "assets/image.png"]);
    const unchanged = ["![[../../assets/cached.png]]", "![[../assets/image.png]]", "![[assets/image.png]]", "![[image.png]]",
      "`![[../../assets/image.png]]`", "```md", "![[../../assets/image.png]]", "```"].join("\n");
    const input = `![[../../assets/image.png|700]]\n![name](../../assets/100%25%20done.pdf#page=2 "title")\n${unchanged}`;
    expect(repairMovedAttachmentLinks(input, "one/two/n.md", "new/n.md", missing))
      .toBe(`![[../assets/image.png|700]]\n![name](../assets/100%25%20done.pdf#page=2 "title")\n${unchanged}`);
  });

  const entry = {
    sha256: "a".repeat(64),
    size: 10,
    mime: "image/png",
    uploadedAt: "2026-08-28T00:00:00.000Z",
    uploadedBy: "wangzhe"
  };

  it("never treats an incomplete full scan or a late disappearance as approval to retire attachments", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-attachment-retirement-"));
    try {
      const vault = new NodeVault(root);
      const app = coordinatorTestApp(vault);
      const current = settings({ lazyAttachments: false });
      const sync = new SyncCoordinator(app, () => current, { onSnapshot() {}, onNotice() {}, onRestartRequired() {}, onPrivateSyncState() {} }, logger);
      const { attachments } = sync as unknown as { attachments: SyncAttachments };
      const manifest = createEmptyManifest();
      const file = assetPathForHash(entry.sha256, "png");
      manifest.files[file] = entry;
      const path = ".team/assets-manifest.json";
      await vault.write(path, encode(serializeManifest(manifest)));
      const pending = new Set([file, "私人笔记/assets/secret.png"]);
      await attachments.prepareAttachments(new Set(), pending, true);
      expect(decode(await vault.read(path))).toBe(serializeManifest(manifest));
      await vault.write(file, encode("still here"));
      await attachments.prepareAttachments(new Set(), pending, true, [file]);
      expect(decode(await vault.read(path))).toBe(serializeManifest(manifest));
      await vault.remove(file);
      await attachments.prepareAttachments(new Set(), pending, true, [file]);
      expect(JSON.parse(decode(await vault.read(path))).files).toEqual({});
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each(["s3", "webdav"] as const)("resumes %s on a fresh store, rejects a tampered prefix and verifies the whole object", async provider => {
    const root = await mkdtemp(join(tmpdir(), "team-core-resume-"));
    const vault = new NodeVault(root);
    const chunk = S3_DOWNLOAD_CHUNK_SIZE;
    const bytes = new Uint8Array(chunk + 123).fill(45);
    const object = { ...entry, sha256: await sha256Hex(bytes), size: bytes.length };
    const starts: number[] = [];
    let interrupt = true;
    let failTail: (() => void) | undefined;
    let committed = false;
    let etag = '"one"';
    const validators: string[] = [];
    const server = createServer((request, response) => {
      response.setHeader("ETag", etag);
      if (request.method === "HEAD") { response.writeHead(200, { "content-length": String(bytes.length) }); response.end(); return; }
      if (request.headers["if-match"]) {
        validators.push(request.headers["if-match"]);
        if (request.headers["if-match"] !== etag) { response.writeHead(412); response.end(); return; }
      }
      const [, a, b] = /bytes=(\d+)-(\d+)/.exec(request.headers.range ?? "")!;
      starts.push(Number(a));
      if (interrupt && Number(a) === chunk) {
        // S3 may prefetch the tail before the prefix is durable. Interrupt
        // specifically after the first checkpoint, independent of HTTP order.
        failTail = () => { response.writeHead(404); response.end(); };
        if (committed) failTail();
        return;
      }
      response.writeHead(206, { "content-range": `bytes ${a}-${b}/${provider === "webdav" ? "*" : bytes.length}` });
      response.end(bytes.subarray(Number(a), Number(b) + 1));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    const endpoint = `http://127.0.0.1:${address.port}`;
    const cfg = settings({ attachmentStorageProvider: provider, s3Endpoint: endpoint, attachmentWebdavUrl: endpoint });
    const download = () => {
      committed = false;
      failTail = undefined;
      return resumeDownload(new NodeVault(root), "tmp", "vault", object, createAttachmentStore(cfg, logger), {
        check() {}, verifying() {}, progress() { committed = true; failTail?.(); }
      });
    };
    try {
      await expect(download()).rejects.toThrow();
      const part = (await vault.list("tmp/v1")).files.find(p => p.endsWith(".part"))!;
      expect((await vault.stat(part))?.size).toBe(chunk);
      await vault.write(part, new Uint8Array(chunk).buffer);
      await expect(download()).rejects.toThrow("断点分片校验失败");
      expect([...starts].sort((a,b) => a-b)).toEqual([0, chunk]);
      await expect(download()).rejects.toThrow();
      etag = '"two"';
      await expect(download()).rejects.toThrow("版本已变更");
      expect(await vault.exists(part)).toBe(false);
      await expect(download()).rejects.toThrow();
      await vault.rename(part.replace(/\.part$/, ".json"), part.replace(/\.part$/, ".next"));
      await vault.append(part, encode("uncommitted"));
      interrupt = false;
      const result = await download();
      expect(starts).toHaveLength(7);
      for (const i of [0,2,4]) expect(starts.slice(i,i+2).sort((a,b) => a-b)).toEqual([0, chunk]);
      expect(starts[6]).toBe(chunk);
      expect(validators.at(-1)).toBe(etag);
      expect(await sha256Hex(await vault.read(result.temporary!))).toBe(object.sha256);
      await result.dispose!();
      expect((await vault.list("tmp/v1")).files).toEqual([]);
    } finally {
      server.closeAllConnections(); server.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("migrates an 8 MiB checkpoint and resumes only durable 2 MiB ranges after cancellation", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-resume-upgrade-"));
    const vault = new NodeVault(root), chunk = S3_DOWNLOAD_CHUNK_SIZE;
    const data = new Uint8Array(TRANSFER_CHUNK_SIZE + 4*chunk + 13);
    for (let i=0; i<data.length; i+=chunk) data.fill(i/chunk, i, i+chunk);
    const object = { ...entry, size:data.length, sha256:await sha256Hex(data) };
    const old = await sha256Hex(JSON.stringify(["vault",object.sha256,object.size,TRANSFER_CHUNK_SIZE]));
    const prefix = data.slice(0,TRANSFER_CHUNK_SIZE);
    const controller = new AbortController(), starts: number[] = [];
    const request = vi.spyOn(obsidian,"requestUrl").mockImplementation(async input => {
      const headers = typeof input === 'string' ? {} : input.headers!;
      expect(headers['if-match']).toBe('"old"');
      const [,a,b] = /^bytes=(\d+)-(\d+)$/.exec(headers.range)!;
      starts.push(Number(a));
      return {status:206,headers:{'content-range':`bytes ${a}-${b}/${data.length}`,etag:'"old"'},
        arrayBuffer:data.slice(Number(a),Number(b)+1).buffer,text:'',json:null};
    });
    const download = (signal?:AbortSignal) => resumeDownload(vault,"tmp","vault",object,
      createAttachmentStore(settings({attachmentStorageProvider:"webdav",attachmentWebdavUrl:"https://example.test/"}),logger), {
        signal, check() { signal?.throwIfAborted(); }, verifying() {},
        progress(n) { if (signal && n === TRANSFER_CHUNK_SIZE + chunk) controller.abort(new TransferCancelled()); }
      });
    try {
      await vault.write(`tmp/v1/${old}.part`,prefix.buffer);
      await vault.write(`tmp/v1/${old}.json`,encode(JSON.stringify({version:1,id:old,etag:'"old"',chunks:[await sha256Hex(prefix)]})));
      await expect(download(controller.signal)).rejects.toBeInstanceOf(TransferCancelled);
      expect(starts).toEqual([4*chunk,5*chunk,6*chunk]);
      const files = (await vault.list('tmp/v1')).files;
      expect(files).toHaveLength(2);
      const part = files.find(p=>p.endsWith('.part'))!;
      expect((await vault.stat(part))?.size).toBe(5*chunk);
      expect(JSON.parse(decode(await vault.read(part.replace(/\.part$/,'.json')))).chunks).toHaveLength(5);
      await vault.append(part,encode('not committed'));
      starts.length=0;
      const result = await download();
      expect(starts).toEqual([5*chunk,6*chunk,7*chunk,8*chunk]);
      expect(await sha256Hex(await vault.read(result.temporary!))).toBe(object.sha256);
      await result.dispose!();
      expect((await vault.list('tmp/v1')).files).toEqual([]);
    } finally { request.mockRestore(); await rm(root,{recursive:true,force:true}); }
  });

  it("protects a background native PDF tab during public cache cleanup", async()=>{
    const root=await mkdtemp(join(tmpdir(),"team-core-open-tab-"));
    try {
      const vault=new NodeVault(root),app=coordinatorTestApp(vault),cfg=settings({lazyAttachments:true});
      const path=assetPathForHash(await sha256Hex("doc"),"pdf");
      await vault.write(path,encode("doc"));
      app.workspace.iterateAllLeaves=callback=>{
        for (const file of ["active.md",path]) callback({getViewState:()=>({state:{file}}),view:{}} as never);
      };
      const coordinator=new SyncCoordinator(app,()=>cfg,{onSnapshot(){},onNotice(){},onRestartRequired(){},onPrivateSyncState(){}},logger);
      await expect(coordinator.attachmentCache.release(path)).rejects.toThrow(/使用中/);
      expect(await vault.exists(path)).toBe(true);
    } finally {await rm(root,{recursive:true,force:true});}
  });

  it("restores interrupted evictions once and preserves both copies on a concurrent edit", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-eviction-"));
    const vault = new NodeVault(root);
    const path = "assets/paper.pdf";
    const original = { sha256: await sha256Hex("old"), size: 3 };
    const record = `downloads/${crypto.randomUUID()}.install`;
    try {
      await vault.write(record, encode(JSON.stringify({ version: 1, path, scope: "test", original })));
      await vault.write(`${record}.backup`, encode("old"));
      const bad = `downloads/${"0".repeat(36)}.install`;
      await vault.write(bad,encode("{"));
      const report = vi.fn();
      await recoverInstalls(vault, "downloads", "other", report);
      expect(report).toHaveBeenCalledWith(bad,expect.any(Error));
      expect(await vault.exists(record)).toBe(false);
      expect(decode(await vault.read(path))).toBe("old");
      expect(await vault.exists(bad)).toBe(true);
      await vault.remove(bad);
      await recoverInstalls(vault, "downloads", "test", report);
      expect(decode(await vault.read(path))).toBe("old");
      const move = vault.rename.bind(vault);
      vi.spyOn(vault, "rename").mockImplementation(async (from, to) => {
        await move(from, to);
        if (from === path) await vault.write(path, encode("new"));
      });
      await expect(replaceOrEvict(vault, "downloads", "test", path, original, () => {})).rejects.toThrow("原件保留");
      expect(decode(await vault.read(path))).toBe("new");
      const backup = (await vault.list("downloads")).files.find(f => f.endsWith(".backup"))!;
      expect(decode(await vault.read(backup))).toBe("old");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("rejects a queued public migration if the S3 region changes before it starts", async () => {
    const cfg = settings({ attachmentStorageProvider: "s3", autoSync: false });
    const coordinator = new SyncCoordinator(coordinatorTestApp({} as NodeVault), () => cfg, {
      onSnapshot() {}, onNotice() {}, onRestartRequired() {}, onPrivateSyncState() {}
    }, logger);
    const migration = coordinator.migratePublicAttachmentsToConfiguredStore();
    cfg.s3Region = "different-region";
    await expect(migration).rejects.toThrow("公共存储位置已变化");
  });

  it.each(["edit", "delete", "manifest", "same-size manifest", "target", "stop"])("does not install an obsolete preview after %s", async reason => {
    const root = await mkdtemp(join(tmpdir(), "team-core-stale-"));
    const vault = new NodeVault(root);
    const settingsNow = settings({ lazyAttachments: true, autoSync: false });
    const coordinator = new SyncCoordinator(coordinatorTestApp(vault), () => settingsNow, {
      onSnapshot() {}, onNotice() {}, onRestartRequired() {}, onPrivateSyncState() {}
    }, logger);
    const hash = await sha256Hex("old");
    const path = assetPathForHash(hash, "bin");
    const manifest = createEmptyManifest();
    manifest.files[path] = { ...entry, sha256: hash, size: 3 };
    const download = vi.spyOn(S3Transport.prototype, "download").mockImplementation(async () => {
      if (reason === "edit") await vault.write(path, encode("new"));
      if (reason === "delete") coordinator.markFileDeleted({ path } as TFile);
      if (reason === "manifest") await vault.write(".team/assets-manifest.json", encode(serializeManifest(createEmptyManifest())));
      if (reason === "same-size manifest") {
        manifest.files[path].sha256 = await sha256Hex("new");
        await vault.write(".team/assets-manifest.json", encode(serializeManifest(manifest)));
      }
      if (reason === "target") settingsNow.s3Bucket = "another";
      if (reason === "stop") coordinator.stop();
      return encode("old");
    });
    try {
      await vault.write(".team/assets-manifest.json", encode(serializeManifest(manifest)));
      await expect(coordinator.ensurePublicAsset(path)).rejects.toThrow();
      expect(download).toHaveBeenCalledTimes(1);
      if (reason === "edit") expect(decode(await vault.read(path))).toBe("new");
      else expect(await vault.exists(path)).toBe(false);
      expect(coordinator.attachmentStatus().jobs).toEqual([]);
    } finally { download.mockRestore(); await rm(root, { recursive: true, force: true }); }
  });

  it("pauses and resumes bulk demand without cancelling a reader or duplicating the GET", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-batch-"));
    const vault = new NodeVault(root);
    const cfg = settings({ lazyAttachments: true, autoSync: false });
    const coordinator = new SyncCoordinator(coordinatorTestApp(vault), () => cfg, {
      onSnapshot() {}, onNotice() {}, onRestartRequired() {}, onPrivateSyncState() {}
    }, logger);
    const hash = await sha256Hex("abc");
    const path = assetPathForHash(hash, "bin");
    const manifest = createEmptyManifest();
    manifest.files[path] = { ...entry, sha256: hash, size: 3 };
    let finish!: () => void;
    const pending = new Promise<ArrayBuffer>(resolve => { finish = () => resolve(encode("abc")); });
    const download = vi.spyOn(S3Transport.prototype, "download").mockReturnValue(pending);
    try {
      await vault.write(".team/assets-manifest.json", encode(serializeManifest(manifest)));
      const batch = coordinator.downloadAllAttachments();
      const onProgress = vi.fn();
      const reader = coordinator.ensurePublicAsset(path, undefined, false, onProgress);
      await vi.waitFor(() => expect(coordinator.attachmentStatus().jobs[0]?.consumers).toBe(2));
      coordinator.controlDownloads("pause");
      await vi.waitFor(() => expect(coordinator.attachmentStatus().jobs[0]?.consumers).toBe(1));
      finish(); await reader;
      expect(onProgress.mock.calls).toEqual([[{ loaded: 0, total: 3 }], [{ loaded: 3, total: 3 }]]);
      expect(coordinator.attachmentStatus().batch?.phase).toBe("paused");
      coordinator.controlDownloads("resume"); await batch;
      expect(coordinator.attachmentStatus().batch?.phase).toBe("delivered");
      expect(download).toHaveBeenCalledTimes(1);
      expect(decode(await vault.read(path))).toBe("abc");
    } finally { finish(); coordinator.stop(); download.mockRestore(); await rm(root, { recursive: true, force: true }); }
  });

  it("materializes a chunked attachment in a cold vault without an assets folder", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-cold-attachment-"));
    const resources: string[] = [];
    const fetch = localFetch(root, resources);
    const local = vi.spyOn(globalThis, "fetch").mockImplementation(fetch);
    const vault = new NodeVault(root);
    const first = new Uint8Array(8 * 1024 * 1024).fill(37);
    const last = new Uint8Array([42, 71]);
    const data = new Uint8Array(first.length + last.length);
    data.set(first);
    data.set(last, first.length);
    const hash = await sha256Hex(data.buffer);
    const attachment = assetPathForHash(hash, "pdf");
    const download = vi.spyOn(S3Transport.prototype, "downloadInChunks").mockImplementation(async (_hash, size, onChunk) => {
      for (let pos = 0; pos < first.length; pos += S3_DOWNLOAD_CHUNK_SIZE) {
        await onChunk(first.buffer.slice(pos, pos + S3_DOWNLOAD_CHUNK_SIZE), pos, size);
      }
      await onChunk(last.buffer, first.length, size);
    });
    try {
      const manifest = createEmptyManifest();
      manifest.files[attachment] = { ...entry, sha256: hash, size: data.byteLength, mime: "application/pdf" };
      await vault.write(".team/assets-manifest.json", encode(serializeManifest(manifest)));
      await vault.write("Start.md", encode(`![[${attachment}]]\n`));
      expect(await vault.exists("assets")).toBe(false);
      const file = Object.assign(new TFile(), { path: "Start.md", extension: "md" });
      const app = coordinatorTestApp(vault);
      const coordinator = new SyncCoordinator(app, () => settings({ lazyAttachments: true, autoSync: false }), {
        onSnapshot() {}, onNotice() {}, onRestartRequired() {}, onPrivateSyncState() {}
      }, logger);
      Object.assign(app.vault, { cachedRead: app.vault.read });
      await vault.write("私人笔记/Private.md", encode(`![[${attachment}]]\n`));
      await coordinator.ensureAttachmentsForFile(Object.assign(new TFile(), { path: "私人笔记/Private.md", extension: "md" }));
      expect(download).not.toHaveBeenCalled();
      await coordinator.ensureAttachmentsForFile(file);
      expect(download).toHaveBeenCalledExactlyOnceWith(hash, data.byteLength, expect.any(Function), undefined, expect.any(AbortSignal));
      expect(resources.some(path => path.endsWith(".part"))).toBe(true);
      expect(await sha256Hex(await vault.read(attachment))).toBe(hash);
      expect(await vault.exists(`.obsidian/plugins/team-core/.downloads/${hash}.part`)).toBe(false);
    } finally {
      local.mockRestore();
      download.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("retries an unchanged manifest entry when the local attachment is missing", () => {
    expect(shouldMaterializeRemoteAttachment(entry, entry, false)).toBe(true);
    expect(shouldMaterializeRemoteAttachment(entry, entry, true)).toBe(false);
  });

  it("downloads a missing same-user attachment but protects an existing mismatched file", () => {
    expect(shouldProtectMismatchedLocalAttachment(false, "wangzhe", "device-a", "device-a", "wangzhe")).toBe(false);
    expect(shouldProtectMismatchedLocalAttachment(true, "wangzhe", "device-a", "device-a", "wangzhe")).toBe(true);
    expect(shouldProtectMismatchedLocalAttachment(true, "wangzhe", "device-b", "device-a", "wangzhe")).toBe(false);
    expect(shouldProtectMismatchedLocalAttachment(true, "wangzhe", undefined, "device-a", "wangzhe")).toBe(true);
  });

  it("does not requeue a delayed Vault event from a materialized remote attachment", () => {
    const currentSettings = settings({ autoSync: false });
    const coordinator = new SyncCoordinator(coordinatorTestApp({} as NodeVault), () => currentSettings, {
      onSnapshot() {}, onNotice() {}, onRestartRequired() {}, onPrivateSyncState() {}
    }, logger);
    const path = `assets/tc-sha256-${entry.sha256}.png`;
    (coordinator as unknown as {
      rememberSettledRemoteAttachmentWrite(path: string, entry: typeof entry): void;
      pendingAssets: Set<string>;
    }).rememberSettledRemoteAttachmentWrite(path, entry);

    // Obsidian can deliver this after vault.rename/write has already resolved.
    coordinator.markFileChanged({ path, stat: { size: entry.size } } as TFile);
    expect((coordinator as unknown as { pendingAssets: Set<string> }).pendingAssets).toEqual(new Set());

    // The short-lived record is consumed once; a later real edit still queues.
    coordinator.markFileChanged({ path, stat: { size: entry.size } } as TFile);
    expect((coordinator as unknown as { pendingAssets: Set<string> }).pendingAssets).toEqual(new Set([path]));
  });

  it("defers one transient 403 during a full import and continues with later attachments", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-materialize-"));
    const first = new TextEncoder().encode("first attachment");
    const second = new TextEncoder().encode("second attachment");
    const firstHash = await sha256Hex(first);
    const secondHash = await sha256Hex(second);
    const attempts: string[] = [];
    let firstForbidden = true;
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const hash = url.pathname.match(/sha256\/([0-9a-f]{64})$/i)?.[1];
      if (!hash) { response.writeHead(404); response.end(); return; }
      attempts.push(hash);
      if (hash === firstHash && firstForbidden) {
        firstForbidden = false;
        response.writeHead(403, { "content-type": "application/xml", "x-amz-request-id": "retry-once" });
        response.end("<Error><Code>SlowDown</Code><RequestId>retry-once</RequestId></Error>");
        return;
      }
      const data = hash === firstHash ? first : second;
      response.writeHead(200, { "content-length": String(data.byteLength), "content-type": "application/octet-stream" });
      response.end(data);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Unable to resolve attachment test server port");
    try {
      const vault = new NodeVault(root);
      const currentSettings = settings({ s3Endpoint: `http://127.0.0.1:${address.port}` });
      const coordinator = new SyncCoordinator(coordinatorTestApp(vault), () => currentSettings, {
        onSnapshot() {}, onNotice() {}, onRestartRequired() {}, onPrivateSyncState() {}
      }, logger);
      const manifest = createEmptyManifest();
      manifest.files[`assets/tc-sha256-${firstHash}.bin`] = { ...entry, sha256: firstHash, size: first.byteLength, mime: "application/octet-stream" };
      manifest.files[`assets/tc-sha256-${secondHash}.bin`] = { ...entry, sha256: secondHash, size: second.byteLength, mime: "application/octet-stream" };

      await (coordinator as unknown as {
        materializeRemoteAttachments(before: ReturnType<typeof createEmptyManifest>, after: ReturnType<typeof createEmptyManifest>, options: { deferRetryableFailures: boolean }): Promise<void>;
      }).materializeRemoteAttachments(createEmptyManifest(), manifest, { deferRetryableFailures: true });

      expect(attempts).toHaveLength(3);
      expect(new Set(attempts.slice(0, 2))).toEqual(new Set([firstHash, secondHash]));
      expect(attempts[2]).toBe(firstHash);
      expect(new Uint8Array(await vault.read(`assets/tc-sha256-${firstHash}.bin`))).toEqual(first);
      expect(new Uint8Array(await vault.read(`assets/tc-sha256-${secondHash}.bin`))).toEqual(second);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("sync push reconciliation", () => {
  const rejected = () => Object.assign(new Error("Push rejected because it was not a simple fast-forward. Use force true to override."), {
    code: "PushRejectedError",
    data: { reason: "not-fast-forward" }
  });

  it("recognizes structured and legacy non-fast-forward errors", () => {
    expect(isNonFastForwardPushError(rejected())).toBe(true);
    expect(isNonFastForwardPushError(new Error("Push rejected because it was not a simple fast-forward."))).toBe(true);
    expect(isNonFastForwardPushError(new Error("authentication failed"))).toBe(false);
    expect(isPushReconciliationError({ code: "NotFoundError", caller: "git.push", data: { what: "a".repeat(40) } })).toBe(true);
    expect(isPushReconciliationError({ code: "NotFoundError", caller: "git.fetch", data: { what: "a".repeat(40) } })).toBe(false);
    expect(conflictFilesFromError({ data: { filepaths: ["b.md", "a.md", "a.md"] } })).toEqual(["a.md", "b.md"]);
  });

  it("fetches, merges, and retries a racing push at most twice", async () => {
    let pushes = 0;
    const attempts: number[] = [];
    const result = await pushWithNonFastForwardRetry(
      async () => { pushes += 1; if (pushes < 3) throw rejected(); },
      async (attempt) => { attempts.push(attempt); return { conflicts: [], deferred: false }; }
    );
    expect(result).toEqual({ conflicts: [], deferred: false });
    expect(pushes).toBe(3);
    expect(attempts).toEqual([1, 2]);

    pushes = 0;
    await expect(pushWithNonFastForwardRetry(
      async () => { pushes += 1; throw rejected(); },
      async () => ({ conflicts: [], deferred: false })
    )).rejects.toMatchObject({ code: "PushRejectedError" });
    expect(pushes).toBe(3);
  });

  it("stops before another push when reconciliation finds a conflict", async () => {
    let pushes = 0;
    const result = await pushWithNonFastForwardRetry(
      async () => { pushes += 1; throw rejected(); },
      async () => ({ conflicts: ["shared.md"], deferred: false })
    );
    expect(result).toEqual({ conflicts: ["shared.md"], deferred: false });
    expect(pushes).toBe(1);
  });
});

describe("Git repository adapter", () => {
  it("preserves a completed public push through private failure and detects unpublished commits on reload", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-joint-result-"));
    const bare = join(root, "repo.git");
    const vault = new NodeVault(join(root, "client"));
    let server: Awaited<ReturnType<typeof startGitHttpServer>> | undefined;
    const personal = vi.spyOn(PrivateNotesSynchronizer.prototype, "sync").mockRejectedValueOnce(new Error("offline"))
      .mockImplementation(async (_vault, state) => ({ state, uploaded: 0, downloaded: 0, deletedRemote: 0, deletedLocal: 0, conflictsResolved: 0, preservedLocal: 0 }));
    try {
      await runGit(["init", "--bare", "--initial-branch=main", bare]);
      await runGit(["config", "http.receivepack", "true"], bare);
      server = await startGitHttpServer(root, async () => undefined);
      const current = settings({ gitUrl: server.url, autoSync: false, privateSyncEnabled: true, privateSyncWithTeam: true,
        privateWebdavUrl: "https://example.org/dav/", privateSyncState: { version: 1, baselineEstablished: true, entries: {} } });
      const app = coordinatorTestApp(vault);
      Object.assign(app, { workspace: { getActiveFile: () => null } });
      const progress: number[] = [];
      const reload = () => new SyncCoordinator(app, () => current, {
        onSnapshot(snapshot) { if (snapshot.progress) progress.push(snapshot.progress.overallPercent); },
        onNotice() {}, onRestartRequired() {}, onPrivateSyncState() {}, confirmPublicConfigurationChanges: async () => true
      }, logger);
      const coordinator = reload();
      await vault.write("team.md", encode("[[私人笔记/seed.md]]"));
      await expect(coordinator.initializeEmptyRemote()).rejects.toThrow(/公共笔记引用/);
      expect(await new GitRepository(vault, current, logger, ".obsidian").headOid()).toBeUndefined();
      expect(await runGit(["branch", "--list"], bare)).toBe("");
      await vault.write("team.md", encode("seed"));
      await coordinator.initializeEmptyRemote();
      await vault.write("team.md", encode("published"));
      coordinator.markManagedPathChanged("team.md");
      progress.length = 0;
      await coordinator.runManual();
      expect(await runGit(["show", "main:team.md"], bare)).toBe("published");
      expect(coordinator.snapshot()).toMatchObject({ areas: { public: { state: "synced" }, private: { state: "offline" } } });
      expect(Math.max(...progress)).toBeLessThan(100);
      await coordinator.syncPrivateNotes();
      expect(coordinator.snapshot().state).toBe("synced");
      expect(personal).toHaveBeenCalledTimes(2);
      const repo = new GitRepository(vault, current, logger, ".obsidian");
      await vault.write("team.md", encode("not published"));
      await repo.commit("Local only");
      expect(await repo.hasStagedPublicChanges()).toBe(false);
      const restarted = reload();
      await restarted.refreshState();
      expect(restarted.snapshot()).toMatchObject({ state: "local-changes", localChangeAreas: ["public"] });
      await restarted.syncPublicNotes();
      expect(await runGit(["show", "main:team.md"], bare)).toBe("not published");
      const published = await repo.headOid();
      server.requests.length = 0;
      await restarted.syncPublicNotes();
      expect(restarted.snapshot()).toMatchObject({ state: "synced", publicHead: published });
      expect(server.requests).toEqual(["GET /repo.git/info/refs?service=git-upload-pack"]);
      expect(personal).toHaveBeenCalledTimes(2);
      await vault.write("team.md", encode("edit after disk error"));
      const stage = vi.spyOn(GitRepository.prototype, "stageManagedEventPath")
        .mockRejectedValueOnce(new Error("disk full")).mockRejectedValueOnce(new Error("disk full"));
      try {
        restarted.markManagedPathChanged("team.md");
        await restarted.syncPublicNotes();
        expect(restarted.snapshot()).toMatchObject({ state: "error", localChangeAreas: ["public"] });
        expect(await runGit(["show", "main:team.md"], bare)).toBe("not published");
      } finally { stage.mockRestore(); }
      await restarted.syncPublicNotes();
      expect(await runGit(["show", "main:team.md"], bare)).toBe("edit after disk error");
    } finally {
      personal.mockRestore();
      await server?.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("pushes newly created public notes and published draft bodies on the first sync", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-new-public-notes-"));
    const bare = join(root, "repo.git");
    const vault = new NodeVault(join(root, "client"));
    const upload = vi.spyOn(S3Transport.prototype, "ensureUploaded").mockResolvedValue(undefined);
    let server: Awaited<ReturnType<typeof startGitHttpServer>> | undefined;
    try {
      await runGit(["init", "--bare", "--initial-branch=main", bare]);
      await runGit(["config", "http.receivepack", "true"], bare);
      server = await startGitHttpServer(root, async () => undefined);
      const currentSettings = settings({ gitUrl: server.url, autoSync: false, privateSyncEnabled: false });
      const repository = new GitRepository(vault, currentSettings, logger, ".obsidian");
      await repository.init();
      await repository.ensureRemote();
      await repository.ensureGitignore();
      await vault.write(".team/assets-manifest.json", encode(serializeManifest(createEmptyManifest())));
      await vault.write("notes/seed.md", encode("seed\n"));
      await repository.commit("Base");
      await repository.push();

      const files = new Map<string, TFile>();
      const addFile = (path: string, size: number) => {
        const file = Object.assign(new TFile(), { path, extension: path.split(".").pop() ?? "", stat: { size } });
        files.set(path, file);
        return file;
      };
      const app = coordinatorTestApp(vault);
      Object.assign(app.vault, {
        getAbstractFileByPath: (path: string) => files.get(path) ?? null,
        getFiles: () => [...files.values()],
        getMarkdownFiles: () => [...files.values()].filter((file) => file.extension === "md"),
        read: async (file: TFile) => decode(await vault.read(file.path)),
        modify: (file: TFile, content: string) => vault.write(file.path, encode(content)),
        process: async (file: TFile, update: (content: string) => string) => {
          const next = update(decode(await vault.read(file.path)));
          await vault.write(file.path, encode(next));
          return next;
        },
        createBinary: async (path: string, data: ArrayBuffer) => {
          await vault.write(path, data);
          return addFile(path, data.byteLength);
        }
      });
      Object.assign(app, {
        workspace: { getActiveFile: () => null },
        fileManager: {
          trashFile: async (file: TFile) => {
            await vault.remove(file.path);
            files.delete(file.path);
          }
        }
      });
      const notices: string[] = [];
      const diagnostics = new PluginLogger(() => false);
      const coordinator = new SyncCoordinator(app, () => currentSettings, {
        onSnapshot() {},
        onNotice: (message) => { notices.push(message); },
        onRestartRequired() {},
        onPrivateSyncState() {},
        confirmPublicConfigurationChanges: async () => true
      }, diagnostics);

      const newPath = "notes/new-public.md";
      await vault.write(newPath, encode("new public note\n"));
      coordinator.markFileChanged(addFile(newPath, 16));
      await coordinator.runManual();
      expect(coordinator.snapshot().state, diagnostics.exportText()).toBe("synced");
      expect(await runGit(["show", `main:${newPath}`], bare)).toBe("new public note");

      const sourceImage = "私人笔记/assets/draft.png";
      const image = encode("draft attachment bytes");
      const imageHash = await sha256Hex(image);
      const targetImage = assetPathForHash(imageHash, "png");
      await vault.write(sourceImage, image);
      addFile(sourceImage, image.byteLength);
      const draftPath = "私人笔记/draft.md";
      const publishedPath = "notes/published.md";
      const draft = `draft body\n\n![[${sourceImage}|700]]\n`;
      const expected = `---\nauthors: ["Alice.Example"]\n---\ndraft body\n\n![[../${targetImage}|700]]`;
      await vault.write(publishedPath, encode(draft));
      // Obsidian has already moved the file; no separate modify event follows.
      coordinator.markFileRenamed(addFile(publishedPath, encode(draft).byteLength), draftPath);
      await vi.waitFor(() => expect(notices.some((notice) => notice.startsWith("私人草稿已发布"))).toBe(true));
      expect(await repository.listPublicStagedChanges()).toContainEqual({ path: publishedPath, status: "added" });

      await coordinator.runManual();
      expect(await runGit(["show", `main:${publishedPath}`], bare)).toBe(expected);
      const manifest = validateManifest(JSON.parse(await runGit(["show", "main:.team/assets-manifest.json"], bare)) as unknown);
      expect(manifest.files[targetImage]?.sha256).toBe(imageHash);
      expect(await runGit(["log", "-1", "--format=%H", "main", "--", publishedPath], bare)).toBe(
        await runGit(["log", "-1", "--format=%H", "main", "--", ".team/assets-manifest.json"], bare)
      );
      expect(upload).toHaveBeenCalledOnce();
      expect(coordinator.snapshot().state).toBe("synced");

      // An immediate sync must wait for a pending migration to stage its Git change.
      const privatePath = "私人笔记/new-public.md";
      await vault.rename(newPath, privatePath);
      files.delete(newPath);
      coordinator.markFileRenamed(addFile(privatePath, 16), newPath);
      await coordinator.runManual();
      const publicFiles = await runGit(["ls-tree", "-r", "--name-only", "main"], bare);
      expect(publicFiles.split(/\r?\n/)).not.toContain(newPath);
      expect(decode(await vault.read(privatePath))).toBe("new public note\n");
      expect(coordinator.snapshot().state, diagnostics.exportText()).toBe("synced");
    } finally {
      upload.mockRestore();
      if (server) await server.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it.each(["empty", "short", "magic", "checksum", "parse", "sync", "journal", "batch", "concurrent"])("recovers a damaged index before %s without changing notes", async scenario => {
    const root = await mkdtemp(join(tmpdir(), "team-core-repair-index-"));
    try {
      const vault = new CountingVault(root);
      const warn = vi.fn();
      const repo = new GitRepository(vault, settings(), { ...logger, warn }, ".obsidian");
      await repo.init();
      await applyFiles(vault, { "notes/old.md": "base", "notes/remove.md": "delete", "中文/保留.md": "keep" });
      const head = await repo.commit("Baseline");
      await applyFiles(vault, { "notes/old.md": "edit", "notes/remove.md": null, "notes/new.md": "new", "私人笔记/p.md": "private", "assets/large.bin": "asset" });
      await repo.stageManagedEventPath("notes/old.md");
      const bytes = new Uint8Array(await vault.read(".git/index"));
      bytes[bytes.length - 1] ^= 1;
      let corrupted = new ArrayBuffer(0);
      if (scenario === "checksum") corrupted = bytes.buffer;
      if (scenario === "magic") corrupted = encode("broken".repeat(12));
      if (scenario === "short") corrupted = encode("DIRC");
      if (scenario === "parse") {
        // Valid checksum but the header claims entries that are missing.
        const truncated = new Uint8Array(32);
        truncated.set(bytes.subarray(0, 12));
        truncated.set(new Uint8Array(await crypto.subtle.digest("SHA-1", truncated.subarray(0, 12))), 12);
        corrupted = truncated.buffer;
      }
      await vault.write(".git/index", corrupted);
      vault.reads.length = 0;
      const write = vi.spyOn(vault, "write");
      const pending = [
        { path: "notes/new.md", status: "added" }, { path: "notes/old.md", status: "modified" }, { path: "notes/remove.md", status: "deleted" }
      ];
      if (scenario === "empty") await repo.stageManagedEventPath("notes/new.md");
      if (scenario === "short") await repo.stageManagedEventPath("notes/remove.md");
      if (scenario === "magic") expect(await repo.hasManagedPathChanges(["notes/old.md"])).toBe(true);
      if (scenario === "checksum") expect(await repo.listPublicWorktreeChanges()).toEqual(pending);
      if (scenario === "parse") expect(await repo.listPublicStagedChanges()).toEqual(pending);
      if (scenario === "sync") await repo.configureWorktreeMode();
      if (scenario === "journal") expect(await repo.hasStagedPublicChanges()).toBe(true);
      if (scenario === "batch") expect(await repo.stageManagedChanges()).toEqual(pending.map(item => item.path));
      if (scenario === "concurrent") {
        const other = new GitRepository(vault, settings(), { ...logger, warn }, ".obsidian");
        expect(await Promise.all([repo.listPublicStagedChanges(), other.listPublicStagedChanges()])).toEqual([pending, pending]);
      }
      expect(warn).toHaveBeenCalledOnce();
      expect(await repo.listPublicStagedChanges()).toEqual(pending);
      expect((await repo.recoverManagedWorktree()).changedManagedPaths).toEqual(pending.map(item => item.path));
      expect(await repo.headOid()).toBe(head);
      expect(write.mock.calls.every(([path]) => path.startsWith(".git/"))).toBe(true);
      expect(vault.reads).not.toContain("私人笔记/p.md");
      expect(vault.reads).not.toContain("assets/large.bin");
      expect(vault.reads.filter(path => path === "中文/保留.md")).toHaveLength(1);
      expect(decode(await vault.read("notes/old.md"))).toBe("edit");
      expect(decode(await vault.read("notes/new.md"))).toBe("new");
      expect(await vault.exists("notes/remove.md")).toBe(false);
      expect(decode(await vault.read("中文/保留.md"))).toBe("keep");
      expect(decode(await vault.read("私人笔记/p.md"))).toBe("private");
      expect(await git.listFiles({ fs: repo.fs, dir: "" })).toEqual(["notes/new.md", "notes/old.md", "中文/保留.md"]);
      expect(await repo.commitStaged("Recovered")).toBeTruthy();
      expect(await repo.listPublicStagedChanges()).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("recovers the first staging operation on an unborn branch", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-unborn-index-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      await applyFiles(vault, { ".git/index": "", "first.md": "first", "second.md": "second" });
      await repo.stageManagedEventPath("first.md");
      expect(await repo.headOid()).toBeUndefined();
      expect(await repo.listPublicStagedChanges()).toEqual([{ path: "first.md", status: "added" }, { path: "second.md", status: "added" }]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("restores displaced metadata after a restart without treating backups as refs", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-backup-index-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      await vault.write("tracked.md", encode("first"));
      const head = await repo.commit("First");
      await vault.write("tracked.md", encode("second"));
      await repo.stageManagedEventPath("tracked.md");
      const saved = await vault.read(".git/index");
      await vault.rename(".git/index", ".git/.index.tc-backup.lock");
      await vault.rename(".git/HEAD", ".git/.HEAD.tc-backup.lock");
      await vault.rename(".git/refs/heads/main", ".git/refs/heads/.main.tc-backup.lock");
      const reopened = new GitRepository(vault, settings(), logger, ".obsidian");
      expect(await reopened.exists()).toBe(true);
      expect(await reopened.fs.promises.readdir(".git/refs/heads")).not.toContain(".main.tc-backup.lock");
      expect(await reopened.headOid()).toBe(head);
      expect(await reopened.listPublicStagedChanges()).toEqual([{ path: "tracked.md", status: "modified" }]);
      expect(await vault.read(".git/index")).toEqual(saved);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("preserves conflict information and refuses repair while another writer owns the index", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-conflict-index-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      await vault.write("a.md", encode("base"));
      const head = await repo.commit("Base");
      const state = JSON.stringify({ version: 1, localOid: head, remoteOid: "a".repeat(40), files: ["a.md"], detectedAt: new Date().toISOString() });
      await applyFiles(vault, { ".git/team-core-conflict.json": state, ".git/index": "", ".git/index.lock": "busy", "a.md": "conflicting edit" });
      await expect(repo.listPublicStagedChanges()).rejects.toThrow(/状态发生变化/);
      expect((await vault.stat(".git/index"))?.size).toBe(0);
      await vault.remove(".git/index.lock");
      expect(await repo.listPublicStagedChanges()).toEqual([]);
      expect(await repo.conflictedFiles()).toEqual(["a.md"]);
      expect(decode(await vault.read(".git/team-core-conflict.json"))).toBe(state);
      expect(decode(await vault.read("a.md"))).toBe("conflicting edit");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("keeps the old index on empty, interrupted, short or failed replacement writes", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-atomic-index-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      await vault.write("a.md", encode("before"));
      await repo.commit("Base");
      const index = ".git/index";
      const original = await vault.read(index);
      const write = vault.write.bind(vault);
      await expect(repo.fs.promises.writeFile(index, new Uint8Array())).rejects.toThrow(/空数据/);
      for (const fail of [true, false]) {
        vault.write = async (path, data) => {
          expect(path).not.toBe(index);
          await write(path, data.slice(0, 3));
          expect(await vault.read(index)).toEqual(original);
          if (fail) throw new Error("disk full");
        };
        await expect(repo.fs.promises.writeFile(index, original)).rejects.toThrow(fail ? /disk full/ : /写入不完整/);
        expect(await vault.read(index)).toEqual(original);
      }
      vault.write = write;
      const move = vault.rename.bind(vault);
      let failInstall = true;
      vault.rename = async (from, to) => {
        if (await vault.exists(to)) throw new Error("EEXIST");
        if (failInstall && to === index && from.includes("tc-tmp")) throw new Error("interrupted");
        await move(from, to);
      };
      await expect(repo.fs.promises.writeFile(index, original)).rejects.toThrow(/interrupted/);
      expect(await vault.read(index)).toEqual(original);
      failInstall = false;
      await vault.write("a.md", encode("after"));
      await repo.stageManagedEventPath("a.md");
      expect(await repo.listPublicStagedChanges()).toEqual([{ path: "a.md", status: "modified" }]);
      expect((await vault.list(".git")).files.some(path => path.endsWith(".lock"))).toBe(false);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("reconciles an event path renamed between exists and add without hiding read failures", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-event-rename-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      await vault.write("old.md", encode("note"));
      await repo.commit("Base");
      const exists = vault.exists.bind(vault);
      vault.exists = async path => {
        const present = await exists(path);
        if (path === "old.md" && present) await vault.rename(path, "new.md");
        return present;
      };
      await repo.stageManagedEventPath("old.md");
      await repo.stageManagedEventPath("new.md");
      const expected = [{ path: "new.md", status: "added" }, { path: "old.md", status: "deleted" }];
      expect(await repo.listPublicStagedChanges()).toEqual(expected);
      const read = vault.read.bind(vault);
      vault.read = path => path === "new.md" ? Promise.reject(new Error("unreadable")) : read(path);
      await expect(repo.stageManagedEventPath("new.md")).rejects.toThrow(/new.md/);
      expect(await repo.listPublicStagedChanges()).toEqual(expected);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("repairs an older mobile index without publishing phantom deletions or losing genuine local edits", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-mobile-lag-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      const manifest = ".team/assets-manifest.json";
      await vault.write(manifest, encode(serializeManifest(createEmptyManifest())));
      await vault.write("remove.md", encode("old"));
      await vault.write("edit.md", encode("before"));
      await repo.commit("Phone baseline");
      const oldIndex = await vault.read(".git/index");
      const updated = createEmptyManifest();
      const hash = await sha256Hex("image");
      updated.files[assetPathForHash(hash, "png")] = { sha256: hash, mime: "image/png", size: 5, uploadedAt: new Date().toISOString(), uploadedBy: "pc" };
      await vault.write(manifest, encode(serializeManifest(updated)));
      await vault.write("书库/新书.md", encode("new on PC"));
      const head = await repo.commit("PC publishes a book and its cover");
      await vault.write(".git/index", oldIndex);
      await vault.remove("remove.md");
      await repo.stageManagedEventPath("remove.md");
      await vault.write("edit.md", encode("phone"));
      await repo.stageManagedEventPath("edit.md");
      const reopened = new GitRepository(vault, settings(), logger, ".obsidian");
      expect(await reopened.listPublicStagedChanges()).toHaveLength(4);
      expect(await reopened.listPublicStagedChanges(true)).toEqual([
        { path: "edit.md", status: "modified" }, { path: "remove.md", status: "deleted" }
      ]);
      expect(await reopened.headOid()).toBe(head);
      const commit = await reopened.commitStaged("Only genuine edits");
      expect(await reopened.readRevision(commit!, "书库/新书.md")).toBe("new on PC");
      expect(await reopened.readRevision(commit!, manifest)).toBe(serializeManifest(updated));
      expect(await reopened.readRevision(commit!, "edit.md")).toBe("phone");
      expect(await reopened.readHeadFile("remove.md")).toBeUndefined();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each(["index", "worktree", "concurrent stage"])("keeps HEAD and resumes a partial PC update after a failed %s write", async failure => {
    const root = await mkdtemp(join(tmpdir(), "team-core-index-loss-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      await vault.write("A.md", encode("base"));
      const base = await repo.commit("Base");
      await git.branch({ fs: repo.fs, dir: "", ref: "pc" });
      await git.checkout({ fs: repo.fs, dir: "", ref: "pc" });
      await vault.write("A.md", encode("newer"));
      await vault.write("书库/B.md", encode("book"));
      const pc = await repo.commit("PC update");
      await git.checkout({ fs: repo.fs, dir: "", ref: "main" });
      const rename = vault.rename.bind(vault);
      let writes = 0;
      const write = vault.write.bind(vault);
      vault.write = async (path, data) => {
        if (path === "书库/B.md") {
          if (failure === "worktree") return;
          if (failure === "concurrent stage") {
            await write("local.md", encode("new local note"));
            await repo.stageManagedEventPath("local.md");
          }
        }
        await write(path, data);
      };
      vault.rename = async (from, to) => {
        if (to === ".git/index" && ++writes === 1 && failure === "index") return vault.remove(from);
        await rename(from, to);
      };
      await expect(repo.integrateCommit(base!, pc!)).rejects.toThrow(/索引写入后校验失败|文件写入后校验失败|索引已变化/);
      expect(await repo.headOid()).toBe(base);
      expect(decode(await vault.read("A.md"))).toBe("newer");
      vault.write = write;
      const reopened = new GitRepository(vault, settings(), logger, ".obsidian");
      await reopened.integrateCommit(base!, pc!);
      expect(writes).toBe(failure === "worktree" ? 1 : 2);
      expect(await reopened.headOid()).toBe(pc);
      expect(decode(await vault.read("书库/B.md"))).toBe("book");
      if (failure === "concurrent stage") {
        expect(await reopened.listPublicStagedChanges()).toEqual([{ path: "local.md", status: "added" }]);
      } else {
        expect(await reopened.listPublicStagedChanges()).toEqual([]);
        expect(await reopened.commitStaged("Nothing to publish")).toBeUndefined();
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each(["rename gap","corrupt"])("repairs the index before snapshotting a resumed integration: %s",async reason=>{
    const root=await mkdtemp(join(tmpdir(),"team-core-index-restore-"));
    try {
      const vault=new NodeVault(root),repo=new GitRepository(vault,settings(),logger,".obsidian");
      await repo.init();
      await vault.write("A.md",encode("base"));const base=await repo.commit("base");
      await git.branch({fs:repo.fs,dir:"",ref:"other"});
      await git.checkout({fs:repo.fs,dir:"",ref:"other"});
      await vault.write("B.md",encode("new"));const next=await repo.commit("next");
      await git.checkout({fs:repo.fs,dir:"",ref:"main"});
      for (let i=0;i<2;i++) {
        if (reason==="rename gap") await vault.rename(".git/index",".git/.index.tc-backup.lock");
        else await vault.write(".git/index",new ArrayBuffer(0));
        await new GitRepository(vault,settings(),logger,".obsidian").integrateCommit(base!,next!);
        expect(await repo.headOid()).toBe(next);
        expect(await vault.exists(".git/.index.tc-backup.lock")).toBe(false);
        expect(await repo.listPublicStagedChanges()).toEqual([]);
        expect(decode(await vault.read("B.md"))).toBe("new");
      }
    } finally {await rm(root,{recursive:true,force:true});}
  });

  it.each([true,false])("restages a recreated file without showing a deletion (startup=%s)",async startup=>{
    const root=await mkdtemp(join(tmpdir(),"team-core-restage-"));
    try {
      const vault=new NodeVault(root),cfg=settings(),repo=new GitRepository(vault,cfg,logger,".obsidian");
      await repo.init();await repo.ensureRemote();
      await vault.write("book.md",encode("original"));await repo.commit("base");
      await vault.remove("book.md");await repo.stageManagedEventPath("book.md");
      await vault.write("book.md",encode("replacement"));
      const sync=new SyncCoordinator(coordinatorTestApp(vault),()=>cfg,{onSnapshot(){},onNotice(){},onRestartRequired(){},onPrivateSyncState(){}},logger);
      if(startup){await sync.refreshState();expect(sync.snapshot().state).not.toBe("error");}
      expect((await sync.getLocalChangeSnapshot()).publicChanges).toContainEqual(expect.objectContaining({path:"book.md",status:"modified"}));
      const commit=await repo.commitStaged("replacement");
      expect(await repo.readRevision(commit!,"book.md")).toBe("replacement");
    } finally {await rm(root,{recursive:true,force:true});}
  });

  it("blocks a staged deletion when a different file reappears before committing", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-reappeared-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      await vault.write("book.md", encode("base"));
      const head = await repo.commit("Base");
      await vault.remove("book.md");
      await repo.stageManagedEventPath("book.md");
      await vault.write("book.md", encode("new local edit"));
      await expect(repo.commitStaged("Stale deletion")).rejects.toThrow(/保护新修改/);
      expect(await repo.headOid()).toBe(head);
      expect(decode(await vault.read("book.md"))).toBe("new local edit");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("uses the index as a durable public-change journal", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-index-journal-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      await vault.write("notes/plan.md", encode("before\n"));
      await repo.commit("Base");

      await vault.write("notes/plan.md", encode("after\n"));
      await repo.stageManagedEventPath("notes/plan.md");
      expect(await repo.listPublicStagedChanges()).toEqual([{ path: "notes/plan.md", status: "modified" }]);
      expect(await repo.hasStagedPublicChanges()).toBe(true);
      const commit = await repo.commitStaged((changes) => `Update vault: ${changes.length} files`);
      if (!commit) throw new Error("Expected staged commit");
      expect((await git.readCommit({ fs: repo.fs, dir: "", oid: commit })).commit.message).toBe("Update vault: 1 files\n");
      expect(await repo.listPublicStagedChanges()).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("guards the bytes actually staged even after the working note is corrected", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-staged-guard-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      await vault.write("note.md", encode("original"));
      const base = await repo.commit("Base");
      await vault.write("note.md", encode("[[私人笔记/draft.md]]"));
      await repo.stageManagedEventPath("note.md");
      await vault.write("note.md", encode("corrected"));
      await expect(repo.commitStaged("Unsafe")).rejects.toThrow(/公共笔记引用/);
      expect(await repo.headOid()).toBe(base);
      expect(decode(await vault.read("note.md"))).toBe("corrected");
      await repo.stageManagedEventPath("note.md");
      const published = await repo.commitStaged("Corrected");
      expect(await repo.readRevision(published!, "note.md")).toBe("corrected");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("discards one public change without reverting another local file", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-discard-one-change-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      await vault.write("notes/restore.md", encode("baseline"));
      await vault.write("notes/keep.md", encode("baseline keep"));
      await repo.commit("Base");
      await vault.write("notes/restore.md", encode("local change"));
      await vault.write("notes/keep.md", encode("keep local change"));
      await repo.stageManagedEventPath("notes/restore.md");
      await repo.stageManagedEventPath("notes/keep.md");
      await expect(repo.discardManagedPathChange("notes/restore.md")).resolves.toBe("restored");
      expect(decode(await vault.read("notes/restore.md"))).toBe("baseline");
      expect(await repo.listPublicStagedChanges()).toEqual([{ path: "notes/keep.md", status: "modified" }]);
      await vault.write("notes/new.md", encode("uncommitted"));
      await repo.stageManagedEventPath("notes/new.md");
      await expect(repo.discardManagedPathChange("notes/new.md")).resolves.toBe("removed");
      expect(await vault.exists("notes/new.md")).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not commit a staged private file alongside an indexed public event", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-index-boundary-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      await vault.write("notes/base.md", encode("base\n"));
      await repo.commit("Base");
      await vault.write("私人笔记/secret.md", encode("secret\n"));
      await git.add({ fs: repo.fs, dir: "", filepath: "私人笔记/secret.md" });
      await vault.write("notes/base.md", encode("updated\n"));
      await repo.stageManagedEventPath("notes/base.md");
      const base = await repo.headOid();
      const write = vault.write.bind(vault);
      const failure = vi.spyOn(vault, "write").mockImplementation((path, data) => path.startsWith(".git/.index.tc-tmp-")
        ? Promise.reject(new Error("disk full")) : write(path, data));
      try {
        await expect(repo.commitStaged("Boundary repair failed")).rejects.toThrow(/disk full/);
        expect(await repo.headOid()).toBe(base);
        expect(await git.listFiles({ fs: repo.fs, dir: "" })).toContain("私人笔记/secret.md");
      } finally { failure.mockRestore(); }
      const commit = await repo.commitStaged("Public update");
      if (!commit) throw new Error("Expected public commit");
      const tree = await git.listFiles({ fs: repo.fs, dir: "", ref: commit });
      expect(tree).toContain("notes/base.md");
      expect(tree).not.toContain("私人笔记/secret.md");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses Git's final worktree state to discard a move that returned home", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-actual-move-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      await vault.write("power/plan.md", encode("plan\n"));
      await repo.commit("Base");

      await vault.write("ml/plan.md", encode("plan\n"));
      await vault.remove("power/plan.md");
      expect(await repo.actualPublicMoves([{ from: "power/plan.md", to: "ml/plan.md" }]))
        .toEqual([{ from: "power/plan.md", to: "ml/plan.md" }]);
      expect(await repo.actualPublicDeletedPaths(["power/plan.md", "ml/plan.md"]))
        .toEqual(["power/plan.md"]);

      await vault.write("power/plan.md", encode("plan\n"));
      await vault.remove("ml/plan.md");
      expect(await repo.actualPublicMoves([{ from: "power/plan.md", to: "ml/plan.md" }])).toEqual([]);
      expect(await repo.actualPublicDeletedPaths(["power/plan.md", "ml/plan.md"]))
        .toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("restores only selected deleted paths from HEAD without reverting other edits", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-restore-selected-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      await vault.write("notes/restore.md", encode("restore this\n"));
      await vault.write("notes/keep.md", encode("keep base\n"));
      await repo.commit("Base");

      await vault.remove("notes/restore.md");
      await vault.write("notes/keep.md", encode("keep local edit\n"));

      expect(await repo.restoreManagedPathsFromHead(["notes/restore.md"])).toEqual(["notes/restore.md"]);
      expect(decode(await vault.read("notes/restore.md"))).toBe("restore this\n");
      await expect(repo.restoreManagedPathsFromHead(["notes/keep.md"])).rejects.toThrow(/已重新出现/);
      expect(decode(await vault.read("notes/keep.md"))).toBe("keep local edit\n");
      expect(await repo.hasUncommittedChanges()).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stages an event-derived public batch without enumerating private folders", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-fast-stage-"));
    try {
      const initial = new NodeVault(root);
      const bootstrap = new GitRepository(initial, settings(), logger, ".obsidian");
      await bootstrap.init();
      await initial.write("notes/a.md", encode("before"));
      await bootstrap.commit("Base");
      await initial.write("私人笔记/deep/one.md", encode("private"));
      const vault = new ListCountingVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await vault.write("notes/a.md", encode("after"));
      vault.listed.length = 0;
      await repo.commit("Incremental", [], ["notes/a.md"]);
      // isomorphic-git reads the Vault root to resolve the requested path,
      // but its filtered status walk must not descend into private notes.
      expect(vault.listed.some((path) => path.startsWith("私人笔记/"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("materializes a remote merge without enumerating private folders", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-fast-merge-"));
    try {
      await createDivergence(root, { "base.md": "base\n" }, { "local.md": "local\n" }, { "remote.md": "remote\n" });
      const seeded = new NodeVault(root);
      await seeded.write("私人笔记/nested/secret.md", encode("private"));
      const vault = new ListCountingVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      vault.listed.length = 0;
      expect(await repo.mergeRemote()).toEqual({ merged: true, conflicts: [] });
      expect(decode(await vault.read("remote.md"))).toBe("remote\n");
      expect(vault.listed.some((path) => path === "私人笔记" || path.startsWith("私人笔记/"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])("resumes a partial branch integration without overwriting an intervening edit (stash=%s)", async withStash => {
    const root = await mkdtemp(join(tmpdir(), "team-core-integration-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      await vault.write("A.md", encode("base a"));
      await vault.write("B.md", encode("base b"));
      const base = await repo.commit("Base");
      await git.branch({ fs: repo.fs, dir: "", ref: "remote" });
      await git.checkout({ fs: repo.fs, dir: "", ref: "remote" });
      await vault.write("A.md", encode("remote a"));
      await vault.remove("B.md");
      const target = await repo.commit("Remote");
      if (!base || !target) throw new Error("Missing fixture commits");
      await git.checkout({ fs: repo.fs, dir: "", ref: "main" });
      await git.writeRef({ fs: repo.fs, dir: "", ref: "refs/remotes/origin/main", value: target, force: true });
      const id = "f".repeat(24);
      if (withStash) {
        await vault.write("draft.md", encode("local"));
        await repo.stageManagedEventPath("draft.md");
      }
      const stashOid = withStash ? await repo.createTeamCoreStash(id) : undefined;
      let current = settings({ lazyAttachments: false });
      await expect(repo.mergeRemote(async (baseOid, remoteOid) => {
        current = mergeSettings({ ...current, publicSyncTransaction: { version: 1, id, phase: "integrating", baseOid, remoteOid, stashOid, startedAt: new Date().toISOString() } });
        await vault.write("B.md", encode("new local edit"));
      })).rejects.toThrow(/文件已变化/);
      expect(await repo.headOid()).toBe(base);
      expect(decode(await vault.read("A.md"))).toBe("remote a");
      const reload = () => new SyncCoordinator(coordinatorTestApp(vault), () => current, {
        onSnapshot() {}, onNotice() {}, onRestartRequired() {}, onPrivateSyncState() {}
      }, logger);
      await expect(reload().recoverPublicSyncTransaction()).rejects.toThrow(/文件已变化/);
      expect(current.publicSyncTransaction?.phase).toBe("integrating");
      expect(decode(await vault.read("B.md"))).toBe("new local edit");
      await repo.stageManagedEventPath("B.md");
      await vault.write("B.md", encode("base b"));
      await expect(reload().recoverPublicSyncTransaction()).rejects.toThrow(/索引已变化/);
      expect(await repo.headOid()).toBe(base);
      expect(await repo.listPublicStagedChanges()).toContainEqual({ path: "B.md", status: "modified" });
      expect(decode(await vault.read("B.md"))).toBe("base b");
      await repo.stageManagedEventPath("B.md");
      await reload().recoverPublicSyncTransaction();
      expect(current.publicSyncTransaction).toBeUndefined();
      expect(await repo.headOid()).toBe(target);
      expect(await vault.exists("B.md")).toBe(false);
      if (withStash) expect(decode(await vault.read("draft.md"))).toBe("local");
      expect(await repo.findTeamCoreStash(id)).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("checkpoints only the public index and protects newer worktree edits during parking", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-stash-drift-"));
    try {
      const vault = new CountingVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      await vault.write("local.md", encode("base"));
      await vault.write("other.md", encode("untouched"));
      const base = await repo.commit("Base");
      await vault.write("私人笔记/draft.md", encode("private"));
      await vault.write("local.md", encode("staged"));
      await repo.stageManagedEventPath("local.md");
      await vault.write("local.md", encode("newer"));
      vault.reads.length = 0;
      const id = "a".repeat(24);
      await expect(repo.createTeamCoreStash(id)).rejects.toThrow(/文件已变化/);
      expect(vault.reads).not.toContain("other.md");
      expect(vault.reads).not.toContain("私人笔记/draft.md");
      const oid = await repo.findTeamCoreStash(id, undefined, base);
      expect(await repo.readRevision(oid!, "local.md")).toBe("staged");
      expect(decode(await vault.read("local.md"))).toBe("newer");
      expect(await repo.headOid()).toBe(base);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("merges independent layout fields on the same JSON line in a public board", async()=>{
    const root=await mkdtemp(join(tmpdir(),"team-core-board-git-"));
    try {
      const vault=new NodeVault(root);
      const repo=new GitRepository(vault,settings(),logger,".obsidian");
      const board=(width:number,collapse:boolean)=>encode(`---\nkanban-plugin: board\n---\n## A\n- [ ] 待读\n%% kanban:settings\n\`\`\`\n${JSON.stringify({"lane-widths":{A:width},"list-collapse":[collapse]})}\n\`\`\`\n%%\n`);
      await repo.init();
      await vault.write("board.md",board(240,false));
      await repo.commit("Base");
      await git.branch({fs:repo.fs,dir:"",ref:"other"});
      await git.checkout({fs:repo.fs,dir:"",ref:"other"});
      await vault.write("board.md",board(320,false));
      await repo.stageManagedEventPath("board.md");
      const other=await repo.commitStaged("Resize");
      if (!other) throw new Error("Expected commit");
      await git.checkout({fs:repo.fs,dir:"",ref:"main"});
      await vault.write("board.md",board(240,true));
      await repo.stageManagedEventPath("board.md");
      expect(await repo.commitStaged("Collapse")).toBeDefined();
      await git.writeRef({fs:repo.fs,dir:"",ref:"refs/remotes/origin/main",value:other,force:true});
      expect(await repo.mergeRemote()).toEqual({merged:true,conflicts:[]});
      expect(await vault.read("board.md")).toEqual(board(320,true));
      expect(await repo.listPublicStagedChanges()).toEqual([]);
    } finally {await rm(root,{recursive:true,force:true});}
  });

  it("parks a safe staged change, merges remote work, and restores the local index", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-pull-first-stash-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      await vault.write("notes/local.md", encode("base\n"));
      await vault.write("notes/remote.md", encode("base\n"));
      await repo.commit("Base");
      await git.branch({ fs: repo.fs, dir: "", ref: "remote" });

      await git.checkout({ fs: repo.fs, dir: "", ref: "remote" });
      await vault.write("notes/remote.md", encode("remote update\n"));
      const remoteCommit = await repo.commit("Remote update");
      if (!remoteCommit) throw new Error("Expected remote commit");

      await git.checkout({ fs: repo.fs, dir: "", ref: "main" });
      await vault.write("notes/local.md", encode("local update\n"));
      await repo.stageManagedEventPath("notes/local.md");
      await git.writeRef({ fs: repo.fs, dir: "", ref: "refs/remotes/origin/main", value: remoteCommit, force: true });

      expect(await repo.assessPullFirstStash()).toEqual({ remoteChanged: true, canStash: true });
      const transactionId = "0123456789abcdef01234567";
      const stashOid = await repo.createTeamCoreStash(transactionId);
      expect(await repo.listPublicStagedChanges()).toEqual([]);
      expect(await repo.mergeRemote()).toEqual({ merged: true, conflicts: [] });
      expect(decode(await vault.read("notes/remote.md"))).toBe("remote update\n");
      // A fresh adapter instance represents an Obsidian reload between the
      // remote merge and local-change replay.
      const reloaded = new GitRepository(vault, settings(), logger, ".obsidian");
      expect(await reloaded.findTeamCoreStash(transactionId, stashOid)).toBe(stashOid);
      const replay = await reloaded.planTeamCoreStashReplay(transactionId, stashOid);
      expect(replay.conflicts).toEqual([]);
      expect(replay.mergedOid).toMatch(/^[0-9a-f]{40}$/);
      await reloaded.applyTeamCoreMergedSnapshot(replay.mergedOid as string);
      expect(await reloaded.isTeamCoreMergedSnapshotApplied(replay.mergedOid as string)).toBe(true);
      expect(decode(await vault.read("notes/local.md"))).toBe("local update\n");
      expect(await reloaded.listPublicStagedChanges()).toEqual([{ path: "notes/local.md", status: "modified" }]);
      await reloaded.dropTeamCoreStash(transactionId, stashOid);
      await expect(reloaded.findTeamCoreStash(transactionId, stashOid)).resolves.toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["stashed", "restoring", "restored"] as const)("preserves newer edits on restart after %s, including a staged deletion", async phase => {
    const root = await mkdtemp(join(tmpdir(), "team-core-protected-replay-"));
    try {
      const vault = new NodeVault(root);
      const current = settings({ gitUsername: "recovery-user" });
      const repo = new GitRepository(vault, current, logger, ".obsidian");
      await repo.init();
      await vault.write("A.md", encode("base"));
      await vault.write("B.md", encode("delete"));
      const baseOid = await repo.commit("Base");
      if (!baseOid) throw new Error("Expected base");
      await vault.write("A.md", encode("checkpoint"));
      await vault.remove("B.md");
      await repo.stageManagedEventPath("A.md");
      await repo.stageManagedEventPath("B.md");
      const id = "a".repeat(24);
      const stashOid = await repo.createTeamCoreStash(id);
      if (phase === "restored") await repo.applyTeamCoreStash(id, stashOid);
      current.publicSyncTransaction = { version: 1, phase, id, baseOid, stashOid, startedAt: new Date().toISOString() };
      await vault.write("A.md", encode("later edit"));
      const save = vi.fn(async () => {});
      const sync = new SyncCoordinator(coordinatorTestApp(vault), () => current, {
        onSnapshot() {}, onNotice() {}, onRestartRequired() {}, onPrivateSyncState() {}, onPublicSyncTransaction: save
      }, logger);
      if (phase !== "restored") {
        await expect(sync.recoverPublicSyncTransaction()).rejects.toThrow(/文件已变化/);
        expect(decode(await vault.read("A.md"))).toBe("later edit");
        expect(await repo.findTeamCoreStash(id, stashOid)).toBe(stashOid);
        expect(current.publicSyncTransaction?.phase).toBe("restoring");
        await vault.write("A.md", encode("base"));
      } else {
        save.mockRejectedValueOnce(new Error("journal write failed"));
        await expect(sync.recoverPublicSyncTransaction()).rejects.toThrow("journal write failed");
        expect(current.publicSyncTransaction?.phase).toBe("restored");
      }
      await sync.recoverPublicSyncTransaction();
      expect(decode(await vault.read("A.md"))).toBe(phase === "restored" ? "later edit" : "checkpoint");
      expect(await vault.exists("B.md")).toBe(false);
      expect(current.publicSyncTransaction).toBeUndefined();
      expect(await repo.findTeamCoreStash(id, stashOid)).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("recovers an interrupted multi-file pull-first replay and clears its checkpoint", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-pull-first-recovery-"));
    try {
      const vault = new NodeVault(root);
      const baseSettings = settings({ gitUsername: "recovery-user" });
      const repo = new GitRepository(vault, baseSettings, logger, ".obsidian");
      await repo.init();
      await vault.write("notes/local-a.md", encode("base a\n"));
      await vault.write("notes/local-b.md", encode("base b\n"));
      await vault.write("notes/remote.md", encode("base remote\n"));
      await repo.commit("Base");
      await git.branch({ fs: repo.fs, dir: "", ref: "remote" });

      await git.checkout({ fs: repo.fs, dir: "", ref: "remote" });
      await vault.write("notes/remote.md", encode("remote update\n"));
      await vault.write("notes/remote-new.md", encode("PC only\n"));
      const remoteCommit = await repo.commit("Remote update");
      if (!remoteCommit) throw new Error("Expected remote commit");

      await git.checkout({ fs: repo.fs, dir: "", ref: "main" });
      await vault.write("notes/local-a.md", encode("local a update\n"));
      await vault.write("notes/local-b.md", encode("local b update\n"));
      await repo.stageManagedEventPath("notes/local-a.md");
      await repo.stageManagedEventPath("notes/local-b.md");
      await git.writeRef({ fs: repo.fs, dir: "", ref: "refs/remotes/origin/main", value: remoteCommit, force: true });

      const transactionId = "d123456789abcdef01234567";
      const baseOid = await repo.headOid() as string;
      const stashOid = await repo.createTeamCoreStash(transactionId);
      const prePullIndex = await vault.read(".git/index");
      expect(await repo.mergeRemote()).toEqual({ merged: true, conflicts: [] });
      const replay = await repo.planTeamCoreStashReplay(transactionId, stashOid);
      expect(replay.conflicts).toEqual([]);
      expect(replay.mergedOid).toMatch(/^[0-9a-f]{40}$/);
      expect(decode(await vault.read("notes/remote.md"))).toBe("remote update\n");

      const interrupted = settings({
        gitUsername: "recovery-user",
        publicSyncTransaction: {
          version: 1,
          id: transactionId,
          baseOid,
          phase: "restoring",
          startedAt: "2026-12-10T00:00:00.000Z",
          stashOid,
          remoteOid: await repo.headOid() as string,
          mergedOid: replay.mergedOid
        }
      });
      const notices: string[] = [];
      const coordinator = new SyncCoordinator(coordinatorTestApp(vault), () => interrupted, {
        onSnapshot() {},
        onNotice: (message) => notices.push(message),
        onRestartRequired() {},
        onPrivateSyncState() {}
      }, logger);

      const checkpoint = interrupted.publicSyncTransaction!;
      interrupted.publicSyncTransaction = { ...checkpoint, phase: "restored", stashOid: remoteCommit };
      await expect(coordinator.recoverPublicSyncTransaction()).rejects.toThrow(/暂存与事务记录不匹配/);
      interrupted.publicSyncTransaction = { ...checkpoint, mergedOid: baseOid };
      await expect(coordinator.recoverPublicSyncTransaction()).rejects.toThrow(/合并快照与同步暂存不匹配/);
      interrupted.publicSyncTransaction = { ...checkpoint, mergedOid: remoteCommit };
      await expect(coordinator.recoverPublicSyncTransaction()).rejects.toThrow(/合并快照与同步暂存不匹配/);
      expect(await repo.findTeamCoreStash(transactionId)).toBe(stashOid);
      expect(decode(await vault.read("notes/remote.md"))).toBe("remote update\n");
      interrupted.publicSyncTransaction = checkpoint;
      // Old clients could persist the new HEAD but miss remote-only entries.
      // Refuse a third worktree version, then repair from the recorded pair.
      await vault.write(".git/index", prePullIndex);
      await vault.write("notes/remote-new.md", encode("later phone edit\n"));
      await expect(coordinator.recoverPublicSyncTransaction()).rejects.toThrow(/本地文件已变化/);
      expect(decode(await vault.read("notes/remote-new.md"))).toBe("later phone edit\n");
      expect(await repo.findTeamCoreStash(transactionId)).toBe(stashOid);
      await vault.write("notes/remote-new.md", encode("PC only\n"));
      await coordinator.recoverPublicSyncTransaction();

      expect(interrupted.publicSyncTransaction).toBeUndefined();
      expect(await repo.findTeamCoreStash(transactionId, stashOid)).toBeUndefined();
      expect(decode(await vault.read("notes/local-a.md"))).toBe("local a update\n");
      expect(decode(await vault.read("notes/local-b.md"))).toBe("local b update\n");
      expect(decode(await vault.read("notes/remote.md"))).toBe("remote update\n");
      expect(await repo.listPublicStagedChanges()).toEqual([
        { path: "notes/local-a.md", status: "modified" },
        { path: "notes/local-b.md", status: "modified" }
      ]);
      expect(notices).toContain("已继续完成上次中断的远端合并，并恢复本地待同步修改。");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("collapses an identical same-path update after replaying it onto the fetched remote", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-pull-first-overlap-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      await vault.write("notes/same.md", encode("version 1\n"));
      await repo.commit("Base");
      await git.branch({ fs: repo.fs, dir: "", ref: "remote" });

      await git.checkout({ fs: repo.fs, dir: "", ref: "remote" });
      await vault.write("notes/same.md", encode("version 2\n"));
      await repo.stageManagedEventPath("notes/same.md");
      const remoteCommit = await repo.commitStaged("Plugin update");
      if (!remoteCommit) throw new Error("Expected remote commit");

      await git.checkout({ fs: repo.fs, dir: "", ref: "main" });
      await vault.write("notes/same.md", encode("version 2\n"));
      await repo.stageManagedEventPath("notes/same.md");
      await git.writeRef({ fs: repo.fs, dir: "", ref: "refs/remotes/origin/main", value: remoteCommit, force: true });
      expect(await repo.assessPullFirstStash()).toEqual({ remoteChanged: true, canStash: true });
      const transactionId = "1123456789abcdef01234567";
      const stashOid = await repo.createTeamCoreStash(transactionId);
      expect(await repo.mergeRemote()).toEqual({ merged: true, conflicts: [] });
      const replay = await repo.planTeamCoreStashReplay(transactionId, stashOid);
      expect(replay.conflicts).toEqual([]);
      await repo.applyTeamCoreMergedSnapshot(replay.mergedOid as string);
      expect(await repo.listPublicStagedChanges()).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("three-way replays non-overlapping edits to different lines of the same file", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-pull-first-three-way-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      await vault.write("notes/shared.md", encode("first\nmiddle\nlast\n"));
      await repo.commit("Base");
      await git.branch({ fs: repo.fs, dir: "", ref: "remote" });

      await git.checkout({ fs: repo.fs, dir: "", ref: "remote" });
      await vault.write("notes/shared.md", encode("remote first\nmiddle\nlast\n"));
      const remoteCommit = await repo.commit("Remote update");
      if (!remoteCommit) throw new Error("Expected remote commit");

      await git.checkout({ fs: repo.fs, dir: "", ref: "main" });
      await vault.write("notes/shared.md", encode("first\nmiddle\nlocal last\n"));
      await repo.stageManagedEventPath("notes/shared.md");
      await git.writeRef({ fs: repo.fs, dir: "", ref: "refs/remotes/origin/main", value: remoteCommit, force: true });

      expect(await repo.assessPullFirstStash()).toEqual({ remoteChanged: true, canStash: true });
      const transactionId = "2123456789abcdef01234567";
      const stashOid = await repo.createTeamCoreStash(transactionId);
      expect(await repo.mergeRemote()).toEqual({ merged: true, conflicts: [] });
      const replay = await repo.planTeamCoreStashReplay(transactionId, stashOid);
      expect(replay.conflicts).toEqual([]);
      await repo.applyTeamCoreMergedSnapshot(replay.mergedOid as string);
      expect(decode(await vault.read("notes/shared.md"))).toBe("remote first\nmiddle\nlocal last\n");
      expect(await repo.listPublicStagedChanges()).toEqual([{ path: "notes/shared.md", status: "modified" }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])("resolves a same-line replay conflict without moving HEAD (restart=%s)", async restart => {
    const root = await mkdtemp(join(tmpdir(), "team-core-pull-first-conflict-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      await vault.write("notes/shared.md", encode("base\n"));
      await repo.commit("Base");
      await git.branch({ fs: repo.fs, dir: "", ref: "remote" });

      await git.checkout({ fs: repo.fs, dir: "", ref: "remote" });
      await vault.write("notes/shared.md", encode("remote\n"));
      const remoteCommit = await repo.commit("Remote update");
      if (!remoteCommit) throw new Error("Expected remote commit");

      await git.checkout({ fs: repo.fs, dir: "", ref: "main" });
      await vault.write("notes/shared.md", encode("local\n"));
      await repo.stageManagedEventPath("notes/shared.md");
      await git.writeRef({ fs: repo.fs, dir: "", ref: "refs/remotes/origin/main", value: remoteCommit, force: true });
      const baseOid = await repo.headOid() as string;
      const transactionId = "3123456789abcdef01234567";
      const stashOid = await repo.createTeamCoreStash(transactionId);
      expect(await repo.mergeRemote()).toEqual({ merged: true, conflicts: [] });
      const headBeforeResolution = await repo.headOid();

      const replay = await repo.planTeamCoreStashReplay(transactionId, stashOid);
      expect(replay.conflicts).toEqual(["notes/shared.md"]);
      const session = await repo.getConflictEditorSession();
      expect(session.files).toEqual([{ path: "notes/shared.md", base: "base\n", local: "local\n", remote: "remote\n" }]);
      const resolutions = [{ path: "notes/shared.md", content: "combined\n" }];
      if (restart) {
        const current = settings({ publicSyncTransaction: { id: transactionId, version: 1, baseOid, remoteOid: remoteCommit,
          stashOid, phase: "conflict", startedAt: new Date().toISOString() } });
        const reload = () => new SyncCoordinator(coordinatorTestApp(vault), () => current, {
          onSnapshot() {}, onNotice() {}, onRestartRequired() {}, onPrivateSyncState() {}
        }, logger);
        const original = current.publicSyncTransaction!;
        current.publicSyncTransaction = { ...original, remoteOid: baseOid };
        await expect(reload().recoverPublicSyncTransaction()).rejects.toThrow(/冲突记录与同步事务不匹配/);
        await expect(reload().resolveConflicts(resolutions)).rejects.toThrow(/冲突记录与同步事务不匹配/);
        expect(await repo.conflictedFiles()).toEqual(["notes/shared.md"]);
        current.publicSyncTransaction = original;
        const fail = vi.spyOn(GitRepository.prototype, "applyTeamCoreMergedSnapshot").mockRejectedValueOnce(new Error("interrupted"));
        try { await expect(reload().resolveConflicts(resolutions)).rejects.toThrow("interrupted"); }
        finally { fail.mockRestore(); }
        expect(current.publicSyncTransaction).toMatchObject({ phase: "restoring", mergedOid: expect.stringMatching(/^[a-f0-9]{40}$/) });
        expect(decode(await vault.read("notes/shared.md"))).toBe("remote\n");
        await reload().recoverPublicSyncTransaction();
        expect(current.publicSyncTransaction).toBeUndefined();
        expect(await repo.conflictedFiles()).toEqual([]);
        expect(await repo.findTeamCoreStash(transactionId)).toBeUndefined();
      } else expect(await repo.resolveConflicts(resolutions)).toBe(headBeforeResolution);
      expect(await repo.headOid()).toBe(headBeforeResolution);
      expect(decode(await vault.read("notes/shared.md"))).toBe("combined\n");
      expect(await repo.listPublicStagedChanges()).toEqual([{ path: "notes/shared.md", status: "modified" }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses the merged tree whitelist while replaying simultaneous shared-plugin additions", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-pull-first-plugin-whitelist-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      const baseIgnore = updateSharedPluginsInGitignore("assets/\n私人笔记/\n", ".obsidian", []);
      await vault.write(".gitignore", encode(baseIgnore));
      await repo.commit("Base");
      await git.branch({ fs: repo.fs, dir: "", ref: "remote" });

      await git.checkout({ fs: repo.fs, dir: "", ref: "remote" });
      await vault.write(".gitignore", encode(updateSharedPluginsInGitignore(baseIgnore, ".obsidian", ["calendar"])));
      await vault.write(".obsidian/plugins/calendar/main.js", encode("calendar remote\n"));
      const remoteCommit = await repo.commit("Add calendar");
      if (!remoteCommit) throw new Error("Expected remote commit");

      await git.checkout({ fs: repo.fs, dir: "", ref: "main" });
      await vault.write(".gitignore", encode(updateSharedPluginsInGitignore(baseIgnore, ".obsidian", ["dataview"])));
      await vault.write(".obsidian/plugins/dataview/main.js", encode("dataview local\n"));
      await repo.stageManagedEventPath(".gitignore");
      await repo.stageManagedEventPath(".obsidian/plugins/dataview/main.js");
      await git.writeRef({ fs: repo.fs, dir: "", ref: "refs/remotes/origin/main", value: remoteCommit, force: true });

      const transactionId = "4123456789abcdef01234567";
      const stashOid = await repo.createTeamCoreStash(transactionId);
      expect(await repo.mergeRemote()).toEqual({ merged: true, conflicts: [] });
      const replay = await repo.planTeamCoreStashReplay(transactionId, stashOid);
      expect(replay.conflicts).toEqual([]);
      await repo.applyTeamCoreMergedSnapshot(replay.mergedOid as string);

      expect(readSharedPluginIdsFromGitignore(decode(await vault.read(".gitignore")), ".obsidian")).toEqual(["calendar", "dataview"]);
      expect(decode(await vault.read(".obsidian/plugins/calendar/main.js"))).toBe("calendar remote\n");
      expect(decode(await vault.read(".obsidian/plugins/dataview/main.js"))).toBe("dataview local\n");
      expect((await repo.listPublicStagedChanges()).map((change) => change.path)).toEqual([
        ".gitignore",
        ".obsidian/plugins/dataview/main.js"
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not read personal plugin files for a remote Markdown-only merge", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-fast-personal-plugin-merge-"));
    try {
      await createDivergence(root, { "base.md": "base\n" }, { "local.md": "local\n" }, { "remote.md": "remote\n" });
      const seeded = new NodeVault(root);
      await seeded.write(".obsidian/plugins/personal/cache.bin", encode("local-only plugin cache"));
      const vault = new CountingVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      vault.reads.length = 0;
      expect(await repo.mergeRemote()).toEqual({ merged: true, conflicts: [] });
      expect(vault.reads.some((path) => path.startsWith(".obsidian/plugins/personal/"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("removes a staged-only private blob before committing an unrelated public change", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-staged-private-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      await vault.write("notes/base.md", encode("base"));
      await repo.commit("Base");
      await writeFile(join(root, "private-index-source"), "do not publish");
      const { stdout } = await execFileAsync("git", ["-C", root, "hash-object", "-w", "private-index-source"]);
      await rm(join(root, "private-index-source"));
      await execFileAsync("git", ["-C", root, "update-index", "--add", "--cacheinfo", `100644,${stdout.trim()},私人笔记/staged-only.md`]);
      await vault.write("notes/public.md", encode("safe public change"));
      await repo.commit("Public change");
      const files = await git.listFiles({ fs: repo.fs, dir: "", ref: "HEAD" });
      expect(files).toContain("notes/public.md");
      expect(files).not.toContain("私人笔记/staged-only.md");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stages every file in selected plugin folders and keeps unselected folders local", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-plugins-"));
    try {
      const vault = new NodeVault(root);
      const shared = new GitRepository(vault, settings(), logger, ".obsidian", ["calendar"]);
      await shared.init();
      await shared.ensureRemote();
      await shared.ensureGitignore();
      await vault.write(".obsidian/plugins/calendar/main.js", encode("calendar"));
      await vault.write(".obsidian/plugins/calendar/manifest.json", encode("{}"));
      await vault.write(".obsidian/plugins/calendar/styles.css", encode(".x{}"));
      await vault.write(".obsidian/plugins/calendar/data.json", encode("{}"));
      await vault.write(".obsidian/plugins/calendar/extra.bin", encode("extra"));
      await vault.write(".obsidian/plugins/dataview/main.js", encode("personal"));
      await vault.write(".obsidian/plugins/team-core/data.json", encode("secret"));
      const generatedIgnore = decode(await vault.read(".gitignore"));
      expect(generatedIgnore).toContain(".obsidian/plugins/*\n");
      expect(generatedIgnore).toContain("!.obsidian/plugins/calendar/**\n");
      await shared.commit("Shared plugin");
      const files = await git.listFiles({ fs: shared.fs, dir: "", ref: "HEAD" });
      expect(files).toEqual(expect.arrayContaining([
        ".obsidian/plugins/calendar/main.js",
        ".obsidian/plugins/calendar/manifest.json",
        ".obsidian/plugins/calendar/styles.css",
        ".obsidian/plugins/calendar/data.json",
        ".obsidian/plugins/calendar/extra.bin"
      ]));
      expect(files).not.toContain(".obsidian/plugins/dataview/main.js");
      expect(files).not.toContain(".obsidian/plugins/team-core/data.json");

      const personal = new GitRepository(vault, settings(), logger, ".obsidian", []);
      await personal.ensureGitignore();
      expect(await personal.hasUncommittedChanges()).toBe(true);
      await personal.commit("Make plugin personal");
      const after = await git.listFiles({ fs: personal.fs, dir: "", ref: "HEAD" });
      expect(after.some((path) => path.startsWith(".obsidian/plugins/calendar/"))).toBe(false);
      expect(await vault.exists(".obsidian/plugins/calendar/main.js")).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reconciles direct writes from whitelisted plugins without staging Team Core settings", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-direct-plugin-config-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian", ["calendar"]);
      await repo.init();
      await repo.ensureGitignore();
      await vault.write(".obsidian/plugins/calendar/data.json", encode('{"weekStart":1}\n'));
      await vault.write(".obsidian/plugins/team-core/data.json", encode('{"gitPassword":"local-only"}\n'));
      await repo.commit("Base shared plugin configuration");
      expect(await readSharedPluginIdsFromGitignore(decode(await vault.read(".gitignore")), ".obsidian")).toEqual(["calendar"]);
      expect(await git.listFiles({ fs: repo.fs, dir: "", ref: "HEAD" })).toContain(".obsidian/plugins/calendar/data.json");
      const write = vi.spyOn(vault, "write");
      expect(await repo.stageSharedPluginWorktreeChanges()).toEqual([]);
      expect(write).not.toHaveBeenCalled();
      write.mockRestore();

      // Simulate a community plugin writing straight to its adapter rather
      // than through an Obsidian Vault event.
      await vault.write(".obsidian/plugins/calendar/data.json", encode('{"weekStart":0}\n'));
      await vault.write(".obsidian/plugins/team-core/data.json", encode('{"gitPassword":"still-local"}\n'));
      expect(await repo.stageSharedPluginWorktreeChanges()).toEqual([".obsidian/plugins/calendar/data.json"]);
      expect(await repo.listPublicStagedChanges()).toEqual([{ path: ".obsidian/plugins/calendar/data.json", status: "modified" }]);
      await repo.commitStaged("Sync shared plugin configuration");
      const files = await git.listFiles({ fs: repo.fs, dir: "", ref: "HEAD" });
      expect(files).toContain(".obsidian/plugins/calendar/data.json");
      expect(files).not.toContain(".obsidian/plugins/team-core/data.json");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fingerprints only whitelisted plugin worktree files for lightweight polling", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-shared-plugin-fingerprint-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian", ["calendar"]);
      await repo.init();
      await repo.ensureGitignore();
      await vault.write(".obsidian/plugins/calendar/data.json", encode('{"weekStart":1}\n'));
      await vault.write(".obsidian/plugins/team-core/data.json", encode('{"token":"local"}\n'));
      const before = await repo.sharedPluginWorktreeFingerprint();

      await vault.write(".obsidian/plugins/team-core/data.json", encode('{"token":"changed locally"}\n'));
      expect(await repo.sharedPluginWorktreeFingerprint()).toBe(before);

      await vault.write(".obsidian/plugins/calendar/data.json", encode('{"weekStart":10}\n'));
      expect(await repo.sharedPluginWorktreeFingerprint()).not.toBe(before);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("initializes, commits, reports history, and detects working-tree changes", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-git-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      expect(await git.getConfig({ fs: repo.fs, dir: "", path: "core.filemode" })).toBe(false);
      await repo.ensureRemote();
      await repo.ensureGitignore();
      const gitignore = new TextDecoder().decode(await vault.read(".gitignore"));
      expect(gitignore).toContain("私人笔记/\n");
      expect(gitignore).toContain(".trash/\n");
      expect(gitignore).not.toContain("Private/\n");
      expect(await repo.ensureGitignore()).toBe(false);
      expect(decode(await vault.read(".gitignore"))).toBe(gitignore);
      await vault.write("notes/readme.md", new TextEncoder().encode("first\n").buffer);
      await vault.write("私人笔记/秘密.md", new TextEncoder().encode("never sync\n").buffer);

      const first = await repo.commit("Initial vault");
      expect(first).toMatch(/^[0-9a-f]{40}$/);
      expect(await repo.hasUncommittedChanges()).toBe(false);

      // Older clients could leave a private path with a missing blob in the
      // Git index. It must not make an otherwise valid sync fail.
      await execFileAsync("git", ["-C", root, "update-index", "--add", "--cacheinfo", `100644,${"a".repeat(40)},私人笔记/旧索引.md`]);
      await expect(repo.hasUncommittedChanges()).resolves.toBe(false);
      await expect(repo.log("私人笔记/旧索引.md")).resolves.toEqual([]);
      await expect(repo.fileAuthors("私人笔记/旧索引.md")).resolves.toEqual([]);
      expect(await repo.commit("Private note must stay local")).toBeUndefined();

      // Team Core opts out of executable-bit tracking for knowledge-base
      // files and repairs an already staged same-blob mode-only entry.
      await execFileAsync("git", ["-C", root, "update-index", "--chmod=+x", "notes/readme.md"]);
      await repo.configureWorktreeMode();
      expect(await repo.listPublicWorktreeChanges()).toEqual([]);
      expect(await repo.hasManagedPathChanges(["notes/readme.md"])).toBe(false);
      expect(await repo.hasUncommittedChanges()).toBe(false);
      expect(await repo.recoverManagedWorktree()).toEqual({
        changedManagedPaths: [],
        pathsToStage: [],
        scannedFiles: 2,
        hasBoundaryRepair: false,
        hasChanges: false
      });

      await vault.write("notes/readme.md", new TextEncoder().encode("second\n").buffer);
      expect(await repo.hasManagedPathChanges(["notes/readme.md"])).toBe(true);
      expect(await repo.hasUncommittedChanges()).toBe(true);
      expect(await repo.listPublicWorktreeChanges()).toEqual([
        { path: "notes/readme.md", status: "modified" }
      ]);
      expect(await repo.recoverManagedWorktree()).toEqual({
        changedManagedPaths: ["notes/readme.md"],
        pathsToStage: ["notes/readme.md"],
        scannedFiles: 2,
        hasBoundaryRepair: false,
        hasChanges: true
      });
      const second = await repo.commit("Update note");
      expect(second).toMatch(/^[0-9a-f]{40}$/);

      const history = await repo.log("notes/readme.md", 10);
      expect(history).toHaveLength(2);
      expect(history[0]).toMatchObject({ message: "Update note", author: "Alice.Example", email: "alice.example@knowledgebase.local" });
      expect(history[0].parents).toEqual([first]);
      expect(await repo.fileAuthors("notes/readme.md")).toEqual(["Alice.Example"]);

      const untracked = "notes/新指南.md";
      await vault.write(untracked, encode("not committed yet\n"));
      await expect(repo.log(untracked, 1)).resolves.toEqual([]);
      await vault.remove(untracked);

      await vault.write("notes/readme.md", new TextEncoder().encode("third\n").buffer);
      const secondAuthor = new GitRepository(vault, settings({ gitUsername: "Bob.Example" }), logger, ".obsidian");
      await secondAuthor.commit("Second author update");
      expect(await secondAuthor.fileAuthors("notes/readme.md")).toEqual(["Alice.Example", "Bob.Example"]);
      expect((await secondAuthor.fileAuthorsIndex()).get("notes/readme.md")).toEqual(["Bob.Example", "Alice.Example"]);
      expect((await secondAuthor.fileAuthorsIndex()).has("私人笔记/秘密.md")).toBe(false);
      expect(await secondAuthor.fileAuthors("notes/missing.md")).toEqual([]);
      expect(await secondAuthor.logSince(Date.now() - 60_000)).toHaveLength(3);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not attribute remote document content to the user who created a merge commit", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-merge-authors-"));
    try {
      const vault = new NodeVault(root);
      const alice = new GitRepository(vault, settings({ gitUsername: "Alice" }), logger, ".obsidian");
      await alice.init();
      await vault.write("notes/shared.md", encode("base\n"));
      await alice.commit("Base");
      await git.branch({ fs: alice.fs, dir: "", ref: "remote" });

      await git.checkout({ fs: alice.fs, dir: "", ref: "remote" });
      await vault.write("notes/shared.md", encode("written by bob\n"));
      const bob = new GitRepository(vault, settings({ gitUsername: "Bob" }), logger, ".obsidian");
      const remoteCommit = await bob.commit("Bob edits shared note");
      if (!remoteCommit) throw new Error("Expected remote commit");

      await git.checkout({ fs: alice.fs, dir: "", ref: "main" });
      await vault.write("notes/local.md", encode("written by carol\n"));
      const carol = new GitRepository(vault, settings({ gitUsername: "Carol" }), logger, ".obsidian");
      await carol.commit("Carol adds another note");
      await git.writeRef({ fs: alice.fs, dir: "", ref: "refs/remotes/origin/main", value: remoteCommit, force: true });
      await expect(carol.mergeRemote()).resolves.toEqual({ merged: true, conflicts: [] });

      const head = await git.resolveRef({ fs: alice.fs, dir: "", ref: "HEAD" });
      expect((await git.readCommit({ fs: alice.fs, dir: "", oid: head })).commit.parent).toHaveLength(2);
      expect(await carol.fileAuthors("notes/shared.md")).toEqual(["Alice", "Bob"]);
      expect((await carol.fileAuthorsIndex()).get("notes/shared.md")).toEqual(["Bob", "Alice"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("attributes a document to the merger when a conflict resolution creates new content", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-merge-resolution-author-"));
    try {
      const { vault, repo, localCommit, remoteCommit } = await createDivergence(
        root,
        { "notes/shared.md": "base\n" },
        { "notes/shared.md": "local version\n" },
        { "notes/shared.md": "remote version\n" }
      );
      await vault.write("notes/shared.md", encode("merged by carol\n"));
      await git.add({ fs: repo.fs, dir: "", filepath: "notes/shared.md" });
      const mergeCommit = await git.commit({
        fs: repo.fs,
        dir: "",
        message: "Carol resolves conflict",
        parent: [localCommit, remoteCommit],
        author: { name: "Carol", email: "carol@example.test" },
        committer: { name: "Carol", email: "carol@example.test" }
      });
      expect((await git.readCommit({ fs: repo.fs, dir: "", oid: mergeCommit })).commit.parent).toHaveLength(2);
      expect(await repo.fileAuthors("notes/shared.md")).toEqual(["Alice.Example", "Carol"]);
      expect((await repo.fileAuthorsIndex()).get("notes/shared.md")).toEqual(["Carol", "Alice.Example"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("summarizes document, shared-plugin, and attachment changes without exposing implementation paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-commit-changes-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian", ["calendar"]);
      await repo.init();
      await repo.ensureGitignore();
      await vault.write("notes/readme.md", encode("base\n"));
      await vault.write(".obsidian/plugins/calendar/manifest.json", encode(JSON.stringify({ id: "calendar", name: "Calendar" })));
      await vault.write(".obsidian/plugins/calendar/main.js", encode("base plugin\n"));
      const first = await repo.commit("Initial shared content");
      if (!first) throw new Error("Expected initial commit");
      await expect(repo.commitChanges(first)).resolves.toMatchObject({
        markdownPaths: ["notes/readme.md"],
        pluginNames: ["Calendar"],
        attachmentDocumentPaths: []
      });

      await vault.write("notes/readme.md", encode("![[assets/image.png]]\n"));
      await vault.write(".obsidian/plugins/calendar/main.js", encode("updated plugin\n"));
      await vault.write(".team/assets-manifest.json", encode(serializeManifest(validateManifest({
        version: 1,
        files: {
          "assets/image.png": {
            sha256: "a".repeat(64),
            size: 12,
            mime: "image/png",
            uploadedAt: "2026-09-02T00:00:00.000Z",
            uploadedBy: "alice"
          }
        }
      }))));
      const second = await repo.commit("Update shared content");
      if (!second) throw new Error("Expected update commit");

      expect(await repo.commitChanges(second)).toMatchObject({
        markdownPaths: ["notes/readme.md"],
        documentChanges: [{
          path: "notes/readme.md",
          status: "modified",
          previousLineCount: 1,
          currentLineCount: 1
        }],
        pluginNames: ["Calendar"],
        pluginChanges: [{ name: "Calendar", changedFileCount: 1 }],
        attachmentDocumentPaths: ["notes/readme.md"],
        hasUnassociatedAttachmentChanges: false,
        sharedPluginStateChanged: false,
        fileAuthorsChanged: false,
        sharedPluginRulesChanged: false,
        hasOtherChanges: false
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a private draft publication path out of an in-flight commit", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-git-draft-exclusion-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      await vault.write("draft.md", encode("draft base\n"));
      await vault.write("normal.md", encode("normal base\n"));
      await repo.commit("Base");

      await vault.write("draft.md", encode("draft publishing\n"));
      await vault.write("normal.md", encode("normal changed\n"));
      expect(await repo.commit("Normal only", ["draft.md"])).toMatch(/^[0-9a-f]{40}$/);
      const head = await git.resolveRef({ fs: repo.fs, dir: "", ref: "HEAD" });
      expect(new TextDecoder().decode((await git.readBlob({ fs: repo.fs, dir: "", oid: head, filepath: "draft.md" })).blob)).toBe("draft base\n");
      expect(new TextDecoder().decode((await git.readBlob({ fs: repo.fs, dir: "", oid: head, filepath: "normal.md" })).blob)).toBe("normal changed\n");
      expect(await repo.hasUncommittedChanges()).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not leave selected plugin files as local changes after a clean remote merge", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-plugin-merge-state-"));
    try {
      const vault = new NodeVault(root);
      const sharedIds = ["calendar"];
      const repo = new GitRepository(vault, settings(), logger, ".obsidian", sharedIds);
      await repo.init();
      await repo.ensureGitignore();
      await vault.write(".obsidian/plugins/calendar/main.js", encode("calendar\n"));
      await repo.commit("Base plugin");
      await git.branch({ fs: repo.fs, dir: "", ref: "remote" });

      await git.checkout({ fs: repo.fs, dir: "", ref: "remote" });
      await vault.write(".obsidian/plugins/calendar/main.js", encode("calendar\n"));
      await vault.write("remote.md", encode("remote\n"));
      const remoteCommit = await repo.commit("Remote note");
      if (!remoteCommit) throw new Error("Expected a remote commit");

      await git.checkout({ fs: repo.fs, dir: "", ref: "main" });
      await git.writeRef({ fs: repo.fs, dir: "", ref: "refs/remotes/origin/main", value: remoteCommit, force: true });
      expect(await repo.mergeRemote()).toEqual({ merged: true, conflicts: [] });
      expect(await repo.hasUncommittedChanges()).toBe(false);
      expect(await vault.exists(".obsidian/plugins/calendar/main.js")).toBe(true);
      expect(await vault.exists("remote.md")).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a remote merge tree containing local-only configuration", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-forbidden-merge-tree-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      await vault.write("base.md", encode("base\n"));
      await repo.commit("Base");
      await git.branch({ fs: repo.fs, dir: "", ref: "remote" });
      await git.checkout({ fs: repo.fs, dir: "", ref: "remote" });
      await vault.write(".obsidian/app.json", encode("remote config\n"));
      await git.add({ fs: repo.fs, dir: "", filepath: ".obsidian/app.json" });
      const remoteCommit = await git.commit({
        fs: repo.fs,
        dir: "",
        message: "Forbidden remote config",
        author: { name: "Remote", email: "remote@example.test" }
      });
      await git.checkout({ fs: repo.fs, dir: "", ref: "main", force: true });
      await vault.write(".obsidian/app.json", encode("local config\n"));
      await git.writeRef({ fs: repo.fs, dir: "", ref: "refs/remotes/origin/main", value: remoteCommit, force: true });

      await expect(repo.mergeRemote()).rejects.toThrow("禁止同步路径");
      expect(decode(await vault.read(".obsidian/app.json"))).toBe("local config\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("untracks legacy forbidden paths without deleting their local files", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-untrack-forbidden-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      const paths = ["私人笔记/private.md", "assets/image.png", ".trash/deleted.md", ".obsidian/app.json", ".obsidian/plugins/team-core/data.json"];
      for (const path of paths) {
        await vault.write(path, encode(path));
        await git.add({ fs: repo.fs, dir: "", filepath: path });
      }
      await git.commit({ fs: repo.fs, dir: "", message: "Legacy forbidden paths", author: { name: "Old client", email: "old@example.test" } });

      expect(await repo.commit("Remove forbidden paths from Git")).toMatch(/^[0-9a-f]{40}$/);
      expect(await git.listFiles({ fs: repo.fs, dir: "", ref: "HEAD" })).toEqual([]);
      for (const path of paths) expect(await vault.exists(path)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("semantically merges independent public-plugin enablement changes", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-plugin-state-merge-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian", ["calendar", "dataview", "templater-obsidian"]);
      await repo.init();
      await writeSharedPluginState(vault, ["calendar"]);
      await repo.commit("Base plugin state");
      await git.branch({ fs: repo.fs, dir: "", ref: "remote" });

      await git.checkout({ fs: repo.fs, dir: "", ref: "remote" });
      await writeSharedPluginState(vault, ["calendar", "dataview"]);
      const remoteCommit = await repo.commit("Remote plugin state");
      if (!remoteCommit) throw new Error("Expected a remote commit");

      await git.checkout({ fs: repo.fs, dir: "", ref: "main" });
      await writeSharedPluginState(vault, ["calendar", "templater-obsidian"]);
      await repo.commit("Local plugin state");
      await git.writeRef({ fs: repo.fs, dir: "", ref: "refs/remotes/origin/main", value: remoteCommit, force: true });
      expect(await repo.mergeRemote()).toEqual({ merged: true, conflicts: [] });
      expect(await readSharedPluginState(vault)).toEqual(["calendar", "dataview", "templater-obsidian"]);
      expect(await repo.hasUncommittedChanges()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reconciles a diverged local branch and materializes the merged tree", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-merge-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();

      await vault.write("base.md", new TextEncoder().encode("base\n").buffer);
      await repo.commit("Base");
      await git.branch({ fs: repo.fs, dir: "", ref: "remote" });

      await git.checkout({ fs: repo.fs, dir: "", ref: "remote" });
      await vault.write("remote.md", new TextEncoder().encode("remote\n").buffer);
      const remoteCommit = await repo.commit("Remote change");
      expect(remoteCommit).toMatch(/^[0-9a-f]{40}$/);

      await git.checkout({ fs: repo.fs, dir: "", ref: "main" });
      await vault.write("local.md", new TextEncoder().encode("local\n").buffer);
      const localCommit = await repo.commit("Local change");
      expect(localCommit).toMatch(/^[0-9a-f]{40}$/);
      await git.writeRef({ fs: repo.fs, dir: "", ref: "refs/remotes/origin/main", value: remoteCommit, force: true });

      const result = await repo.mergeRemote();
      expect(result).toEqual({ merged: true, conflicts: [] });
      expect(await git.resolveRef({ fs: repo.fs, dir: "", ref: "HEAD" })).not.toBe(localCommit);
      expect(new TextDecoder().decode(await vault.read("remote.md"))).toBe("remote\n");
      expect(await repo.hasUncommittedChanges()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    {
      name: "same line changed differently",
      base: { "shared.md": "title\nbase\nend\n" },
      local: { "shared.md": "title\nlocal\nend\n" },
      remote: { "shared.md": "title\nremote\nend\n" },
      conflict: true
    },
    {
      name: "local modification and remote deletion",
      base: { "shared.md": "base\n", "anchor.md": "anchor\n" },
      local: { "shared.md": "local\n" },
      remote: { "shared.md": null },
      conflict: true
    },
    {
      name: "local deletion and remote modification",
      base: { "shared.md": "base\n", "anchor.md": "anchor\n" },
      local: { "shared.md": null },
      remote: { "shared.md": "remote\n" },
      conflict: true
    },
    {
      name: "same path added with different content",
      base: { "anchor.md": "anchor\n" },
      local: { "shared.md": "local\n" },
      remote: { "shared.md": "remote\n" },
      conflict: true
    },
    {
      name: "same path added with identical content",
      base: { "anchor.md": "anchor\n" },
      local: { "shared.md": "same\n" },
      remote: { "shared.md": "same\n" },
      conflict: false
    },
    {
      name: "different regions of one file",
      base: { "shared.md": "start\nbase one\nmiddle a\nmiddle b\nbase two\nend\n" },
      local: { "shared.md": "start\nlocal one\nmiddle a\nmiddle b\nbase two\nend\n" },
      remote: { "shared.md": "start\nbase one\nmiddle a\nmiddle b\nremote two\nend\n" },
      conflict: false
    }
  ])("handles $name conservatively", async ({ base, local, remote, conflict }) => {
    const root = await mkdtemp(join(tmpdir(), "team-core-conflict-"));
    try {
      const { vault, repo, localCommit, remoteCommit } = await createDivergence(root, base, local, remote);
      const result = await repo.mergeRemote();
      if (!conflict) {
        expect(result.conflicts).toEqual([]);
        expect(await repo.conflictedFiles()).toEqual([]);
        expect(await repo.hasUncommittedChanges()).toBe(false);
        return;
      }

      expect(result).toEqual({ merged: false, conflicts: ["shared.md"] });
      expect(await git.resolveRef({ fs: repo.fs, dir: "", ref: "HEAD" })).toBe(localCommit);
      expect(await repo.hasUncommittedChanges()).toBe(false);
      if (local["shared.md"] === null) expect(await vault.exists("shared.md")).toBe(false);
      else expect(decode(await vault.read("shared.md"))).toBe(local["shared.md"]);

      const reloaded = new GitRepository(vault, settings(), logger, ".obsidian");
      expect(await reloaded.conflictedFiles()).toEqual(["shared.md"]);
      expect(await reloaded.mergeRemote()).toEqual({ merged: false, conflicts: ["shared.md"] });
      expect(await reloaded.commit("Must not commit a blocked conflict")).toBeUndefined();
      expect(await git.resolveRef({ fs: reloaded.fs, dir: "", ref: "HEAD" })).toBe(localCommit);

      await git.commit({
        fs: reloaded.fs,
        dir: "",
        message: "Resolve conflict externally",
        parent: [localCommit, remoteCommit],
        author: { name: "Resolver", email: "resolver@example.test" },
        committer: { name: "Resolver", email: "resolver@example.test" }
      });
      expect(await reloaded.conflictedFiles()).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("loads all three conflict versions and creates a two-parent custom resolution", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-conflict-editor-"));
    try {
      const { vault, repo, localCommit, remoteCommit } = await createDivergence(
        root,
        { "shared.md": "title\nbase\n" },
        { "shared.md": "title\nlocal\n" },
        { "shared.md": "title\nremote\n" }
      );
      expect(await repo.mergeRemote()).toEqual({ merged: false, conflicts: ["shared.md"] });

      const session = await repo.getConflictEditorSession();
      expect(session).toMatchObject({
        localOid: localCommit,
        remoteOid: remoteCommit,
        files: [{ path: "shared.md", base: "title\nbase\n", local: "title\nlocal\n", remote: "title\nremote\n" }]
      });
      expect(session.baseOid).toMatch(/^[0-9a-f]{40}$/);
      await expect(repo.resolveConflicts([])).rejects.toThrow("每个冲突文件");
      await expect(repo.resolveConflicts([{ path: "shared.md", content: "[[私人笔记/draft.md]]" }])).rejects.toThrow(/公共笔记引用/);
      expect(await repo.headOid()).toBe(localCommit);
      expect(await repo.conflictedFiles()).toEqual(["shared.md"]);
      expect(decode(await vault.read("shared.md"))).toBe("title\nlocal\n");

      const oid = await repo.resolveConflicts([{ path: "shared.md", content: "title\ncombined\n" }]);
      const commit = await git.readCommit({ fs: repo.fs, dir: "", oid });
      expect(commit.commit.parent).toEqual([localCommit, remoteCommit]);
      expect(commit.commit.message.trim()).toBe("Resolve synchronization conflicts");
      expect(decode(await vault.read("shared.md"))).toBe("title\ncombined\n");
      expect(await repo.conflictedFiles()).toEqual([]);
      expect(await repo.hasUncommittedChanges()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps non-conflicting remote files when resolving one conflict", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-conflict-remote-files-"));
    try {
      const { vault, repo, localCommit, remoteCommit } = await createDivergence(
        root,
        { "shared.md": "title\nbase\n" },
        { "shared.md": "title\nlocal\n" },
        { "shared.md": "title\nremote\n", "remote-only.md": "must survive\n" }
      );
      expect(await repo.mergeRemote()).toEqual({ merged: false, conflicts: ["shared.md"] });
      const oid = await repo.resolveConflicts([{ path: "shared.md", content: "title\ncombined\n" }]);
      expect(decode(await vault.read("remote-only.md"))).toBe("must survive\n");
      expect((await git.readCommit({ fs: repo.fs, dir: "", oid })).commit.parent).toEqual([localCommit, remoteCommit]);
      expect((await git.listFiles({ fs: repo.fs, dir: "", ref: "HEAD" }))).toContain("remote-only.md");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("semantically merges independent public-plugin whitelist changes", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-gitignore-merge-"));
    try {
      const vault = new NodeVault(root);
      const repo = new GitRepository(vault, settings(), logger, ".obsidian");
      await repo.init();
      const base = updateSharedPluginsInGitignore("assets/\n私人笔记/\n", ".obsidian", []);
      await vault.write(".gitignore", encode(base));
      await repo.commit("Base ignore");
      await git.branch({ fs: repo.fs, dir: "", ref: "remote" });
      await git.checkout({ fs: repo.fs, dir: "", ref: "remote" });
      await vault.write(".gitignore", encode(updateSharedPluginsInGitignore(base, ".obsidian", ["calendar"])));
      const remoteCommit = await repo.commit("Remote public plugin");
      await git.checkout({ fs: repo.fs, dir: "", ref: "main" });
      await vault.write(".gitignore", encode(updateSharedPluginsInGitignore(base, ".obsidian", ["dataview"])));
      await repo.commit("Local public plugin");
      await git.writeRef({ fs: repo.fs, dir: "", ref: "refs/remotes/origin/main", value: remoteCommit!, force: true });
      expect(await repo.mergeRemote()).toEqual({ merged: true, conflicts: [] });
      expect(readSharedPluginIdsFromGitignore(decode(await vault.read(".gitignore")), ".obsidian")).toEqual(["calendar", "dataview"]);
      expect(await repo.hasUncommittedChanges()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('can retire a modified legacy author table after remote deletion, rejecting malformed replacements',async()=>{
    const root=await mkdtemp(join(tmpdir(),'team-core-authors-delete-')),path='.team/file-authors.json';
    const table=(name:string)=>JSON.stringify({version:1,files:{'a.md':[name]}});
    try {
      const {repo,vault}=await createDivergence(root,{'a.md':'note',[path]:table('alice')},{[path]:table('bob')},{[path]:null});
      expect((await repo.mergeRemote()).conflicts).toEqual([path]);
      await expect(repo.resolveConflicts([{path,content:'{'}])).rejects.toThrow(/格式无效/);
      await repo.resolveConflicts([{path,content:undefined}]);
      expect(await vault.exists(path)).toBe(false);
      expect(await repo.hasUncommittedChanges()).toBe(false);
    } finally {await rm(root,{recursive:true,force:true});}
  });

  it.each([true,false])('merges concurrent author appends in stable order while preserving disjoint edits: %s',async reverse=>{
    const root=await mkdtemp(join(tmpdir(),'team-core-merge-authors-'));
    const doc=(names:string,first='one',last='two')=>`---\nauthors: ${names}\n---\n${first}\n\n${last}\n`;
    const a={'a.md':doc('[a, c]','ONE')}, b={'a.md':doc('[a, b]','one','TWO')};
    try {
      const {repo,vault}=await createDivergence(root,{'a.md':doc('[a]')},reverse?a:b,reverse?b:a);
      expect((await repo.mergeRemote()).conflicts).toEqual([]);
      expect(decode(await vault.read('a.md'))).toBe(doc('["a","b","c"]','ONE','TWO'));
    } finally {await rm(root,{recursive:true,force:true});}
  });

  it("represents deleted conflict sides and can resolve by deleting the file", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-conflict-delete-"));
    try {
      const { vault, repo, localCommit, remoteCommit } = await createDivergence(
        root,
        { "shared.md": "base\n", "anchor.md": "anchor\n" },
        { "shared.md": "local\n" },
        { "shared.md": null }
      );
      expect(await repo.mergeRemote()).toEqual({ merged: false, conflicts: ["shared.md"] });
      expect((await repo.getConflictEditorSession()).files[0]).toEqual({
        path: "shared.md",
        base: "base\n",
        local: "local\n",
        remote: undefined
      });

      const oid = await repo.resolveConflicts([{ path: "shared.md", content: undefined }]);
      expect(await vault.exists("shared.md")).toBe(false);
      expect((await git.readCommit({ fs: repo.fs, dir: "", oid })).commit.parent).toEqual([localCommit, remoteCommit]);
      await expect(git.readBlob({ fs: repo.fs, dir: "", oid, filepath: "shared.md" })).rejects.toMatchObject({ code: "NotFoundError" });
      expect(await repo.hasUncommittedChanges()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("can keep a local deletion when the remote side modified the file", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-conflict-keep-delete-"));
    try {
      const { vault, repo } = await createDivergence(
        root,
        { "shared.md": "base\n", "anchor.md": "anchor\n" },
        { "shared.md": null },
        { "shared.md": "remote\n" }
      );
      expect(await repo.mergeRemote()).toEqual({ merged: false, conflicts: ["shared.md"] });
      expect((await repo.getConflictEditorSession()).files[0]).toMatchObject({ local: undefined, remote: "remote\n" });
      await repo.resolveConflicts([{ path: "shared.md", content: undefined }]);
      expect(await vault.exists("shared.md")).toBe(false);
      expect(await repo.hasUncommittedChanges()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects stale conflict sessions after HEAD changes", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-conflict-stale-"));
    try {
      const { repo, localCommit } = await createDivergence(
        root,
        { "shared.md": "base\n" },
        { "shared.md": "local\n" },
        { "shared.md": "remote\n" }
      );
      await repo.mergeRemote();
      await git.commit({
        fs: repo.fs,
        dir: "",
        message: "Unexpected local commit",
        parent: [localCommit],
        author: { name: "Test", email: "test@example.test" },
        committer: { name: "Test", email: "test@example.test" }
      });
      await expect(repo.getConflictEditorSession()).rejects.toThrow("本地提交已变化");
      await expect(repo.resolveConflicts([{ path: "shared.md", content: "combined\n" }])).rejects.toThrow("本地提交已变化");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects conflict resolution when the worktree changed after the conflict", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-conflict-dirty-worktree-"));
    try {
      const { vault, repo } = await createDivergence(
        root,
        { "shared.md": "base\n", "other.md": "unchanged\n" },
        { "shared.md": "local\n" },
        { "shared.md": "remote\n" }
      );
      expect(await repo.mergeRemote()).toEqual({ merged: false, conflicts: ["shared.md"] });
      await vault.write("other.md", encode("edited while resolving\n"));
      await expect(repo.resolveConflicts([{ path: "shared.md", content: "combined\n" }])).rejects.toThrow("本地文件又有修改");
      expect(decode(await vault.read("other.md"))).toBe("edited while resolving\n");
      expect(await repo.conflictedFiles()).toEqual(["shared.md"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("validates attachment manifest resolutions before changing the worktree", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-conflict-manifest-editor-"));
    const entry = (hash: string, uploadedBy: string) => ({ sha256: hash.repeat(64), size: 10, mime: "image/png", uploadedAt: "2026-08-28T00:00:00.000Z", uploadedBy });
    try {
      const base = serializeManifest(createEmptyManifest());
      const local = serializeManifest(validateManifest({ version: 1, files: { "assets/shared.png": entry("a", "alice") } }));
      const remote = serializeManifest(validateManifest({ version: 1, files: { "assets/shared.png": entry("b", "bob") } }));
      const { vault, repo } = await createDivergence(
        root,
        { ".team/assets-manifest.json": base },
        { ".team/assets-manifest.json": local },
        { ".team/assets-manifest.json": remote }
      );
      expect(await repo.mergeRemote()).toEqual({ merged: false, conflicts: [".team/assets-manifest.json"] });
      await expect(repo.resolveConflicts([{ path: ".team/assets-manifest.json", content: "not json" }])).rejects.toThrow("附件清单格式无效");
      await expect(repo.resolveConflicts([{ path: ".team/assets-manifest.json", content: undefined }])).rejects.toThrow("附件清单不能删除");
      expect(decode(await vault.read(".team/assets-manifest.json"))).toBe(local);
      expect(await repo.conflictedFiles()).toEqual([".team/assets-manifest.json"]);

      await repo.resolveConflicts([{ path: ".team/assets-manifest.json", content: remote }]);
      expect(validateManifest(JSON.parse(decode(await vault.read(".team/assets-manifest.json"))))).toEqual(JSON.parse(remote));
      expect(await repo.conflictedFiles()).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("merges independent attachment manifest entries without a text conflict", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-manifest-merge-"));
    const entry = (hash: string, uploadedBy: string) => ({ sha256: hash.repeat(64), size: 10, mime: "image/png", uploadedAt: "2026-08-28T00:00:00.000Z", uploadedBy });
    try {
      const base = serializeManifest(createEmptyManifest());
      const local = serializeManifest(validateManifest({ version: 1, files: { "assets/local.png": entry("a", "alice") } }));
      const remote = serializeManifest(validateManifest({ version: 1, files: { "assets/remote.png": entry("b", "bob") } }));
      const { vault, repo } = await createDivergence(root, { ".team/assets-manifest.json": base }, { ".team/assets-manifest.json": local }, { ".team/assets-manifest.json": remote });
      expect(await repo.mergeRemote()).toEqual({ merged: true, conflicts: [] });
      const merged = validateManifest(JSON.parse(decode(await vault.read(".team/assets-manifest.json"))));
      expect(Object.keys(merged.files).sort()).toEqual(["assets/local.png", "assets/remote.png"]);
      expect(await repo.hasUncommittedChanges()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("replaces a legacy bootstrap shared-plugin state during remote clone", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-clone-bootstrap-"));
    const bare = join(root, "repo.git");
    const seed = join(root, "seed");
    const local = join(root, "local");
    let server: Awaited<ReturnType<typeof startGitHttpServer>> | undefined;
    try {
      await runGit(["init", "--bare", bare]);
      await runGit(["symbolic-ref", "HEAD", "refs/heads/main"], bare);
      await mkdir(seed);
      await runGit(["init"], seed);
      await runGit(["checkout", "-b", "main"], seed);
      await runGit(["config", "user.name", "Seed"], seed);
      await runGit(["config", "user.email", "seed@example.test"], seed);
      await mkdir(join(seed, ".team"));
      const remoteState = serializeSharedPluginState(["calendar"]);
      await writeFile(join(seed, ".team", "shared-plugins.json"), remoteState);
      await writeFile(join(seed, ".gitignore"), updateSharedPluginsInGitignore("assets/\n私人笔记/\n", ".obsidian", ["calendar"]));
      await mkdir(join(seed, ".obsidian", "plugins", "calendar"), { recursive: true });
      await writeFile(join(seed, ".obsidian", "plugins", "calendar", "main.js"), "remote calendar\n");
      await runGit(["add", ".team/shared-plugins.json", ".gitignore", ".obsidian/plugins/calendar/main.js"], seed);
      await runGit(["commit", "-m", "Shared plugin state"], seed);
      await runGit(["remote", "add", "origin", bare], seed);
      await runGit(["push", "origin", "main"], seed);

      server = await startGitHttpServer(root, async () => undefined);
      const vault = new NodeVault(local);
      await vault.mkdir("");
      await vault.write(".team/shared-plugins.json", encode(serializeSharedPluginState([])));
      await vault.write(".obsidian/plugins/calendar/main.js", encode("local calendar\n"));
      await vault.write(".obsidian/plugins/personal/main.js", encode("personal plugin\n"));
      const repo = new GitRepository(vault, settings({ gitUrl: server.url }), logger, ".obsidian");
      const progressEvents: Array<{ phase: string; loaded: number; total: number }> = [];
      await repo.clone((progress) => {
        progressEvents.push(progress);
      });

      expect(decode(await vault.read(".team/shared-plugins.json"))).toBe(remoteState);
      expect(decode(await vault.read(".obsidian/plugins/calendar/main.js"))).toBe("remote calendar\n");
      expect(decode(await vault.read(".obsidian/plugins/personal/main.js"))).toBe("personal plugin\n");
      expect(await repo.hasUncommittedChanges()).toBe(false);
      expect(progressEvents.length).toBeGreaterThan(0);
      expect(progressEvents.some(({ loaded, total }) => total > 0 && loaded >= 0 && loaded <= total)).toBe(true);
    } finally {
      if (server) await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a clone that tracks local-only Obsidian configuration", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-clone-forbidden-tree-"));
    const bare = join(root, "repo.git");
    const seed = join(root, "seed");
    const local = join(root, "local");
    let server: Awaited<ReturnType<typeof startGitHttpServer>> | undefined;
    try {
      await runGit(["init", "--bare", bare]);
      await runGit(["symbolic-ref", "HEAD", "refs/heads/main"], bare);
      await mkdir(seed);
      await runGit(["init"], seed);
      await runGit(["checkout", "-b", "main"], seed);
      await runGit(["config", "user.name", "Seed"], seed);
      await runGit(["config", "user.email", "seed@example.test"], seed);
      await mkdir(join(seed, ".obsidian"));
      await writeFile(join(seed, ".obsidian", "app.json"), "remote config\n");
      await runGit(["add", "-f", ".obsidian/app.json"], seed);
      await runGit(["commit", "-m", "Forbidden config"], seed);
      await runGit(["remote", "add", "origin", bare], seed);
      await runGit(["push", "origin", "main"], seed);

      server = await startGitHttpServer(root, async () => undefined);
      const vault = new NodeVault(local);
      await vault.write(".obsidian/app.json", encode("local config\n"));
      const repo = new GitRepository(vault, settings({ gitUrl: server.url }), logger, ".obsidian");
      await expect(repo.clone()).rejects.toThrow("禁止同步路径");
      expect(decode(await vault.read(".obsidian/app.json"))).toBe("local config\n");
      expect(await vault.exists(".git")).toBe(false);
    } finally {
      if (server) await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("recovers from a real Smart HTTP push race without force-pushing", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-push-race-"));
    const bare = join(root, "repo.git");
    const seed = join(root, "seed");
    const racer = join(root, "racer");
    const local = join(root, "local");
    let server: Awaited<ReturnType<typeof startGitHttpServer>> | undefined;
    try {
      await runGit(["init", "--bare", bare]);
      await runGit(["symbolic-ref", "HEAD", "refs/heads/main"], bare);
      await runGit(["config", "http.receivepack", "true"], bare);

      await mkdir(seed);
      await runGit(["init"], seed);
      await runGit(["checkout", "-b", "main"], seed);
      await runGit(["config", "user.name", "Seed"], seed);
      await runGit(["config", "user.email", "seed@example.test"], seed);
      await writeFile(join(seed, "base.md"), "base\n");
      await runGit(["add", "base.md"], seed);
      await runGit(["commit", "-m", "Base"], seed);
      await runGit(["remote", "add", "origin", bare], seed);
      await runGit(["push", "origin", "main"], seed);

      await runGit(["clone", bare, racer]);
      await runGit(["config", "user.name", "Remote"], racer);
      await runGit(["config", "user.email", "remote@example.test"], racer);
      await writeFile(join(racer, "remote.md"), "remote race\n");
      await runGit(["add", "remote.md"], racer);
      await runGit(["commit", "-m", "Remote race"], racer);
      await runGit(["push", "origin", "HEAD:refs/heads/race-candidate"], racer);
      const candidateOid = await runGit(["rev-parse", "refs/heads/race-candidate"], bare);

      server = await startGitHttpServer(root, async () => {
        await runGit(["update-ref", "refs/heads/main", candidateOid], bare);
      });
      const vault = new NodeVault(local);
      await vault.mkdir("");
      const repo = new GitRepository(vault, settings({ gitUrl: server.url }), logger, ".obsidian");
      await repo.clone();
      await vault.write("local.md", encode("local race\n"));
      await repo.commit("Local race");

      let reconciliations = 0;
      const result = await pushWithNonFastForwardRetry(
        () => repo.push(),
        async () => {
          reconciliations += 1;
          await repo.fetch();
          return { ...(await repo.mergeRemote()), deferred: false };
        }
      );
      expect(result).toEqual({ conflicts: [], deferred: false });
      expect(reconciliations).toBe(1);
      const localHead = await git.resolveRef({ fs: repo.fs, dir: "", ref: "HEAD" });
      expect(await runGit(["rev-parse", "refs/heads/main"], bare)).toBe(localHead);
      const mergedCommit = await git.readCommit({ fs: repo.fs, dir: "", oid: localHead });
      expect(mergedCommit.commit.parent).toHaveLength(2);
      expect(decode(await vault.read("local.md"))).toBe("local race\n");
      expect(decode(await vault.read("remote.md"))).toBe("remote race\n");
      expect(await repo.hasUncommittedChanges()).toBe(false);
    } finally {
      if (server) await server.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 15_000);

  it("replays two-client local changes through a real Smart HTTP remote", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-two-client-replay-"));
    const bare = join(root, "repo.git");
    const seed = join(root, "seed");
    const clientA = join(root, "client-a");
    const clientB = join(root, "client-b");
    let server: Awaited<ReturnType<typeof startGitHttpServer>> | undefined;
    try {
      await runGit(["init", "--bare", bare]);
      await runGit(["symbolic-ref", "HEAD", "refs/heads/main"], bare);
      await runGit(["config", "http.receivepack", "true"], bare);
      await mkdir(seed);
      await runGit(["init"], seed);
      await runGit(["checkout", "-b", "main"], seed);
      await runGit(["config", "user.name", "Seed"], seed);
      await runGit(["config", "user.email", "seed@example.test"], seed);
      await mkdir(join(seed, "notes"), { recursive: true });
      await mkdir(join(seed, ".obsidian", "plugins", "calendar"), { recursive: true });
      await writeFile(join(seed, "notes", "shared.md"), "first\nmiddle\nlast\n");
      await writeFile(join(seed, "notes", "conflict.md"), "base\n");
      await writeFile(join(seed, "notes", "delete-conflict.md"), "base\n");
      await writeFile(join(seed, ".gitignore"), updateSharedPluginsInGitignore("assets/\n私人笔记/\n", ".obsidian", ["calendar"]));
      await writeFile(join(seed, ".obsidian", "plugins", "calendar", "data.json"), "{\"version\":1}\n");
      await runGit(["add", "."], seed);
      await runGit(["commit", "-m", "Base"], seed);
      await runGit(["remote", "add", "origin", bare], seed);
      await runGit(["push", "origin", "main"], seed);

      server = await startGitHttpServer(root, async () => undefined);
      const vaultA = new NodeVault(clientA);
      const vaultB = new NodeVault(clientB);
      await vaultA.mkdir("");
      await vaultB.mkdir("");
      const repoA = new GitRepository(vaultA, settings({ gitUrl: server.url }), logger, ".obsidian");
      const repoB = new GitRepository(vaultB, settings({ gitUrl: server.url }), logger, ".obsidian");
      await repoA.clone();
      await repoB.clone();

      // A and B edit different hunks of the same Markdown file. A's normal
      // pull-first flow must preserve both edits and push one ordinary commit.
      await vaultB.write("notes/shared.md", encode("remote first\nmiddle\nlast\n"));
      const bFirstLineCommit = await repoB.commit("B changes first line");
      expect(bFirstLineCommit).toBeTruthy();
      await repoB.push();
      expect(await runGit(["rev-parse", "refs/heads/main"], bare)).toBe(bFirstLineCommit);
      await vaultA.write("notes/shared.md", encode("first\nmiddle\nlocal last\n"));
      await repoA.stageManagedEventPath("notes/shared.md");
      await repoA.fetch();
      expect(await repoA.assessPullFirstStash()).toEqual({ remoteChanged: true, canStash: true });
      const mergeTransaction = "5123456789abcdef01234567";
      const mergeStash = await repoA.createTeamCoreStash(mergeTransaction);
      expect(await repoA.mergeRemote()).toEqual({ merged: true, conflicts: [] });
      const mergeReplay = await repoA.planTeamCoreStashReplay(mergeTransaction, mergeStash);
      expect(mergeReplay.conflicts).toEqual([]);
      await repoA.applyTeamCoreMergedSnapshot(mergeReplay.mergedOid as string);
      expect(decode(await vaultA.read("notes/shared.md"))).toBe("remote first\nmiddle\nlocal last\n");
      expect(await repoA.commitStaged("A replayed edit")).toBeTruthy();
      await repoA.push();
      expect(await runGit(["show", "main:notes/shared.md"], bare)).toBe("remote first\nmiddle\nlocal last");

      // B updates a shared plugin and A has independently staged exactly the
      // same bytes. Replaying A's checkpoint must leave no outgoing change.
      await repoB.fetch();
      expect(await repoB.mergeRemote()).toEqual({ merged: true, conflicts: [] });
      await vaultB.write(".obsidian/plugins/calendar/data.json", encode("{\"version\":2}\n"));
      expect(await repoB.stageSharedPluginWorktreeChanges()).toEqual([".obsidian/plugins/calendar/data.json"]);
      const bCalendarCommit = await repoB.commitStaged("B updates calendar");
      expect(bCalendarCommit).toBeTruthy();
      await repoB.push();
      expect(await runGit(["rev-parse", "refs/heads/main"], bare)).toBe(bCalendarCommit);
      await vaultA.write(".obsidian/plugins/calendar/data.json", encode("{\"version\":2}\n"));
      await repoA.stageManagedEventPath(".obsidian/plugins/calendar/data.json");
      await repoA.fetch();
      expect(await git.resolveRef({ fs: repoA.fs, dir: "", ref: "refs/remotes/origin/main" })).toBe(bCalendarCommit);
      const identicalTransaction = "6123456789abcdef01234567";
      const identicalStash = await repoA.createTeamCoreStash(identicalTransaction);
      expect(await repoA.mergeRemote()).toEqual({ merged: true, conflicts: [] });
      const identicalReplay = await repoA.planTeamCoreStashReplay(identicalTransaction, identicalStash);
      expect(identicalReplay.conflicts).toEqual([]);
      await repoA.applyTeamCoreMergedSnapshot(identicalReplay.mergedOid as string);
      expect(await repoA.listPublicStagedChanges()).toEqual([]);
      expect(await runGit(["show", "main:.obsidian/plugins/calendar/data.json"], bare)).toBe("{\"version\":2}");

      // The same collapse rule applies to ordinary Markdown, not just to
      // plugin configuration: both clients create the same new article, B
      // pushes first, and A must not create a duplicate commit after fetch.
      await vaultB.write("notes/identical.md", encode("same article\n"));
      const bIdenticalNoteCommit = await repoB.commit("B adds shared note");
      expect(bIdenticalNoteCommit).toBeTruthy();
      await repoB.push();
      await vaultA.write("notes/identical.md", encode("same article\n"));
      await repoA.stageManagedEventPath("notes/identical.md");
      await repoA.fetch();
      const identicalNoteTransaction = "7123456789abcdef01234567";
      const identicalNoteStash = await repoA.createTeamCoreStash(identicalNoteTransaction);
      expect(await repoA.mergeRemote()).toEqual({ merged: true, conflicts: [] });
      const identicalNoteReplay = await repoA.planTeamCoreStashReplay(identicalNoteTransaction, identicalNoteStash);
      expect(identicalNoteReplay.conflicts).toEqual([]);
      await repoA.applyTeamCoreMergedSnapshot(identicalNoteReplay.mergedOid as string);
      expect(await repoA.listPublicStagedChanges()).toEqual([]);
      expect(await runGit(["show", "main:notes/identical.md"], bare)).toBe("same article");

      // This is the state presented to a user before a destructive/config
      // confirmation: remote changes are already present, while local index
      // work remains private until the user chooses to commit and push it.
      await vaultB.write("notes/cancel-remote.md", encode("remote arrives\n"));
      const bCancelCommit = await repoB.commit("B remote before confirmation");
      expect(bCancelCommit).toBeTruthy();
      await repoB.push();
      expect(await runGit(["rev-parse", "refs/heads/main"], bare)).toBe(bCancelCommit);
      await vaultA.write("notes/cancel-local.md", encode("keep local\n"));
      await repoA.stageManagedEventPath("notes/cancel-local.md");
      await repoA.fetch();
      const cancelTransaction = "8123456789abcdef01234567";
      const cancelStash = await repoA.createTeamCoreStash(cancelTransaction);
      expect(await repoA.mergeRemote()).toEqual({ merged: true, conflicts: [] });
      const cancelReplay = await repoA.planTeamCoreStashReplay(cancelTransaction, cancelStash);
      await repoA.applyTeamCoreMergedSnapshot(cancelReplay.mergedOid as string);
      expect(decode(await vaultA.read("notes/cancel-remote.md"))).toBe("remote arrives\n");
      expect(await repoA.listPublicStagedChanges()).toEqual([{ path: "notes/cancel-local.md", status: "added" }]);
      await expect(runGit(["show", "main:notes/cancel-local.md"], bare)).rejects.toThrow();
      await repoA.discardManagedPathChange("notes/cancel-local.md");

      // Competing edits to one hunk must stop before any push and use the
      // conflict editor to produce a new ordinary local index change.
      await vaultB.write("notes/conflict.md", encode("remote\n"));
      const bConflictCommit = await repoB.commit("B conflicts");
      expect(bConflictCommit).toBeTruthy();
      await repoB.push();
      expect(await runGit(["rev-parse", "refs/heads/main"], bare)).toBe(bConflictCommit);
      await vaultA.write("notes/conflict.md", encode("local\n"));
      await repoA.stageManagedEventPath("notes/conflict.md");
      await repoA.fetch();
      const conflictTransaction = "9123456789abcdef01234567";
      const conflictStash = await repoA.createTeamCoreStash(conflictTransaction);
      expect(await repoA.mergeRemote()).toEqual({ merged: true, conflicts: [] });
      const conflictReplay = await repoA.planTeamCoreStashReplay(conflictTransaction, conflictStash);
      expect(conflictReplay.conflicts).toEqual(["notes/conflict.md"]);
      const editor = await repoA.getConflictEditorSession();
      expect(editor.files).toEqual([{ path: "notes/conflict.md", base: "base\n", local: "local\n", remote: "remote\n" }]);
      const remoteHead = await repoA.headOid();
      expect(await repoA.resolveConflicts([{ path: "notes/conflict.md", content: "combined\n" }])).toBe(remoteHead);
      expect(await repoA.commitStaged("A resolves conflict")).toBeTruthy();
      await repoA.push();
      expect(await runGit(["show", "main:notes/conflict.md"], bare)).toBe("combined");
      expect(await runGit(["log", "--format=%s", "main"], bare)).not.toContain("Team Core replay");

      // A deletes a tracked note while B edits it remotely. This is a
      // modify/delete conflict, so it must stop before deletion confirmation
      // or push. Closing the editor leaves the checkpoint and remote version
      // intact until the user explicitly chooses delete or keep/edit remote.
      await repoB.fetch();
      expect(await repoB.mergeRemote()).toEqual({ merged: true, conflicts: [] });
      await vaultB.write("notes/delete-conflict.md", encode("remote edit\n"));
      const bModifyBeforeDelete = await repoB.commit("B edits note A deleted");
      expect(bModifyBeforeDelete).toBeTruthy();
      await repoB.push();
      await vaultA.remove("notes/delete-conflict.md");
      await repoA.stageManagedEventPath("notes/delete-conflict.md");
      await repoA.fetch();
      const deleteConflictTransaction = "a123456789abcdef01234567";
      const deleteConflictStash = await repoA.createTeamCoreStash(deleteConflictTransaction);
      expect(await repoA.mergeRemote()).toEqual({ merged: true, conflicts: [] });
      const deleteConflictReplay = await repoA.planTeamCoreStashReplay(deleteConflictTransaction, deleteConflictStash);
      expect(deleteConflictReplay.conflicts).toEqual(["notes/delete-conflict.md"]);
      expect((await repoA.getConflictEditorSession()).files).toEqual([{
        path: "notes/delete-conflict.md",
        base: "base\n",
        local: undefined,
        remote: "remote edit\n"
      }]);
      expect(await repoA.findTeamCoreStash(deleteConflictTransaction, deleteConflictStash)).toBe(deleteConflictStash);
      expect(await runGit(["show", "main:notes/delete-conflict.md"], bare)).toBe("remote edit");
      expect(await repoA.conflictedFiles()).toEqual(["notes/delete-conflict.md"]);
    } finally {
      if (server) await server.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("asks the coordinator's distinct confirmation callbacks before public configuration or bulk content changes are pushed", async () => {
    const root = await mkdtemp(join(tmpdir(), "team-core-confirmation-callbacks-"));
    const bare = join(root, "repo.git");
    const seed = join(root, "seed");
    const client = join(root, "client");
    let server: Awaited<ReturnType<typeof startGitHttpServer>> | undefined;
    try {
      await runGit(["init", "--bare", bare]);
      await runGit(["symbolic-ref", "HEAD", "refs/heads/main"], bare);
      await runGit(["config", "http.receivepack", "true"], bare);
      await mkdir(seed);
      await runGit(["init"], seed);
      await runGit(["checkout", "-b", "main"], seed);
      await runGit(["config", "user.name", "Seed"], seed);
      await runGit(["config", "user.email", "seed@example.test"], seed);
      await mkdir(join(seed, "notes"), { recursive: true });
      await mkdir(join(seed, ".team"), { recursive: true });
      await mkdir(join(seed, ".obsidian", "plugins", "calendar"), { recursive: true });
      for (let index = 1; index <= 4; index += 1) await writeFile(join(seed, "notes", `delete-${index}.md`), `delete ${index}\n`);
      await writeFile(join(seed, ".gitignore"), updateSharedPluginsInGitignore("assets/\n私人笔记/\n", ".obsidian", ["calendar"]));
      await writeFile(join(seed, ".team", "shared-plugins.json"), serializeSharedPluginState([]));
      await writeFile(join(seed, ".obsidian", "plugins", "calendar", "data.json"), "{\"version\":1}\n");
      await runGit(["add", "."], seed);
      await runGit(["commit", "-m", "Base"], seed);
      const baseHead = await runGit(["rev-parse", "HEAD"], seed);
      await runGit(["remote", "add", "origin", bare], seed);
      await runGit(["push", "origin", "main"], seed);

      server = await startGitHttpServer(root, async () => undefined);
      const vault = new NodeVault(client);
      await vault.mkdir("");
      const currentSettings = settings({ gitUrl: server.url, autoSync: false });
      const configPrompts: PublicWorktreeChange[][] = [];
      const deletionPrompts: RemoteDeletionGroups[] = [];
      const phases: string[] = [];
      const progress: number[] = [];
      const app = coordinatorTestApp(vault);
      const coordinator = new SyncCoordinator(app, () => currentSettings, {
        onSnapshot(snapshot) { if (snapshot.progress) progress.push(snapshot.progress.overallPercent); },
        onPublicSyncTransaction(transaction) { phases.push(transaction?.phase ?? "cleared"); },
        onNotice() {},
        onRestartRequired() {},
        onPrivateSyncState: async (state) => { currentSettings.privateSyncState = state; },
        confirmPublicConfigurationChanges: async (changes) => {
          configPrompts.push([...changes]);
          return false;
        },
        confirmRemoteDeletions: async (groups) => {
          deletionPrompts.push(groups);
          return { confirmed: false, restorePaths: [] };
        }
      }, logger);
      const repository = new GitRepository(vault, currentSettings, logger, ".obsidian");
      await repository.clone();
      await coordinator.refreshState();

      // PC publishes two notes while the phone is offline. Cancelling the
      // phone's own configuration prompt must not undo any incoming path.
      await writeFile(join(seed, "notes", "new-a.md"), "new A\n");
      await writeFile(join(seed, "notes", "new-b.md"), "new B\n");
      await runGit(["add", "notes"], seed);
      await runGit(["commit", "-m", "PC adds two books"], seed);
      await runGit(["push", "origin", "main"], seed);
      const pcHead = await runGit(["rev-parse", "HEAD"], seed);
      expect(await repository.headOid()).toBe(baseHead);
      await vault.write(".obsidian/plugins/calendar/data.json", encode("{\"version\":2}\n"));
      coordinator.markManagedPathChanged(".obsidian/plugins/calendar/data.json");
      await coordinator.runManual();
      expect(configPrompts).toEqual([[
        { path: ".gitignore", status: "modified" },
        { path: ".obsidian/plugins/calendar/data.json", status: "modified" }
      ]]);
      expect(deletionPrompts).toEqual([]);
      expect(phases).toEqual(["preparing", "stashed", "integrating", "remote-merged", "restoring", "restored", "cleared"]);
      expect(await repository.headOid()).toBe(pcHead);
      expect(await runGit(["rev-parse", "refs/heads/main"], bare)).toBe(pcHead);
      const reopened = new GitRepository(vault, currentSettings, logger, ".obsidian");
      expect(await reopened.listPublicStagedChanges()).toEqual(configPrompts[0]);
      expect(decode(await vault.read("notes/new-a.md"))).toBe("new A\n");
      expect(decode(await vault.read("notes/new-b.md"))).toBe("new B\n");
      expect(coordinator.snapshot()).toMatchObject({ state: "local-changes", progress: undefined });

      await repository.discardManagedPathChange(".gitignore");
      await repository.discardManagedPathChange(".obsidian/plugins/calendar/data.json");
      await coordinator.refreshState();
      for (let index = 1; index <= 4; index += 1) {
        const path = `notes/delete-${index}.md`;
        await vault.remove(path);
        coordinator.markManagedPathChanged(path);
      }
      await coordinator.runManual();
      expect(deletionPrompts).toEqual([{
        knowledgePaths: ["notes/delete-1.md", "notes/delete-2.md", "notes/delete-3.md", "notes/delete-4.md"],
        configurationPaths: [],
        folders: [],
        moves: []
      }]);
      expect(configPrompts).toHaveLength(1);
      expect(progress.length).toBeGreaterThan(0);
      expect(Math.max(...progress)).toBeLessThan(100);
      expect(await runGit(["rev-parse", "refs/heads/main"], bare)).toBe(pcHead);
      expect(coordinator.snapshot()).toMatchObject({ state: "local-changes", progress: undefined });

      // Three note deletions alone would not prompt. The fourth file has
      // already gone from disk but Obsidian still returns its old TFile.
      await repository.discardManagedPathChange("notes/delete-4.md");
      const file = Object.assign(new TFile(), { path: "assets/gone.png", stat: { size: 5 } });
      const manifest = createEmptyManifest();
      manifest.files[file.path] = { sha256: "c".repeat(64), size: 5, mime: "image/png", uploadedAt: new Date().toISOString(), uploadedBy: "alice" };
      await vault.write(".team/assets-manifest.json", encode(serializeManifest(manifest)));
      currentSettings.lazyAttachments = false;
      app.vault.getAbstractFileByPath = path => path === file.path ? file : null;
      currentSettings.pendingDeletionPaths = [file.path];
      await coordinator.runManual();
      expect(deletionPrompts[1]?.knowledgePaths).toEqual([file.path, "notes/delete-1.md", "notes/delete-2.md", "notes/delete-3.md"]);
      expect(decode(await vault.read(".team/assets-manifest.json"))).toBe(serializeManifest(manifest));
      expect(await runGit(["rev-parse", "refs/heads/main"], bare)).toBe(pcHead);
    } finally {
      if (server) await server.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);
});
