import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { DEFAULT_SETTINGS } from "../src/types";
import { mergeSettings } from "../src/config";
import { GitRepository } from "../src/git";
import { runWithConcurrency, SyncCoordinator } from "../src/sync";
import { createEmptyManifest, writeManifest } from "../src/manifest";
import { normalizeVaultPath, type BinaryVault } from "../src/vault";

vi.mock("obsidian", () => ({
  TFile: class TFile {},
  TFolder: class TFolder {},
  Platform: { isMobile: false }
}));

const silentLogger = { debug: () => {}, warn: () => {}, error: () => {} };

function createTrackedVault() {
  const files = new Map<string, Uint8Array>();
  const folders = new Set<string>([""]);
  const listCalls: string[] = [];

  const addParents = (p: string) => {
    const parts = normalizeVaultPath(p).split("/").slice(0, -1);
    let cur = "";
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      folders.add(cur);
    }
  };

  const vault: BinaryVault & { listCalls: string[]; writeText: (p: string, t: string) => Promise<void> } = {
    listCalls,
    async read(p: string) {
      const data = files.get(normalizeVaultPath(p));
      if (!data) throw new Error(`ENOENT: ${p}`);
      return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    },
    async write(p: string, data: ArrayBuffer) {
      const key = normalizeVaultPath(p);
      addParents(key);
      files.set(key, new Uint8Array(data.slice(0)));
    },
    async writeText(p: string, text: string) {
      const encoded = new TextEncoder().encode(text);
      await this.write(p, encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer);
    },
    async append(p: string, data: ArrayBuffer) {
      const key = normalizeVaultPath(p);
      const prev = files.get(key) ?? new Uint8Array(0);
      const next = new Uint8Array(prev.byteLength + data.byteLength);
      next.set(prev, 0);
      next.set(new Uint8Array(data), prev.byteLength);
      addParents(key);
      files.set(key, next);
    },
    async exists(p: string) {
      const key = normalizeVaultPath(p);
      return files.has(key) || folders.has(key);
    },
    async stat(p: string) {
      const key = normalizeVaultPath(p);
      const data = files.get(key);
      if (data) return { type: "file" as const, size: data.byteLength, mtime: Date.now() };
      if (folders.has(key)) return { type: "folder" as const, size: 0, mtime: Date.now() };
      return null;
    },
    async list(p: string) {
      const prefix = normalizeVaultPath(p);
      listCalls.push(prefix);
      const prefixSlash = prefix ? `${prefix}/` : "";
      const outFiles = new Set<string>();
      const outFolders = new Set<string>();
      for (const key of files.keys()) {
        if (!key.startsWith(prefixSlash)) continue;
        const rest = key.slice(prefixSlash.length);
        if (!rest) continue;
        const slash = rest.indexOf("/");
        if (slash === -1) outFiles.add(key);
        else outFolders.add(`${prefixSlash}${rest.slice(0, slash)}`);
      }
      for (const folder of folders) {
        if (!folder || folder === prefix || !folder.startsWith(prefixSlash)) continue;
        const rest = folder.slice(prefixSlash.length);
        if (!rest.includes("/")) outFolders.add(folder);
      }
      return { files: [...outFiles].sort(), folders: [...outFolders].sort() };
    },
    async mkdir(p: string) {
      const key = normalizeVaultPath(p);
      if (!key) return;
      addParents(key);
      folders.add(key);
    },
    async remove(p: string) {
      const key = normalizeVaultPath(p);
      files.delete(key);
      folders.delete(key);
    },
    async rename(from: string, to: string) {
      const src = normalizeVaultPath(from);
      const dst = normalizeVaultPath(to);
      const data = files.get(src);
      if (!data) throw new Error(`ENOENT: ${src}`);
      addParents(dst);
      files.set(dst, data);
      files.delete(src);
    }
  };
  return vault;
}

