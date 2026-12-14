import { createSHA256 } from "hash-wasm";
import { PRIVATE_FOLDER } from "./constants";
import { sha256Hex } from "./crypto";
import { assetPathForHash, collectMarkdownReferences, collectPrivateAttachmentReferences, PRIVATE_CLIPS, readVaultInChunks, rewriteAssetReferences, type BinaryVault } from "./vault";

export interface MarkdownSnapshot {
  path: string;
  content: string;
}

export interface PrivateDraftAttachmentPlan {
  sourcePath: string;
  targetPath: string;
  data: ArrayBuffer;
  createTarget: boolean;
  removeSource: boolean;
}

export interface PrivateDraftPublicationPlan {
  markdown: string;
  attachments: PrivateDraftAttachmentPlan[];
}

type AttachmentReferenceCollector = (markdown: string, sourcePath: string) => string[];

export async function sha256VaultFile(vault: BinaryVault, path: string, size: number): Promise<string> {
  const hasher = await createSHA256();
  hasher.init();
  await readVaultInChunks(vault, path, size, async (chunk) => {
    hasher.update(new Uint8Array(chunk));
  });
  return hasher.digest();
}

async function planAttachmentTransfer(
  vault: BinaryVault,
  markdown: string,
  originalPath: string,
  currentPath: string,
  otherNotes: readonly MarkdownSnapshot[],
  collectReferences: AttachmentReferenceCollector,
  targetForHash: (hash: string, extension?: string) => string,
  sourceLabel: string,
  targetLabel: string,
  resolveShort?: (target: string, sourcePath: string) => string | undefined
): Promise<PrivateDraftPublicationPlan> {
  const referenced = new Set([
    ...collectReferences(markdown, originalPath),
    ...collectReferences(markdown, currentPath)
  ]);
  const shared = new Set<string>();
  for (const note of otherNotes) {
    for (const path of collectReferences(note.content, note.path)) shared.add(path);
  }

  const attachments: PrivateDraftAttachmentPlan[] = [];
  let rewritten = markdown;
  for (const sourcePath of [...referenced].sort()) {
    const source = await vault.stat(sourcePath);
    if (!source || source.type !== "file") throw new Error(`${sourceLabel}附件不存在：${sourcePath}`);
    const data = await vault.read(sourcePath);
    const hash = await sha256Hex(data);
    const filename = sourcePath.split("/").pop() ?? "";
    const dot = filename.lastIndexOf(".");
    const extension = dot > 0 ? filename.slice(dot + 1) : undefined;
    const targetPath = targetForHash(hash, extension);
    const target = await vault.stat(targetPath);
    let createTarget = true;
    if (target) {
      if (target.type !== "file") throw new Error(`${targetLabel}附件路径无法使用：${targetPath}`);
      const targetData = await vault.read(targetPath);
      if (targetData.byteLength !== data.byteLength || await sha256Hex(targetData) !== hash) {
        throw new Error(`${targetLabel}哈希附件与${sourceLabel}附件内容不一致：${targetPath}`);
      }
      createTarget = false;
    }
    attachments.push({ sourcePath, targetPath, data, createTarget, removeSource: !shared.has(sourcePath) });
    rewritten = rewriteAssetReferences(rewritten, currentPath, sourcePath, targetPath, originalPath, resolveShort);
    rewritten = rewriteAssetReferences(rewritten, currentPath, sourcePath, targetPath, currentPath, resolveShort);
  }

  const remaining = new Set([
    ...collectReferences(rewritten, originalPath),
    ...collectReferences(rewritten, currentPath)
  ]);
  for (const sourcePath of referenced) {
    if (remaining.has(sourcePath)) throw new Error(`无法改写${sourceLabel}附件链接：${sourcePath}`);
  }
  return { markdown: rewritten, attachments };
}

/**
 * Builds a complete publication plan without changing the Vault. All private
 * attachment bytes and existing public destinations are verified up front so
 * the caller can safely materialize the plan before exposing the Markdown.
 */
export async function planPrivateDraftPublication(
  vault: BinaryVault,
  markdown: string,
  originalPath: string,
  currentPath: string,
  otherPrivateNotes: readonly MarkdownSnapshot[]
): Promise<PrivateDraftPublicationPlan> {
  return planAttachmentTransfer(
    vault,
    markdown,
    originalPath,
    currentPath,
    otherPrivateNotes,
    collectPrivateAttachmentReferences,
    assetPathForHash,
    "私人",
    "公共"
  );
}

export async function planPublicNotePrivatization(
  vault: BinaryVault,
  markdown: string,
  originalPath: string,
  currentPath: string,
  otherPublicNotes: readonly MarkdownSnapshot[],
  collectReferences = collectMarkdownReferences,
  resolveShort?: (target: string, sourcePath: string) => string | undefined
): Promise<PrivateDraftPublicationPlan> {
  return planAttachmentTransfer(
    vault,
    markdown,
    originalPath,
    currentPath,
    otherPublicNotes,
    collectReferences,
    (hash, extension) => currentPath.startsWith(`${PRIVATE_FOLDER}/读书批注/`) && extension === "png"
      ? `${PRIVATE_CLIPS}${hash}.png` : `${PRIVATE_FOLDER}/${assetPathForHash(hash, extension)}`,
    "公共",
    "私人",
    resolveShort
  );
}
