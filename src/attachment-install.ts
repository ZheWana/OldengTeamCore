import { isCanonicalAssetPath, normalizeVaultPath, sha256VaultFile, type BinaryVault } from "./vault";

export function downloadRoot(configDir: string): string {
  return `${configDir}/plugins/team-core/.downloads`;
}

/** An interrupted cross-zone installation isn't permission to publish. Keep
 * the hold outside the sync trees, including across plugin reloads. */
export function publicationHolds(configDir: string): string {
  return `${downloadRoot(configDir)}/publication-holds`;
}

interface Original { sha256: string; size: number }

export async function publishNew(vault: BinaryVault, temporary: string, path: string, expected: Original): Promise<void> {
  if (vault.publishNew) await vault.publishNew(temporary, path);
  else {
    if (await vault.exists(path)) throw new Error(`附件路径已被占用：${path}`);
    await vault.rename(temporary, path);
  }
  // Mobile adapters can acknowledge a rename without publishing the file.
  if (!await matchesFile(vault, path, expected)) throw new Error(`附件安装校验失败：${path}`);
}
interface Journal {
  version: 1;
  scope: string;
  path: string;
  original: Original;
  replacement?: Original;
}

export async function matchesFile(vault: BinaryVault, path: string, expected: Original): Promise<boolean> {
  const stat = await vault.stat(path);
  return stat?.type === "file" && stat.size === expected.size && await sha256VaultFile(vault, path, stat.size) === expected.sha256;
}

function validFile(value: Original): boolean {
  return !!value && typeof value.sha256 === "string" && /^[0-9a-f]{64}$/.test(value.sha256) && Number.isSafeInteger(value.size) && value.size >= 0;
}

/** A failed eviction restores the original. Never infer permission to delete a
 * backup from the absence of a destination, even after a successful restart. */
export async function recoverInstall(vault: BinaryVault, record: string, scope: string): Promise<void> {
  const journal = JSON.parse(new TextDecoder().decode(await vault.read(record))) as Journal;
  const backup = `${record}.backup`;
  const { path, original, replacement } = journal;
  if (journal.version !== 1 || typeof journal.scope !== "string" || typeof path !== "string" || !isCanonicalAssetPath(path)
    || !validFile(original) || (replacement !== undefined && !validFile(replacement))) throw new Error(`附件恢复记录无效或目标已变更：${record}`);
  if (await vault.exists(backup)) {
    if (!await matchesFile(vault, backup, original)) throw new Error(`原件已变化，保留恢复副本：${backup}`);
    if (!await vault.exists(path)) {
      await vault.mkdir(path.slice(0, path.lastIndexOf("/")));
      await publishNew(vault, backup, path, original);
    } else if (journal.scope === scope && replacement && await matchesFile(vault, path, replacement)) await vault.remove(backup);
    else throw new Error(`目标已有其他内容，原件保留在：${backup}`);
  }
  await vault.remove(record);
}

export async function recoverInstalls(vault: BinaryVault, root: string, scope: string, report: (path: string, error: unknown) => void): Promise<void> {
  if (!await vault.exists(root)) return;
  for (const file of (await vault.list(root)).files) {
    const path = normalizeVaultPath(file);
    if (!path.startsWith(`${root}/`) || !/^[a-f0-9-]{36}\.install$/.test(path.slice(root.length + 1))) continue;
    try { await recoverInstall(vault, path, scope); }
    catch (error) { report(path, error); } // Keep the journal and backup for manual recovery.
  }
}

export async function replaceOrEvict(vault: BinaryVault, root: string, scope: string, path: string, original: Original,
  guard: () => void, replacement?: { temporary: string; sha256: string; size: number }): Promise<void> {
  if (!isCanonicalAssetPath(path)) throw new Error("仅允许处理公共附件");
  const record = `${root}/${crypto.randomUUID()}.install`;
  const backup = `${record}.backup`;
  const journal: Journal = { version: 1, scope, path, original: { sha256: original.sha256, size: original.size },
    replacement: replacement && { sha256: replacement.sha256, size: replacement.size } };
  const text = JSON.stringify(journal);
  await vault.write(record, new TextEncoder().encode(text).buffer);
  if (new TextDecoder().decode(await vault.read(record)) !== text) throw new Error(`附件恢复记录写入校验失败：${path}`);
  try {
    guard();
    await vault.rename(path, backup);
    if (!await matchesFile(vault, backup, original)) throw new Error(`附件在操作期间变化：${path}`);
    if (await vault.exists(path)) throw new Error(`目标路径已被占用：${path}`);
    guard();
    if (replacement) {
      await publishNew(vault, replacement.temporary, path, replacement);
    }
    await vault.remove(backup);
    await vault.remove(record);
  } catch (error) {
    await recoverInstall(vault, record, scope);
    throw error;
  }
}
