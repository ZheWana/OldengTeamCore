import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyReleaseMetadata, verifyRepositoryLinks, verifySite } from "../scripts/docs-checks.mjs";

let root;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "team-core-docs-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

function put(file, content) {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
}

describe("published guide", () => {
  const check = () => verifySite(root, "/team/", ["/", "/guide/start"]);
  const search = href => put("assets/chunks/@localSearchIndexroot.test.js",
    `export default ${JSON.stringify(JSON.stringify({ documentIds: { 0: href } }))};`);

  beforeEach(() => {
    put("package.json", { type: "module" });
    put("index.html", '<a href="./guide/start#%E5%85%A5%E9%97%A8">Start</a>');
    put("guide/start.html", '<h1 id="入门">Start</h1><img src="../logo.svg"><a href="/team/">Home</a>');
    put("logo.svg", "<svg/>");
    put("hashmap.json", { "index.md": "a", "guide_start.md": "b" });
    search("/team/guide/start#入门");
  });

  it("resolves clean URLs, relative images and encoded anchors below a deployment base", async () => {
    await expect(check()).resolves.toMatchObject({ pages: 2, sections: 1 });
  });

  it.each([
    ['<a href="./guide/gone">Gone</a>', /index.html: missing or non-public page.*guide\/gone/],
    ['<a href="/team/guide/start#gone">Gone</a>', /missing anchor.*#gone/],
    ['<img src="./gone.png">', /missing image.*gone.png/],
    ['<img src="/logo.svg">', /outside site base.*logo.svg/]
  ])("rejects a broken reference: %s", async (html, error) => {
    put("index.html", html);
    await expect(check()).rejects.toThrow(error);
  });

  it.each([
    ["draft.html", "draft", /draft.html: page outside/],
    ["internal/report.md", "draft", /report.md: raw Markdown/],
    ["hashmap.json", { "index.md": "a", "guide_start.md": "b", "draft.md": "c" }, /unexpected route draft.md/]
  ])("rejects an internal document leaked through %s", async (file, content, error) => {
    put(file, content);
    await expect(check()).rejects.toThrow(error);
  });

  it("rejects drafts even when only the search index exposes them", async () => {
    search("/team/internal/draft#notes");
    await expect(check()).rejects.toThrow(/localSearchIndex.*internal\/draft/);
  });
});

describe("release documentation", () => {
  beforeEach(() => {
    put("package.json", { version: "1.2.3" });
    put("manifest.json", { version: "1.2.3", minAppVersion: "1.0.0" });
    put("versions.json", { "1.2.3": "1.0.0" });
    put("CHANGELOG.md", "## Unreleased\n\n## 1.2.3 - 2026-12-18\n\n- Change");
    put("docs/changelog.md", "## 1.2.3（2026-12-18）\n\n- 更新");
    put(".github/release-notes/1.2.3.md", "# Oldeng Team Core 1.2.3\n\n- Change");
  });

  it("allows unreleased work above the current release and requires an exact tag", () => {
    expect(verifyReleaseMetadata({ root, tag: "1.2.3" }).version).toBe("1.2.3");
    expect(() => verifyReleaseMetadata({ root, tag: "v1.2.3" })).toThrow(/Tag v1.2.3/);
  });

  it.each([
    ["CHANGELOG.md", "## 1.2.30\n- Other release"],
    ["docs/changelog.md", "## 1.2.3\n<!-- TODO -->\n---\n## 1.2.2\n- Old"],
    ["docs/changelog.md", "## 1.2.2\n- Old"],
    [".github/release-notes/1.2.3.md", "# Oldeng Team Core 1.2.2\n- Old"],
    ["versions.json", { "1.2.3": "1.0.1" }],
    ["package.json", { version: "1.2.4" }]
  ])("identifies stale or missing content in %s", (file, content) => {
    put(file, content);
    expect(() => verifyReleaseMetadata({ root })).toThrow(file);
  });
});

it("reports broken README links with line numbers and skips code examples", () => {
  put("README.md", "`[example](missing.md)`\r\n\r\n[guide](gone.md)");
  expect(() => verifyRepositoryLinks(root)).toThrow(/README.md:3:.*gone.md/);
});