describe("Performance pruning and lazyAttachments settings", () => {
  it("waits for in-flight writes and stops assigning work after an upload failure", async () => {
    const events: string[] = [];
    await expect(runWithConcurrency(["fail", "writing", "queued"], 2, async item => {
      events.push(item);
      if (item === "fail") throw new Error("offline");
      await new Promise(resolve => setTimeout(resolve, 5));
      events.push("finished");
    })).rejects.toThrow("offline");
    expect(events).toEqual(["fail", "writing", "finished"]);
  });

  it("keeps attachment worker concurrency bounded and handles empty or invalid limits", async () => {
    const started: Array<number | "invalid-limit"> = [];
    const completed: number[] = [];
    let active = 0;
    let maximumActive = 0;
    await runWithConcurrency([], 4, async () => {
      throw new Error("empty input must not start a worker");
    });
    for (const limit of [0, -3]) {
      await runWithConcurrency(["invalid-limit"], limit, async (item) => {
        started.push(item);
      });
    }
    await runWithConcurrency(Array.from({ length: 9 }, (_, index) => index), 4, async (item) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      started.push(item);
      await new Promise((resolve) => setTimeout(resolve, 2));
      completed.push(item);
      active -= 1;
    });

    expect(maximumActive).toBeLessThanOrEqual(4);
    expect(started.filter((item): item is number => typeof item === "number")).toHaveLength(9);
    expect(completed).toEqual(expect.arrayContaining(Array.from({ length: 9 }, (_, index) => index)));
    expect(new Set(completed).size).toBe(9);
  });

  it("persists lazyAttachments while defaulting new/legacy configs to true", () => {
    expect(mergeSettings({ gitUsername: "wangzhe" }).lazyAttachments).toBe(true);
    expect(mergeSettings({ lazyAttachments: false }).lazyAttachments).toBe(false);
  });

  it("prunes assets/ directory during publicStatusMatrix when no legacy asset is tracked", async () => {
    const vault = createTrackedVault();
    const repo = new GitRepository(vault, { ...DEFAULT_SETTINGS, gitUsername: "wangzhe" }, silentLogger, ".obsidian");
    await repo.init();
    await vault.writeText(".gitignore", "assets/\n私人笔记/\n");
    await vault.writeText("notes/a.md", "# A\n");
    for (let i = 0; i < 20; i++) {
      await vault.writeText(`assets/pic-${i}.png`, `binary-${i}`);
    }
    await repo.commit("init");

    vault.listCalls.length = 0;
    const changes = await repo.listPublicWorktreeChanges();
    expect(changes).toEqual([]);
    expect(vault.listCalls.some((dir) => dir === "assets" || dir.startsWith("assets/"))).toBe(false);
  });

  it("marks untouched Initialize vault files as 待认领 until edited or manually claimed", async () => {
    const vault = createTrackedVault();
    const repo = new GitRepository(vault, { ...DEFAULT_SETTINGS, gitUsername: "wangzhe" }, silentLogger, ".obsidian");
    await repo.init();
    await vault.writeText("notes/old-1.md", "# Old 1\n");
    await vault.writeText("notes/old-2.md", "# Old 2\n");
    await repo.commit("Initialize vault");

    expect(await repo.fileAuthors("notes/old-1.md")).toEqual(["待认领"]);
    const indexBefore = await repo.fileAuthorsIndex();
    expect(indexBefore.get("notes/old-1.md")).toEqual(["待认领"]);
    expect(indexBefore.get("notes/old-2.md")).toEqual(["待认领"]);

    const repoBob = new GitRepository(vault, { ...DEFAULT_SETTINGS, gitUsername: "bob" }, silentLogger, ".obsidian");
    await vault.writeText("notes/old-2.md", "# Old 2\nUpdated by bob\n");
    await repoBob.commit("Update old-2");

    expect(await repo.fileAuthors("notes/old-1.md")).toEqual(["待认领"]);
    expect(await repo.fileAuthors("notes/old-2.md")).toEqual(["bob"]);
    const indexAfter = await repo.fileAuthorsIndex();
    expect(indexAfter.get("notes/old-1.md")).toEqual(["待认领"]);
    expect(indexAfter.get("notes/old-2.md")).toEqual(["bob"]);
  });

  it("skips absent manifest assets in requiresAttachmentReconciliation when lazyAttachments is true", async () => {
    const vault = createTrackedVault();
    const manifest = createEmptyManifest();
    const hash = "a".repeat(64);
    manifest.files[`assets/tc-sha256-${hash}.png`] = {
      sha256: hash,
      size: 1234,
      mime: "image/png",
      uploadedAt: "2026-12-07T00:00:00.000Z",
      uploadedBy: "wangzhe"
    };
    await writeManifest(vault, manifest);

    const mockApp = {
      vault: {
        configDir: ".obsidian",
        getAbstractFileByPath: () => null,
        getFiles: () => []
      }
    } as unknown as App;

    let lazy = true;
    const coordinator = new SyncCoordinator(
      mockApp,
      () => ({ ...DEFAULT_SETTINGS, lazyAttachments: lazy }),
      { onSnapshot() {}, onNotice() {}, onRestartRequired() {}, onPrivateSyncState() {} },
      silentLogger
    );
    const internals = coordinator as unknown as {
      requiresAttachmentReconciliation(v: BinaryVault): Promise<boolean>;
      isRetryableAttachmentDownloadError(error: unknown): boolean;
    };

    expect(await internals.requiresAttachmentReconciliation(vault)).toBe(false);
    lazy = false;
    expect(await internals.requiresAttachmentReconciliation(vault)).toBe(true);

    expect(internals.isRetryableAttachmentDownloadError(new Error("net::ERR_CONNECTION_CLOSED"))).toBe(true);
    expect(internals.isRetryableAttachmentDownloadError(new Error("net::ERR_CONNECTION_RESET"))).toBe(true);
    expect(internals.isRetryableAttachmentDownloadError(new Error("socket hang up"))).toBe(true);
    expect(internals.isRetryableAttachmentDownloadError(new Error("invalid manifest"))).toBe(false);
  });
});
