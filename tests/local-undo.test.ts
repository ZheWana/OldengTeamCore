import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App, TFile } from "obsidian";
import { SyncCoordinator } from "../src/sync";
import type { SyncMachine, SyncQueue } from "../src/sync-machine";
import { PrivateNotesSynchronizer } from "../src/private-sync";
import { mergeSettings } from "../src/config";
import { SerializedPluginData } from "../src/persistence";
import type { PublicWorktreeChange } from "../src/git";
import { sha256Hex } from "../src/crypto";
import { DEFAULT_SETTINGS, type TeamCoreSettings } from "../src/types";

async function fixture(overrides: Partial<import("../src/sync-callbacks").SyncCallbacks> = {}) {
  const settings: TeamCoreSettings = { ...DEFAULT_SETTINGS, autoSync: false, privateSyncEnabled: true, privateSyncWithTeam: false,
    privateSyncState: { version: 1, baselineEstablished: true, entries: {
      "A.md": { sha256: await sha256Hex("old"), size: 3, updatedAt: 1 }
    } } };
  const files = new Map([["私人笔记/A.md", "old"]]);
  const adapter = {
    exists: async () => false,
    stat: vi.fn(async (path: string) => files.has(path) ? { type: "file", size: files.get(path)!.length } : null),
    readBinary: vi.fn(async (path: string) => new TextEncoder().encode(files.get(path)).buffer),
    list: vi.fn()
  };
  const repo = { exists: async () => true, stageManagedEventPath: vi.fn(), hasStagedPublicChanges: vi.fn(async () => false),
    listPublicStagedChanges: vi.fn(async (): Promise<PublicWorktreeChange[]> => []), stageSharedPluginWorktreeChanges: async () => [],
    hasManagedPathChanges: vi.fn(async (_paths: string[]) => false) };
  const sync = new SyncCoordinator({ vault: { configDir: ".obsidian", adapter, getFiles: () => [...files.keys()].map(path => ({ path })) } } as unknown as App, () => settings, {
    onNotice: vi.fn(), onSnapshot: vi.fn(), onRestartRequired: vi.fn(), onPrivateSyncState: state => { settings.privateSyncState = state; }, ...overrides
  });
  Object.assign(sync, { createRepository: () => repo });
  const { machine, queue } = sync as unknown as { machine: SyncMachine; queue: SyncQueue };
  machine.inspect("ready");
  const simulate = (state: string) => {
    if (state === "syncing") machine.begin("public-sync");
    else if (state === "conflict") machine.inspect({ state, message: "team.md" });
    else machine.inspect("uninitialized");
  };
  const change = (path: string, text?: string) => {
    const file = { path, stat: { size: text?.length ?? 0 } } as TFile;
    if (text === undefined) { files.delete(path); sync.markFileDeleted(file); }
    else { files.set(path, text); sync.markFileChanged(file); }
  };
  const flush = async () => {
    await vi.advanceTimersByTimeAsync(1000);
    await queue.idle;
    expect(adapter.list).not.toHaveBeenCalled();
  };
  return { sync, settings, change, adapter, repo, flush, files, simulate };
}

