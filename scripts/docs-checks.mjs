import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { parser } from "@lezer/markdown";
import { parseHTML } from "linkedom";

export function verifyReleaseMetadata({ tag, root = "." } = {}) {
  const json = file => JSON.parse(readFileSync(join(root, file), "utf8"));
  const manifest = json("manifest.json");
  const { version, minAppVersion } = manifest;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Unsupported manifest version: ${version}`);
  if (json("package.json").version !== version) throw new Error("package.json and manifest.json versions differ");
  if (!minAppVersion || json("versions.json")[version] !== minAppVersion) {
    throw new Error(`versions.json: expected ${version} to map to ${minAppVersion}`);
  }
  if (tag !== undefined && tag !== version) throw new Error(`Tag ${tag} must exactly match ${version}`);

  for (const file of ["CHANGELOG.md", "docs/changelog.md"]) {
    const text = readFileSync(join(root, file), "utf8").replace(/<!--[\s\S]*?-->/g, "");
    // Allow an Unreleased section, but the newest numbered entry must match exactly.
    const heading = /^##[ \t]+(\d+\.\d+\.\d+)(?=[ \t（]|$).*$/m.exec(text);
    if (heading?.[1] !== version) {
      throw new Error(`${file}: expected first release heading ## ${version}, found ${heading?.[1] ?? "none"}`);
    }
    const entry = text.slice(heading.index + heading[0].length).split(/^##[ \t]/m, 1)[0];
    if (!entry.replace(/^---\s*$/gm, "").trim()) throw new Error(`${file}: empty release entry for ${version}`);
  }
  const file = `.github/release-notes/${version}.md`;
  const [title, ...body] = readFileSync(join(root, file), "utf8").replace(/<!--[\s\S]*?-->/g, "").trim().split(/\r?\n/);
  if (title !== `# Oldeng Team Core ${version}` || !body.join("").trim()) {
    throw new Error(`${file}: expected # Oldeng Team Core ${version} followed by release notes`);
  }
  return manifest;
}

// These GitHub documents are outside the VitePress build. Parse Markdown so code samples are ignored.
export function verifyRepositoryLinks(root = ".") {
  for (const file of ["README.md", "README_EN.md", "CONTRIBUTING.md", "CHANGELOG.md", "SECURITY.md"]) {
    const text = readFileSync(join(root, file), "utf8").replaceAll("\r\n", "\n");
    parser.parse(text).iterate({
      enter(node) {
        if (node.name !== "URL") return;
        const href = text.slice(node.from, node.to);
        if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(href)) return;
        const target = decodeURIComponent(href.split(/[?#]/, 1)[0]);
        if (!existsSync(join(root, target))) {
          const line = text.slice(0, node.from).split("\n").length;
          throw new Error(`${file}:${line}: missing local target → ${href}`);
        }
      }
    });
  }
}

function pageFile(path) {
  if (!path || path.endsWith("/")) return `${path}index.html`;
  return path.endsWith(".html") ? path : `${path}.html`;
}

export async function verifySite(outDir, base, sidebarLinks) {
  // Only pages explicitly listed in the guide may ship, even if VitePress picked up a local draft.
  const allowed = new Set(sidebarLinks.map(link => pageFile(link.slice(1))));
  const files = new Set(readdirSync(outDir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => relative(outDir, join(entry.parentPath, entry.name)).replaceAll("\\", "/")));
  const read = file => readFileSync(join(outDir, file), "utf8");
  const pages = new Map();
  const errors = new Set();
  for (const file of files) {
    if (/\.md$/i.test(file)) errors.add(`${file}: raw Markdown in public build`);
    if (!/\.html?$/i.test(file)) continue;
    if (file !== "404.html" && !allowed.has(file)) errors.add(`${file}: page outside the public sidebar`);
    pages.set(file, parseHTML(read(file)).document);
  }
  const routes = new Set(Object.keys(JSON.parse(read("hashmap.json"))));
  for (const file of allowed) {
    if (!pages.has(file)) errors.add(`${file}: sidebar page missing from build`);
    const key = file.toLowerCase().replaceAll("/", "_").replace(/\.html$/, ".md");
    if (!routes.delete(key)) errors.add(`hashmap.json: missing route ${key}`);
  }
  for (const key of routes) errors.add(`hashmap.json: unexpected route ${key}`);

  const root = new URL(base, "https://docs.invalid/");
  function checkLink(source, href, kind = "link") {
    const report = problem => errors.add(`${source}: ${problem} → ${href}`);
    if (!href?.trim()) return report("empty URL");
    let url, path, anchor;
    try {
      url = new URL(href, kind === "search" ? root : new URL(source, root));
      if (url.origin !== root.origin) {
        if (kind === "search") report("external search entry");
        return;
      }
      if (!url.pathname.startsWith(root.pathname)) return report("outside site base");
      path = decodeURIComponent(url.pathname.slice(root.pathname.length));
      anchor = decodeURIComponent(url.hash.slice(1));
    } catch {
      return report("invalid URL");
    }
    if (kind === "image") {
      if (!files.has(path) || pages.has(path)) report("missing image");
      return;
    }
    if (kind === "link" && files.has(path) && !pages.has(path)) return;
    const file = pageFile(path);
    if (!allowed.has(file) || !pages.has(file)) return report("missing or non-public page");
    if (anchor && !pages.get(file).getElementById(anchor)) report("missing anchor");
  }
  for (const [file, document] of pages) {
    for (const link of document.querySelectorAll("a[href]")) checkLink(file, link.getAttribute("href"));
    for (const image of document.querySelectorAll("img, link[rel=icon]")) {
      checkLink(file, image.getAttribute(image.localName === "img" ? "src" : "href"), "image");
    }
  }

  // VitePress 1.x exports the serialized MiniSearch index as the chunk's default string.
  let sections = 0;
  for (const file of files) {
    if (!file.startsWith("assets/chunks/@localSearchIndex") || !file.endsWith(".js")) continue;
    const chunk = await import(pathToFileURL(join(outDir, file)).href);
    const { documentIds } = JSON.parse(chunk.default);
    for (const href of Object.values(documentIds)) {
      checkLink(file, href, "search");
      sections++;
    }
  }
  if (!sections) errors.add("Missing or empty VitePress local search index");
  if (errors.size) throw new Error(`Documentation checks failed:\n${[...errors].join("\n")}`);
  return { pages: allowed.size, sections };
}
