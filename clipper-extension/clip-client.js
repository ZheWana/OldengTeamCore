// Shared by the popup and the MV3 service worker.
const LAST_FOLDERS_KEY = "teamCoreClipperLastFolders";
const ARTICLE_PREFS_KEY = "teamCoreClipperArticlePrefs";
const BOOK_SCOPE_KEY = "teamCoreClipperBookScope";
const MENU_STATUS_KEY = "teamCoreClipperMenuStatus";
const COVER_SKIPPED = "封面下载失败，已跳过";
const BRIDGE_UNAVAILABLE = "连接 Obsidian 本地服务失败，请确认 Obsidian 已打开并重试";

function clipErrorMessage(error) {
  const message = error instanceof Error ? error.message : String(error);
  return /failed to fetch/i.test(message) ? BRIDGE_UNAVAILABLE : message;
}

async function discoverAndFetchContext() {
  for (const port of [27124, 27125, 27126, 27127, 27128]) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1200);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/clip/context`, {
        headers: { "X-Team-Core-Clipper": "1" }, signal: controller.signal, redirect: "error"
      });
      if (res.ok) {
        const ctx = await res.json();
        if (ctx?.vaultName && Array.isArray(ctx.privateFolders)) return { port, ctx };
      }
    } catch {
      // Try the next local bridge.
    } finally { clearTimeout(timer); }
  }
  throw new Error("未找到运行中的 Obsidian 本地服务，请打开 Obsidian 并重新连接");
}

function preferredFolder(scope, ctx, folders, book) {
  if (book) return scope === "private" ? "私人笔记/书库" : "书库";
  return folders?.[scope] || (scope === "private" ? ctx?.defaultPrivateFolder : ctx?.publicFolders?.[0]) || "";
}

async function ensureContentScript(tabId, frameId = 0) {
  try {
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, files: ["site-adapters.js", "content.js"] });
  } catch {
    throw new Error("当前页面不支持剪藏，请在普通网页重试");
  }
}

async function extractPage(tabId, frameId, mode, book, downloadImages) {
  const reply = await chrome.tabs.sendMessage(tabId, {
    type: "TEAM_CORE_EXTRACT", bookCard: Boolean(book), mode, downloadImages
  }, { frameId });
  if (!reply?.ok) throw new Error(reply?.error || "当前页面不支持提取");
  const data = reply.data;
  if (book && data.bookMeta?.sourceUrl !== book.sourceUrl) throw new Error("图书页面已变化，请重试");
  return data;
}

async function saveClip(port, extracted, book, options) {
  const { title, url, siteName, author, publishedAt, markdown, images } = extracted;
  const res = await fetch(`http://127.0.0.1:${port}/clip/save`, {
    method: "POST", redirect: "error",
    headers: { "Content-Type": "application/json", "X-Team-Core-Clipper": "1" },
    body: JSON.stringify({
      title, url, siteName, author, publishedAt, markdown, images, ...options,
      bookMeta: book ? { ...extracted.bookMeta, title: options.title || book.title } : undefined
    })
  });
  const saved = await res.json().catch(error => {
    if (error instanceof TypeError) throw new Error(BRIDGE_UNAVAILABLE);
    return {};
  });
  if (!res.ok || !saved.ok) throw new Error(saved.error || `保存失败（HTTP ${res.status}）`);
  return saved;
}