describe("undo after the local quiet window", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal("window", globalThis); });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("does not reuse another store's baseline after either side of a target switch fails", async () => {
    let config: Record<string, unknown> = { privateSyncEnabled: true, privateWebdavUrl: "https://old.example.org" };
    const save = vi.fn(async (next: Record<string, unknown>) => { config = next; });
    const store = new SerializedPluginData(config, save);
    const writeState = vi.fn(async (_state: TeamCoreSettings["privateSyncState"]) => {});
    const { settings, sync } = await fixture({ onPrivateSettings: next => store.update(next), onPrivateSyncState: writeState });
    Object.assign(settings, config);
    const old = settings.privateSyncState;
    const changes = { privateWebdavUrl: "https://new.example.org" };
    save.mockRejectedValueOnce(new Error("config write failed"));
    await expect(sync.configurePrivateSync(changes)).rejects.toThrow("config write failed");
    await store.update({ pendingDeletionPaths: ["public.md"] });
    expect(config.privateWebdavUrl).toBe("https://old.example.org");
    expect(settings.privateSyncState).toBe(old);
    expect(writeState).not.toHaveBeenCalled();

    writeState.mockRejectedValueOnce(new Error("journal write failed"));
    await expect(sync.configurePrivateSync(changes)).rejects.toThrow("journal write failed");
    expect(config.privateWebdavUrl).toBe(changes.privateWebdavUrl);
    const reload = mergeSettings({ ...config, privateSyncState: old });
    expect(reload.privateSyncState).toMatchObject({ entries: {}, baselineEstablished: false, fullScanPending: true });
    const saved = { ...settings.privateSyncState, entries: { "B.md": { deletedAt: 2 } }, baselineEstablished: true };
    expect(mergeSettings({ ...config, privateSyncState: saved }).privateSyncState.entries).toEqual(saved.entries);
  });

  it("retains history across disable, a failed re-enable scan and reload, including deletions while disabled", async () => {
    const { settings, sync, change, adapter } = await fixture();
    const history = structuredClone(settings.privateSyncState.entries);
    change("私人笔记/A.md", "new");
    await sync.setPrivateSyncEnabled(false);
    expect(settings.privateSyncState.entries).toEqual(history);
    change("私人笔记/A.md");
    change("私人笔记/B.md", "new");
    adapter.exists = async (path?: string) => path === "私人笔记";
    adapter.list.mockRejectedValueOnce(new Error("unavailable"));
    await sync.setPrivateSyncEnabled(true);
    expect(mergeSettings(settings).privateSyncState).toMatchObject({ fullScanPending: true, entries: history });
    adapter.list.mockResolvedValue({ files: ["私人笔记/B.md"], folders: [] });
    const changes = await sync.getLocalChangeSnapshot();
    expect(changes.privateChanges).toMatchObject([{ path: "私人笔记/A.md", status: "deleted" }, { path: "私人笔记/B.md", status: "added" }]);
    expect(settings.privateSyncState).toMatchObject({ pendingPaths: ["A.md", "B.md"], fullScanPending: false, entries: history });
    await sync.configurePrivateSync({ privateWebdavPassword: "rotated" });
    expect(settings.privateSyncState.entries).toEqual(history);
    await sync.configurePrivateSync({ privateWebdavUrl: "https://new.example.org/" });
    expect(settings.privateSyncState).toMatchObject({ pendingPaths: [], entries: {}, baselineEstablished: false });
  });

  it("keeps a running generation durable, retries failure and preserves edits arriving during a successful pull", async () => {
    const { sync, settings, change } = await fixture();
    settings.privateWebdavUrl = "https://example.org/dav/";
    change("私人笔记/A.md", "new");
    const pull = vi.spyOn(PrivateNotesSynchronizer.prototype, "pull");
    pull.mockImplementationOnce(async () => {
      change("私人笔记/B.md", "added");
      expect(settings.privateSyncState.pendingPaths).toEqual(["A.md", "B.md"]);
      throw new Error("unavailable");
    });
    await expect(sync.resetPrivateNotes()).rejects.toThrow("unavailable");
    expect(settings.privateSyncState.pendingPaths).toEqual(["A.md", "B.md"]);
    pull.mockImplementationOnce(async (_vault, state) => {
      change("私人笔记/A.md", "later");
      return { state: { ...state, pendingPaths: [] }, uploaded: 0, downloaded: 1, deletedRemote: 0, deletedLocal: 1, conflictsResolved: 0, preservedLocal: 0 };
    });
    await sync.resetPrivateNotes();
    expect(settings.privateSyncState.pendingPaths).toEqual(["A.md"]);
    expect(sync.snapshot()).toMatchObject({ state: "local-changes", localChangeAreas: ["private"] });
  });

  it.each([true, false])("limits joint operation to daily sync (follow=%s) even with a pending automatic timer", async follow => {
    const { sync, settings, repo, change } = await fixture();
    Object.assign(settings, { autoSync: true, privateSyncWithTeam: follow, privateWebdavUrl: "https://example.org/dav/" });
    repo.exists = async () => false;
    const run = vi.spyOn(PrivateNotesSynchronizer.prototype, "sync").mockImplementation(async (_vault, state) => ({
      state, uploaded: 0, downloaded: 0, deletedRemote: 0, deletedLocal: 0, conflictsResolved: 0, preservedLocal: 0
    }));
    change("私人笔记/A.md", "new");
    Object.assign(sync, { pendingFiles: new Set(["team.md"]) });
    await sync.runManual();
    expect(run).toHaveBeenCalledTimes(Number(follow));
    expect(sync.snapshot().pendingFiles).toEqual(["team.md"]);
    settings.aiBridgeAllowWrite = true;
    await sync.runBridgeSync("public");
    await sync.normalizeAllAttachments();
    expect(run).toHaveBeenCalledTimes(Number(follow));
    await sync.flushDebounce();
    expect(run).toHaveBeenCalledTimes(Number(follow) + 1);
    expect(sync.snapshot().state).toBe("uninitialized");
  });

  it("executes each queued intent once and ignores late transfer callbacks even during the next run", async () => {
    const observed: string[] = [];
    const { sync, settings, repo } = await fixture({ onSnapshot: snapshot => {
      if (snapshot.run && observed.at(-1) !== snapshot.run.command) observed.push(snapshot.run.command);
    } });
    repo.exists = async () => false;
    settings.privateWebdavUrl = "https://example.org/dav/";
    settings.privateSyncWithTeam = true;
    let stale!: () => void;
    const pull = vi.spyOn(PrivateNotesSynchronizer.prototype, "pull").mockImplementation(async (_vault, state, report, overwrite) => {
      if (overwrite) {
        const previous = sync.snapshot().progress;
        stale();
        expect(sync.snapshot().progress).toEqual(previous);
      } else {
        stale = () => report?.(1, 2, "old.md");
        throw new Error("offline");
      }
      return { state, uploaded: 0, downloaded: 0, deletedRemote: 0, deletedLocal: 0, conflictsResolved: 0, preservedLocal: 0 };
    });
    const results = await Promise.allSettled([sync.pullPrivateNotes(), sync.syncPublicNotes(), sync.resetPrivateNotes(), sync.normalizeAllAttachments()]);
    expect(results.map(result => result.status)).toEqual(["rejected", "fulfilled", "fulfilled", "fulfilled"]);
    expect(observed).toEqual(["private-import", "public-sync", "private-reset", "normalize-attachments"]);
    expect(pull.mock.calls.map(call => call[3])).toEqual([false, true]);
    stale();
    expect(sync.snapshot()).toMatchObject({ state: "uninitialized", progress: undefined, areas: { private: { state: "synced" } } });
  });

  it("reserves a manual request immediately, refuses busy MCP and does not upgrade a queued public request", async () => {
    const observed: string[] = [];
    const { sync, settings, repo } = await fixture({ onSnapshot(snapshot) {
      if (snapshot.run && observed.at(-1) !== snapshot.run.command) observed.push(snapshot.run.command);
    } });
    settings.privateWebdavUrl = "https://example.org/dav/";
    repo.exists = async () => false;
    const run = vi.spyOn(PrivateNotesSynchronizer.prototype, "sync").mockImplementation(async (_vault, state) => ({
      state, uploaded: 0, downloaded: 0, deletedRemote: 0, deletedLocal: 0, conflictsResolved: 0, preservedLocal: 0
    }));
    const manual = sync.runManual();
    settings.privateSyncWithTeam = true;
    const personal = sync.syncPrivateNotes();
    expect(await sync.runBridgeSync("public")).toBe("confirmation_required");
    await Promise.all([manual, personal]);
    expect(observed).toEqual(["public-sync", "private-sync"]);
    expect(run).toHaveBeenCalledOnce();
  });

  it("requires continued private permission for an explicit two-area bridge run", async () => {
    const { sync, settings, repo } = await fixture();
    Object.assign(settings, { aiBridgeAllowWrite: true, aiBridgeAllowPrivateNotes: true, privateWebdavUrl: "https://example.org/dav/" });
    const run = vi.spyOn(PrivateNotesSynchronizer.prototype, "sync").mockImplementation(async (_vault, state) => ({
      state, uploaded: 0, downloaded: 0, deletedRemote: 0, deletedLocal: 0, conflictsResolved: 0, preservedLocal: 0
    }));
    repo.exists = async () => false;
    await sync.runBridgeSync("both");
    expect(run).toHaveBeenCalledOnce();
    repo.exists = async () => { settings.aiBridgeAllowPrivateNotes = false; return false; };
    expect(await sync.runBridgeSync("both")).toMatchObject({ areas: { public: { state: "uninitialized" }, private: { state: "error" } } });
    expect(run).toHaveBeenCalledOnce();
  });

  it("quarantines a damaged public checkpoint without blocking private transfers or staging over recovery data", async () => {
    const { sync, settings, repo, change } = await fixture();
    Object.assign(settings, mergeSettings({ ...settings, privateWebdavUrl: "https://example.org/dav/", publicSyncTransaction: { phase: "stashed", id: "bad" } }));
    expect(settings.publicSyncTransactionInvalid).toBe(true);
    change("team.md", "new");
    await expect(sync.recoverPublicSyncTransaction()).rejects.toThrow(/事务记录损坏/);
    await sync.runManual();
    await expect(sync.clearRemoteData()).rejects.toThrow(/事务记录损坏/);
    vi.spyOn(PrivateNotesSynchronizer.prototype, "sync").mockImplementation(async (_vault, state) => ({
      state, uploaded: 0, downloaded: 0, deletedRemote: 0, deletedLocal: 0, conflictsResolved: 0, preservedLocal: 0
    }));
    await sync.syncPrivateNotes();
    expect(repo.stageManagedEventPath).not.toHaveBeenCalled();
    expect(sync.snapshot()).toMatchObject({ areas: { public: { state: "error" }, private: { state: "synced" } }, pendingFiles: ["team.md"] });
  });

  it("rejects stale reset and clear confirmations before touching either store", async () => {
    const { sync, settings, adapter } = await fixture();
    const target = { ...settings };
    settings.gitUrl = "https://example.org/changed.git";
    settings.privateWebdavUrl = "https://example.org/changed/";
    const pull = vi.spyOn(PrivateNotesSynchronizer.prototype, "pull");
    await expect(sync.resetPrivateNotes(target)).rejects.toThrow(/私人存储位置已变化/);
    await expect(sync.resetPublicNotes(target)).rejects.toThrow(/公共存储位置已变化/);
    await expect(sync.cloneRemote(target)).rejects.toThrow(/公共存储位置已变化/);
    await expect(sync.initializeEmptyRemote(target)).rejects.toThrow(/公共存储位置已变化/);
    await expect(sync.clearRemoteData(target)).rejects.toThrow(/公共存储位置已变化/);
    expect(adapter.list).not.toHaveBeenCalled();
    expect(pull).not.toHaveBeenCalled();
  });

  it("records private attachment imports and both sides of a cross-area move without leaking private paths", async () => {
    const { sync, settings } = await fixture();
    sync.markAttachmentImported("私人笔记/assets/paste.png");
    sync.markFileRenamed({ path: "私人笔记/assets/in.png", extension: "png" } as TFile, "assets/in.png");
    sync.markFileRenamed({ path: "assets/out.png", extension: "png", stat: { size: 3 } } as TFile, "私人笔记/assets/out.png");
    expect(sync.snapshot().pendingAssets).toEqual(["assets/in.png", "assets/out.png"]);
    expect(settings.privateSyncState.pendingPaths).toEqual(["assets/in.png", "assets/out.png", "assets/paste.png"]);
    expect(settings.pendingPublicMoves).toEqual([]);
  });

  it("leaves public conflicts intact and rejects undo routed to another area", async () => {
    const { sync, settings, repo, simulate } = await fixture();
    settings.privateWebdavUrl = "https://example.org/dav/";
    simulate("conflict");
    vi.spyOn(PrivateNotesSynchronizer.prototype, "sync").mockRejectedValueOnce(new Error("offline")).mockImplementation(async (_vault, state) => ({
      state, uploaded: 0, downloaded: 0, deletedRemote: 0, deletedLocal: 0, conflictsResolved: 0, preservedLocal: 0
    }));
    await expect(sync.syncPrivateNotes()).rejects.toThrow("offline");
    expect(sync.snapshot()).toMatchObject({ state: "conflict", areas: { public: { lastError: "team.md" }, private: { state: "offline" } } });
    await sync.syncPrivateNotes();
    expect(sync.snapshot()).toMatchObject({ state: "conflict", lastError: "team.md" });
    expect(repo.listPublicStagedChanges).not.toHaveBeenCalled();
    await expect(sync.discardLocalChange({ path: "team.md", area: "private", status: "added", category: "other" })).rejects.toThrow(/区域/);
  });

  it("settles every stale queue from an empty view, including same-size restored private bytes", async () => {
    const { sync, settings } = await fixture();
    settings.privateSyncState.pendingPaths = ["A.md"];
    Object.assign(sync, { pendingFiles: new Set(["temp.md"]), pendingAssets: new Set(["assets/temp.png"]),
      fullAttachmentScanPending: true, hasPublicStagedChanges: true, privateFullScanPending: true,
      privatePendingPaths: new Set(["A.md"]), privateSyncDirty: true });
    expect(await sync.getLocalChangeSnapshot()).toMatchObject({ publicChanges: [], privateChanges: [] });
    expect(sync.snapshot()).toMatchObject({ state: "synced", pendingFiles: [], pendingAssets: [], localChangeAreas: [] });
    expect(settings.privateSyncState.pendingPaths).toEqual([]);
    expect(sync).toMatchObject({ privateFullScanPending: false, privatePendingPaths: new Set(), privateSyncDirty: false });
  });

  it("recovers stale full-scan and index flags without opening the view", async () => {
    const { sync, change, flush } = await fixture();
    change("私人笔记/A.md", "old");
    Object.assign(sync, { hasPublicStagedChanges: true, privateFullScanPending: true, fullAttachmentScanPending: true });
    await flush();
    expect(sync.snapshot()).toMatchObject({ state: "synced", localChangeAreas: [] });
  });

  it("turns recovery scans into concrete attachment and private journals even with a clean Git index", async () => {
    const { sync, files, adapter, settings } = await fixture();
    files.set("assets/new.png", "image");
    files.set("私人笔记/B.md", "new");
    adapter.exists = async (path?: string) => path === "私人笔记";
    adapter.list.mockResolvedValue({ files: ["私人笔记/A.md", "私人笔记/B.md"], folders: [] });
    Object.assign(sync, { privateFullScanPending: true, fullAttachmentScanPending: true });
    const changes = await sync.getLocalChangeSnapshot();
    expect(changes.publicChanges).toMatchObject([{ path: "assets/new.png", status: "added", category: "attachments" }]);
    expect(changes.privateChanges).toMatchObject([{ path: "私人笔记/B.md", status: "added" }]);
    expect(settings.privateSyncState.pendingPaths).toEqual(["B.md"]);
    expect(sync.snapshot()).toMatchObject({ state: "local-changes", pendingAssets: ["assets/new.png"], localChangeAreas: ["public", "private"] });
    files.delete("assets/new.png");
    files.delete("私人笔记/B.md");
    await sync.getLocalChangeSnapshot();
    expect(sync.snapshot()).toMatchObject({ state: "synced", localChangeAreas: [] });
  });

  it.each([true, false])("disabling private sync drains its journal and honors staged public changes (%s)", async staged => {
    const { sync, change, settings, repo } = await fixture();
    change("私人笔记/A.md", "new");
    Object.assign(sync, { privateFullScanPending: true });
    if (staged) repo.listPublicStagedChanges.mockResolvedValue([{ path: "B.md", status: "modified" }]);
    await sync.setPrivateSyncEnabled(false);
    expect(settings.privateSyncEnabled).toBe(false);
    expect(settings.privateSyncState.pendingPaths ?? []).toEqual([]);
    expect(sync).toMatchObject({ privatePendingPaths: new Set(), privateSyncDirty: false, privateFullScanPending: false });
    expect(sync.snapshot()).toMatchObject({ state: staged ? "local-changes" : "synced", localChangeAreas: staged ? ["public"] : [] });
  });

  it.each(["syncing", "conflict", "uninitialized"])("a view read cannot settle %s or clear its queues", async state => {
    const { sync, simulate } = await fixture();
    simulate(state);
    Object.assign(sync, { pendingFiles: new Set(["temp.md"]), hasPublicStagedChanges: true });
    await sync.getLocalChangeSnapshot();
    expect(sync.snapshot()).toMatchObject({ state, pendingFiles: ["temp.md"], localChangeAreas: ["public"] });
  });

  it("rechecks only queued public paths and respects the staged journal", async () => {
    const { repo, sync, change, flush } = await fixture();
    repo.hasManagedPathChanges.mockResolvedValueOnce(true);
    repo.hasStagedPublicChanges.mockResolvedValueOnce(true);
    change("B.md", "new");
    await flush();
    expect(sync.snapshot().state).toBe("local-changes");
    change("B.md", "old");
    await flush();
    expect(repo.hasManagedPathChanges).toHaveBeenLastCalledWith(["B.md"]);
    expect(sync.snapshot()).toMatchObject({ state: "synced", pendingFiles: [] });
  });

  it("compares same-size private bytes and persists the cleared journal", async () => {
    const { settings, sync, change, flush } = await fixture();
    change("私人笔记/A.md", "new");
    expect(sync.snapshot().state).toBe("local-changes");
    await flush();
    expect(settings.privateSyncState.pendingPaths).toEqual(["A.md"]);
    change("私人笔记/A.md", "old");
    await flush();
    expect(sync.snapshot()).toMatchObject({ state: "synced", localChangeAreas: [] });
    expect(settings.privateSyncState.pendingPaths).toEqual([]);
  });

  it("removes transient private paths but retains real deletions", async () => {
    const { settings, sync, change, flush } = await fixture();
    change("私人笔记/B.md", "temp");
    change("私人笔记/B.md");
    change("私人笔记/A.md");
    await flush();
    expect(settings.privateSyncState.pendingPaths).toEqual(["A.md"]);
    expect(sync.snapshot().state).toBe("local-changes");
    change("私人笔记/A.md", "old");
    await flush();
    expect(sync.snapshot().state).toBe("synced");
  });

  it("ignores a stale read after a new edit to the same file", async () => {
    const { adapter, sync, settings, change, flush } = await fixture();
    adapter.readBinary.mockImplementationOnce(async path => {
      change(path, "new");
      return new TextEncoder().encode("old").buffer;
    });
    change("私人笔记/A.md", "old");
    await flush();
    expect(sync.snapshot().state).toBe("local-changes");
    expect(settings.privateSyncState.pendingPaths).toEqual(["A.md"]);
  });

  it.each(["syncing", "conflict"])("preserves %s", async state => {
    const { sync, change, adapter, flush, simulate } = await fixture();
    simulate(state);
    change("私人笔记/A.md", "old");
    await flush();
    expect(sync.snapshot().state).toBe(state);
    expect(adapter.stat).not.toHaveBeenCalled();
  });
});
