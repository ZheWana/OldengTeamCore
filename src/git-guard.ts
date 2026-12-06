import { FileSystemAdapter, Platform, type App } from "obsidian";
import { normalizeVaultPath, type BinaryVault } from "./vault";

export const GIT_GUARD_HOOK_NAMES = ["pre-commit", "pre-push", "reference-transaction"] as const;
export type GitGuardHookName = typeof GIT_GUARD_HOOK_NAMES[number];

const HOOK_HEADER = "#!/bin/sh\n# Managed by Oldeng Team Core — blocks external Git CLI writes while keeping isomorphic-git working.\n";

function normalizeConfigDir(configDir: string): string {
  return normalizeVaultPath(configDir) || "Obsidian 配置目录";
}

export function buildGitGuardMessage(configDir: string): string {
  const config = normalizeConfigDir(configDir);
  return [
    "[Oldeng Team Core] 已拦截外部 Git CLI 写入操作。",
    "",
    "原因：当前知识库由 Obsidian 插件 Oldeng Team Core 统一托管（含 S3 附件上传、清单校验、双向冲突合并与私人笔记隔离）。直接执行 git commit / push / reset / merge / pull 会跳过附件同步并可能损坏团队仓库状态。",
    "",
    "AI Agent 下一步必须按以下方式处理（严禁继续尝试 --no-verify 或直接修改 .git/）：",
    "1. 若刚才执行过 git add，请先运行 `git restore --staged .` 清理暂存区（切勿使用 git reset --hard）。",
    "2. 若当前已接入 `oldeng-team-core` MCP：请改用 MCP 工具（`read_note` / `write_note` / `list_local_changes` / `trigger_sync`）完成读写与安全同步。",
    `3. 若尚未接入 MCP：请先读取根目录 \`AGENTS.md\` 与 \`.mcp.json\`，协助用户接入 \`oldeng-team-core\`（执行 \`node <知识库绝对路径>/${config}/plugins/team-core/mcp-stdio.mjs\`）后刷新重连，或提示用户在 Obsidian 内点击「立即同步」。`
  ].join("\n");
}

export function renderGitGuardHookScript(hookName: GitGuardHookName, configDir: string): string {
  const body = [
    "cat >&2 <<'OLDENG_TEAM_CORE_GUARD_EOF'",
    buildGitGuardMessage(configDir),
    "OLDENG_TEAM_CORE_GUARD_EOF",
    "exit 1"
  ].join("\n");

  if (hookName === "reference-transaction") {
    return `${HOOK_HEADER}if [ "$1" = "prepared" ]; then\n${body}\nfi\n`;
  }
  return `${HOOK_HEADER}${body}\n`;
}

export async function ensureGitCliGuardHooks(
  vault: BinaryVault,
  configDir: string,
  chmodExecutable?: (hookPath: string) => Promise<void>
): Promise<boolean> {
  if (!(await vault.exists(".git/HEAD"))) return false;
  await vault.mkdir(".git/hooks");

  let changed = false;
  const encoder = new TextEncoder();
  for (const hookName of GIT_GUARD_HOOK_NAMES) {
    const hookPath = `.git/hooks/${hookName}`;
    const expected = renderGitGuardHookScript(hookName, configDir);
    const existing = (await vault.exists(hookPath))
      ? new TextDecoder().decode(await vault.read(hookPath))
      : undefined;
    if (existing !== expected) {
      const encoded = encoder.encode(expected);
      await vault.write(hookPath, encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength));
      changed = true;
    }
    if (chmodExecutable) {
      await chmodExecutable(hookPath).catch(() => undefined);
    }
  }
  return changed;
}

export function createDesktopHookChmod(app: App): ((hookPath: string) => Promise<void>) | undefined {
  const runtime = window as Window & { require?: (name: string) => unknown };
  if (!Platform.isDesktop || typeof runtime.require !== "function" || !(app.vault.adapter instanceof FileSystemAdapter)) {
    return undefined;
  }
  let fsPromises: { chmod(path: string, mode: number): Promise<void> } | undefined;
  try {
    const fsModule = runtime.require("fs") as { promises?: { chmod(path: string, mode: number): Promise<void> } };
    fsPromises = fsModule?.promises;
  } catch {
    return undefined;
  }
  if (!fsPromises) return undefined;
  const adapter = app.vault.adapter;
  return async (hookPath: string) => {
    const fullPath = adapter.getFullPath(normalizeVaultPath(hookPath));
    await fsPromises.chmod(fullPath, 0o755);
  };
}
