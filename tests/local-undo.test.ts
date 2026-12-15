import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App, TFile } from "obsidian";
import { SyncCoordinator } from "../src/sync";
import type { PublicWorktreeChange } from "../src/git";
import { sha256Hex } from "../src/crypto";
import { DEFAULT_SETTINGS, type TeamCoreSettings } from "../src/types";

async function fixture() {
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
    onNotice: vi.fn(), onSnapshot: vi.fn(), onRestartRequired: vi.fn(), onPrivateSyncState: state => { settings.privateSyncState = state; }
  });
  Object.assign(sync, { state: "synced", createRepository: () => repo });
  const change = (path: string, text?: string) => {
    const file = { path, stat: { size: text?.length ?? 0 } } as TFile;
    if (text === undefined) { files.delete(path); sync.markFileDeleted(file); }
    else { files.set(path, text); sync.markFileChanged(file); }
  };
  const flush = async () => {
    await vi.advanceTimersByTimeAsync(1000);
    await (sync as unknown as { running?: Promise<void> }).running;
    expect(adapter.list).not.toHaveBeenCalled();
  };
  return { sync, settings, change, adapter, repo, flush, files };
}

describe("undo after the local quiet window", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal("window", globalThis); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("settles every stale queue from an empty view, including same-size restored private bytes", async () => {
    const { sync, settings } = await fixture();
    settings.privateSyncState.pendingPaths = ["A.md"];
    Object.assign(sync, { state: "local-changes", pendingFiles: new Set(["temp.md"]), pendingAssets: new Set(["assets/temp.png"]),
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
    const { sync } = await fixture();
    Object.assign(sync, { state, pendingFiles: new Set(["temp.md"]), hasPublicStagedChanges: true });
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
    const { sync, change, adapter, flush } = await fixture();
    Object.assign(sync, { state });
    change("私人笔记/A.md", "old");
    await flush();
    expect(sync.snapshot().state).toBe(state);
    expect(adapter.stat).not.toHaveBeenCalled();
  });
});
