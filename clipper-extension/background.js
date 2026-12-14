importScripts("clip-client.js");

const menuItems = [
  { id: "clip-page", title: "剪藏当前页面到 Oldeng Team Core", contexts: ["page"] },
  { id: "clip-selection", title: "剪藏选中内容到 Oldeng Team Core", contexts: ["selection"] }
];

let registering = false;
function registerMenus() {
  if (registering) return;
  registering = true;
  chrome.contextMenus.removeAll(() => {
    registering = false;
    if (chrome.runtime.lastError) {
      console.error(chrome.runtime.lastError.message);
      return;
    }
    for (const item of menuItems) chrome.contextMenus.create(item, () => {
      if (chrome.runtime.lastError) console.error(chrome.runtime.lastError.message);
    });
  });
}
chrome.runtime.onInstalled.addListener(registerMenus);
chrome.runtime.onStartup.addListener(registerMenus);

const pendingTabs = new Set();
const clearTimers = new Map();
async function badge(tabId, text, color) {
  await chrome.action.setBadgeBackgroundColor({ tabId, color });
  await chrome.action.setBadgeText({ tabId, text });
}

async function clipFromMenu(info, tab) {
  const tabId = tab?.id;
  if (!Number.isInteger(tabId) || pendingTabs.has(tabId) || !menuItems.some(item => item.id === info.menuItemId)) return;
  pendingTabs.add(tabId);
  clearTimeout(clearTimers.get(tabId));
  clearTimers.delete(tabId);
  try {
    await badge(tabId, "…", "#2563eb");
    const selection = info.menuItemId === "clip-selection";
    const frameId = info.frameId ?? 0;
    await ensureContentScript(tabId, frameId);
    const [reply, prefs, { port, ctx }] = await Promise.all([
      chrome.tabs.sendMessage(tabId, { type: "TEAM_CORE_GET_META" }, { frameId }),
      chrome.storage.local.get([ARTICLE_PREFS_KEY, BOOK_SCOPE_KEY, LAST_FOLDERS_KEY]),
      discoverAndFetchContext()
    ]);
    if (!reply?.ok) throw new Error("读取页面失败，请刷新后重试");
    const book = !selection && reply.meta.bookMeta;
    const article = prefs[ARTICLE_PREFS_KEY];
    const scope = (book ? prefs[BOOK_SCOPE_KEY] : article?.scope) === "public" ? "public" : "private";
    const folder = preferredFolder(scope, ctx, prefs[LAST_FOLDERS_KEY], book);
    if (!folder) throw new Error("请先在扩展弹窗中选择剪藏目录");
    const extracted = await extractPage(tabId, frameId, selection ? "selection" : "article", book, Boolean(book) || article?.downloadImages !== false);
    await saveClip(port, extracted, book, { scope, folder, openInObsidian: false });
    if (extracted.coverSkipped) {
      await chrome.storage.session.set({ [MENU_STATUS_KEY]: { tabId, saved: true, message: COVER_SKIPPED } });
    } else {
      await chrome.storage.session.remove(MENU_STATUS_KEY);
    }
    await badge(tabId, "✓", "#15803d");
    clearTimers.set(tabId, setTimeout(() => {
      clearTimers.delete(tabId);
      chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {}); // Tab may have closed.
    }, 3000));
  } catch (error) {
    const message = clipErrorMessage(error);
    await chrome.storage.session.set({ [MENU_STATUS_KEY]: { tabId, message } });
    await badge(tabId, "!", "#dc2626").catch(() => {});
  } finally {
    pendingTabs.delete(tabId);
  }
}
chrome.contextMenus.onClicked.addListener(clipFromMenu);

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== "TEAM_CORE_FETCH_IMAGE" || !msg.url) return false;
  (async () => {
    const request = credentials => fetch(msg.url, {
      credentials, referrerPolicy: "no-referrer", signal: AbortSignal.timeout(5000)
    });
    let res = await request("omit");
    if (res.status === 401 || res.status === 403) res = await request("include");
    if (!res.ok) throw new Error(`图片下载失败（HTTP ${res.status}）`);
    const blob = await res.blob();
    if (!blob.size || blob.size > 15 * 1024 * 1024) {
      throw new Error("图片为空或超过 15 MB");
    }
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let binary = "";
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    const base64 = btoa(binary);
    const urlPath = (() => {
      try { return new URL(msg.url).pathname; } catch { return ""; }
    })();
    const filename = urlPath.slice(urlPath.lastIndexOf("/") + 1) || "image.png";
    sendResponse({ ok: true, base64, mime: blob.type || "image/png", filename });
  })().catch((err) => {
    sendResponse({ ok: false, error: err instanceof TypeError ? "图片下载失败，请检查网络连接" : err.message });
  });
  return true;
});
