import { describe, expect, it } from "vitest";
import { FILE_AUTHORS_PATH, MANIFEST_PATH, PRIVATE_FOLDER } from "../src/constants";
import { SHARED_PLUGIN_STATE_PATH } from "../src/shared-plugins";
import { formatSyncGuardError, MAX_PUBLIC_GIT_BINARY_BYTES, validatePublicChangesBeforeCommit } from "../src/sync-guard";
import { DEFAULT_SETTINGS } from "../src/types";
import { normalizeVaultPath, type BinaryVault } from "../src/vault";

function createMemoryVault(entries: Record<string, string | Uint8Array>): BinaryVault {
  const files = new Map<string, Uint8Array>();
  for (const [key, value] of Object.entries(entries)) {
    const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
    files.set(normalizeVaultPath(key), bytes);
  }
  return {
    async read(p) {
      const data = files.get(normalizeVaultPath(p));
      if (!data) throw new Error(`ENOENT: ${p}`);
      return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    },
    async write(p, data) { files.set(normalizeVaultPath(p), new Uint8Array(data.slice(0))); },
    async append() {},
    async exists(p) { return files.has(normalizeVaultPath(p)); },
    async stat(p) {
      const data = files.get(normalizeVaultPath(p));
      return data ? { type: "file", size: data.byteLength, mtime: 0 } : null;
    },
    async list() { return { files: [...files.keys()], folders: [] }; },
    async mkdir() {},
    async remove(p) { files.delete(normalizeVaultPath(p)); },
    async rmdir() {},
    async rename() {}
  };
}

describe("Pre-Sync hard guardrails", () => {
  it("blocks corrupted .team/*.json metadata files", async () => {
    const vault = createMemoryVault({
      [MANIFEST_PATH]: "{ invalid json",
      [SHARED_PLUGIN_STATE_PATH]: JSON.stringify({ version: 99, enabled: "bad" }),
      [FILE_AUTHORS_PATH]: JSON.stringify({ version: 1, files: { "bad.txt": ["a"] } })
    });
    const violations = await validatePublicChangesBeforeCommit(
      vault,
      [MANIFEST_PATH, SHARED_PLUGIN_STATE_PATH, FILE_AUTHORS_PATH],
      DEFAULT_SETTINGS,
      ".obsidian"
    );
    expect(violations.map((v) => v.kind)).toEqual(["corrupted-meta", "corrupted-meta", "corrupted-meta"]);
    expect(formatSyncGuardError(violations)).toContain("元数据文件已损坏");
  });

  it("blocks private-link leaks, credential leaks, junk files, and oversized binaries", async () => {
    const vault = createMemoryVault({
      "技术笔记/私链.md": `# 标题\n![[${PRIVATE_FOLDER}/assets/pic.png]]\n`,
      "技术笔记/泄露配置.md": "分享一下配置 tc1.ABCDEFGHIJKLMNOPQRSTUVWXYZ123456\n",
      "技术笔记/泄露密码.md": "密码是 SuperSecretPass123\n",
      "debug.log": "some log\n",
      "node_modules/pkg/index.js": "module.exports = 1;\n",
      "技术笔记/diagram.png": new Uint8Array([137, 80, 78, 71]),
      "archive/big.bin": new Uint8Array(MAX_PUBLIC_GIT_BINARY_BYTES + 16),
      "技术笔记/正常笔记.md": `# 正常笔记\n请勿把 \`${PRIVATE_FOLDER}/\` 提交到公共仓库。\n`
    });

    const violations = await validatePublicChangesBeforeCommit(
      vault,
      [
        "技术笔记/私链.md",
        "技术笔记/泄露配置.md",
        "技术笔记/泄露密码.md",
        "debug.log",
        "node_modules/pkg/index.js",
        "技术笔记/diagram.png",
        "archive/big.bin",
        "技术笔记/正常笔记.md"
      ],
      { ...DEFAULT_SETTINGS, gitPassword: "SuperSecretPass123" },
      ".obsidian"
    );

    expect(violations.map((v) => [v.path, v.kind])).toEqual([
      ["技术笔记/私链.md", "private-link"],
      ["技术笔记/泄露配置.md", "leaked-secret"],
      ["技术笔记/泄露密码.md", "leaked-secret"],
      ["debug.log", "junk-file"],
      ["node_modules/pkg/index.js", "junk-file"],
      ["技术笔记/diagram.png", "raw-image"],
      ["archive/big.bin", "oversized-binary"]
    ]);
  });

  it("ignores private-link syntax examples but still blocks active links and credential examples", async () => {
    const example = [
      `输入 \`[[${PRIVATE_FOLDER}/draft.md]]\`。`,
      "",
      "```md",
      `![image](${PRIVATE_FOLDER}/assets/example.png)`,
      "```"
    ].join("\n");
    const vault = createMemoryVault({
      "guide.md": example,
      "private-note-link.md": `${example}\n\n[[${PRIVATE_FOLDER}/draft.md]]`,
      "credentials.md": `${example}\n\n\`SuperSecretPass123\``
    });
    const violations = await validatePublicChangesBeforeCommit(
      vault,
      ["guide.md", "private-note-link.md", "credentials.md"],
      { ...DEFAULT_SETTINGS, gitPassword: "SuperSecretPass123" },
      ".obsidian"
    );
    expect(violations.map(({ path, kind }) => [path, kind])).toEqual([
      ["private-note-link.md", "private-link"],
      ["credentials.md", "leaked-secret"]
    ]);
  });
});
