import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ensureGitCliGuardHooks, GIT_GUARD_HOOK_NAMES } from "../src/git-guard";
import { GitRepository } from "../src/git";
import { DEFAULT_SETTINGS } from "../src/types";
import { normalizeVaultPath, type BinaryVault } from "../src/vault";

const silentLogger = { debug: () => {}, warn: () => {}, error: () => {} };

function createMemoryBinaryVault(): BinaryVault & { writeText: (p: string, text: string) => Promise<void> } {
  const files = new Map<string, Uint8Array>();
  const folders = new Set<string>([""]);
  const addParents = (p: string) => {
    const parts = normalizeVaultPath(p).split("/").slice(0, -1);
    let cur = "";
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      folders.add(cur);
    }
  };
  return {
    async read(p) {
      const data = files.get(normalizeVaultPath(p));
      if (!data) throw new Error(`ENOENT: ${p}`);
      return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    },
    async write(p, data) {
      const key = normalizeVaultPath(p);
      addParents(key);
      files.set(key, new Uint8Array(data.slice(0)));
    },
    async writeText(p, text) {
      const encoded = new TextEncoder().encode(text);
      await this.write(p, encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer);
    },
    async append(p, data) {
      const key = normalizeVaultPath(p);
      const prev = files.get(key) ?? new Uint8Array(0);
      const next = new Uint8Array(prev.byteLength + data.byteLength);
      next.set(prev, 0);
      next.set(new Uint8Array(data), prev.byteLength);
      addParents(key);
      files.set(key, next);
    },
    async exists(p) {
      const key = normalizeVaultPath(p);
      return files.has(key) || folders.has(key);
    },
    async stat(p) {
      const key = normalizeVaultPath(p);
      const data = files.get(key);
      if (data) return { type: "file", size: data.byteLength, mtime: 0 };
      if (folders.has(key)) return { type: "folder", size: 0, mtime: 0 };
      return null;
    },
    async list(p) {
      const prefix = normalizeVaultPath(p);
      const prefixSlash = prefix ? `${prefix}/` : "";
      const outFiles = new Set<string>();
      const outFolders = new Set<string>();
      for (const key of files.keys()) {
        if (!key.startsWith(prefixSlash)) continue;
        const rest = key.slice(prefixSlash.length);
        const slash = rest.indexOf("/");
        if (slash === -1) outFiles.add(key);
        else outFolders.add(`${prefixSlash}${rest.slice(0, slash)}`);
      }
      return { files: [...outFiles].sort(), folders: [...outFolders].sort() };
    },
    async mkdir(p) {
      const key = normalizeVaultPath(p);
      if (!key) return;
      addParents(key);
      folders.add(key);
    },
    async remove(p) {
      files.delete(normalizeVaultPath(p));
    },
    async rmdir(p) {
      const prefix = `${normalizeVaultPath(p)}/`;
      for (const key of [...files.keys()]) {
        if (key.startsWith(prefix)) files.delete(key);
      }
    },
    async rename(from, to) {
      const data = files.get(normalizeVaultPath(from));
      if (!data) throw new Error(`ENOENT: ${from}`);
      files.set(normalizeVaultPath(to), data);
      files.delete(normalizeVaultPath(from));
    }
  };
}

function createRealFsVault(rootDir: string): BinaryVault {
  const resolve = (p: string) => path.join(rootDir, ...normalizeVaultPath(p).split("/").filter(Boolean));
  return {
    async read(p) {
      const buf = await readFile(resolve(p));
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
    },
    async write(p, data) {
      const target = resolve(p);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, new Uint8Array(data));
    },
    async append() {},
    async exists(p) {
      try {
        await stat(resolve(p));
        return true;
      } catch {
        return false;
      }
    },
    async stat(p) {
      try {
        const s = await stat(resolve(p));
        return { type: s.isDirectory() ? "folder" : "file", size: s.size, mtime: s.mtimeMs };
      } catch {
        return null;
      }
    },
    async list() { return { files: [], folders: [] }; },
    async mkdir(p) {
      await mkdir(resolve(p), { recursive: true });
    },
    async remove(p) {
      await rm(resolve(p), { force: true });
    },
    async rmdir(p, recursive) {
      await rm(resolve(p), { recursive: Boolean(recursive), force: true });
    },
    async rename() {}
  };
}

describe("Git CLI write-guard hooks", () => {
  it("installs guard hooks without blocking isomorphic-git commits", async () => {
    const vault = createMemoryBinaryVault();
    expect(await ensureGitCliGuardHooks(vault, ".obsidian")).toBe(false);

    const repo = new GitRepository(vault, { ...DEFAULT_SETTINGS, gitUsername: "wangzhe" }, silentLogger, ".obsidian");
    await repo.init();
    for (const hookName of GIT_GUARD_HOOK_NAMES) {
      expect(await vault.exists(`.git/hooks/${hookName}`)).toBe(true);
    }
    expect(await ensureGitCliGuardHooks(vault, ".obsidian")).toBe(false);

    // isomorphic-git commits must continue working normally with hooks installed
    await vault.writeText("notes/test.md", "# Test\n");
    const oid = await repo.commit("Plugin commit");
    expect(oid).toMatch(/^[0-9a-f]{40}$/);
  });

  it("blocks external git commit, git commit --no-verify, and git reset while allowing read-only status & restore --staged", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "tc-git-guard-"));
    const gitExec = (...args: string[]) => execFileSync("git", ["-C", tmpDir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    try {
      gitExec("init", "-q");
      gitExec("config", "user.name", "test");
      gitExec("config", "user.email", "test@example.com");
      await writeFile(path.join(tmpDir, "a.md"), "# Init\n", "utf8");
      gitExec("add", "a.md");
      gitExec("commit", "-q", "-m", "init");

      const realVault = createRealFsVault(tmpDir);
      await ensureGitCliGuardHooks(realVault, ".obsidian", async (hookPath) => {
        await chmod(path.join(tmpDir, hookPath), 0o755);
      });

      await writeFile(path.join(tmpDir, "b.md"), "# External AI edit\n", "utf8");
      gitExec("add", "b.md");

      let normalErr = "";
      try {
        gitExec("commit", "-m", "external ai commit");
      } catch (err) {
        normalErr = (err as { stderr?: string }).stderr ?? "";
      }
      expect(normalErr).toContain("[Oldeng Team Core]");
      expect(normalErr).toContain("git restore --staged .");
      expect(normalErr).toContain("oldeng-team-core");
      expect(normalErr).toContain("trigger_sync");

      let noVerifyErr = "";
      try {
        gitExec("commit", "--no-verify", "-m", "bypass attempt");
      } catch (err) {
        noVerifyErr = (err as { stderr?: string }).stderr ?? "";
      }
      expect(noVerifyErr).toContain("[Oldeng Team Core]");
      expect(noVerifyErr).toContain("MCP");

      // Cleanup instruction `git restore --staged .` succeeds without hitting reference-transaction
      gitExec("restore", "--staged", ".");
      const status = gitExec("status", "--short");
      expect(status).toContain("?? b.md");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
