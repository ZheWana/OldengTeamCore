const LAST_FOLDERS_KEY = "teamCoreClipperLastFolders";
const LAST_LINK_TARGET_KEY = "teamCoreClipperLastLinkTarget";
const CANDIDATE_PORTS = [27124, 27125, 27126, 27127, 27128];

let activePort = null;
let vaultContext = null;
let currentScope = "private";
let currentTab = null;
let selectedLinkTargetPath = "";

const $ = (id) => document.getElementById(id);

function setStatusDot(state) {
  const dot = $("statusDot");
  dot.classList.remove("is-online", "is-error");
  if (state === "online") dot.classList.add("is-online");
  else if (state === "error") dot.classList.add("is-error");
}

function setMsg(elId, text, type = "") {
  const el = $(elId);
  el.textContent = text;
  el.classList.remove("is-ok", "is-err");
  if (type === "ok") el.classList.add("is-ok");
  if (type === "err") el.classList.add("is-err");
}

async function discoverAndFetchContext() {
  for (const port of CANDIDATE_PORTS) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1200);
      const res = await fetch(`http://127.0.0.1:${port}/clip/context`, {
        method: "GET",
        headers: { "X-Team-Core-Clipper": "1" },
        signal: controller.signal
      });
      clearTimeout(timer);
      if (res.ok) {
        const ctx = await res.json();
        return { port, ctx };
      }
    } catch {
      // Try next candidate port.
    }
  }
  throw new Error("未找到运行中的 Obsidian 本地服务（端口 27124-27128）");
}

function foldersForScope() {
  if (!vaultContext) return [];
  return currentScope === "private" ? vaultContext.privateFolders : vaultContext.publicFolders;
}

function renderFolderDropdown(filterText = "") {
  const listEl = $("folderList");
  const all = foldersForScope();
  const q = filterText.trim().toLowerCase();
  const matched = q ? all.filter((f) => f.toLowerCase().includes(q)) : all;
  listEl.innerHTML = "";
  if (!matched.length) {
    listEl.hidden = true;
    return;
  }
  const currentVal = $("folderInput").value.trim();
  for (const folder of matched.slice(0, 60)) {
    const item = document.createElement("div");
    item.className = "folder-item" + (folder === currentVal ? " is-selected" : "");
    item.textContent = folder;
    item.addEventListener("mousedown", (evt) => {
      evt.preventDefault();
      $("folderInput").value = folder;
      listEl.hidden = true;
    });
    listEl.appendChild(item);
  }
  listEl.hidden = false;
}

async function applyScope(scope) {
  currentScope = scope;
  for (const btn of document.querySelectorAll("#scopeSwitch .seg-btn")) {
    btn.classList.toggle("is-active", btn.dataset.scope === scope);
  }
  const stored = await chrome.storage.local.get(LAST_FOLDERS_KEY);
  const lastMap = stored[LAST_FOLDERS_KEY] || {};
  const candidates = foldersForScope();
  const preferred = lastMap[scope] || (scope === "private" ? vaultContext?.defaultPrivateFolder : candidates[0]) || "";
  $("folderInput").value = preferred;
  $("folderList").hidden = true;
}

async function ensureContentScript(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["site-adapters.js", "content.js"] });
  } catch {
    // Restricted pages (chrome://, edge://) cannot inject scripts.
  }
}

async function loadPageMeta() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tab || null;
  if (!tab?.id) return;
  $("titleInput").value = tab.title || "";
  await ensureContentScript(tab.id);
  try {
    const reply = await chrome.tabs.sendMessage(tab.id, { type: "TEAM_CORE_GET_META" });
    if (reply?.ok && reply.meta) {
      if (reply.meta.title) $("titleInput").value = reply.meta.title;
      if (reply.meta.hasSelection) $("modeSelect").value = "selection";
    }
  } catch {
    // Keep tab.title fallback.
  }
}

function renderLinkSectionSelect(targetPath, preferredSection = "") {
  const selectEl = $("linkSectionSelect");
  selectEl.innerHTML = "";
  const targets = vaultContext?.linkTargets || [];
  const found = targets.find((t) => t.path === targetPath || t.label === targetPath);
  if (found?.isKanban) {
    if (!found.sections.length) {
      const opt = document.createElement("option");
      opt.value = "灵感";
      opt.textContent = "看板列：灵感（自动创建）";
      selectEl.appendChild(opt);
    } else {
      for (const sec of found.sections) {
        const opt = document.createElement("option");
        opt.value = sec;
        opt.textContent = `看板列：${sec}`;
        selectEl.appendChild(opt);
      }
      selectEl.value = found.sections.includes(preferredSection) ? preferredSection : found.sections[0];
    }
  } else {
    const endOpt = document.createElement("option");
    endOpt.value = "";
    endOpt.textContent = "笔记末尾（默认）";
    selectEl.appendChild(endOpt);
    for (const sec of found?.sections || []) {
      const opt = document.createElement("option");
      opt.value = sec;
      opt.textContent = `标题：${sec}`;
      selectEl.appendChild(opt);
    }
    selectEl.value = (found?.sections || []).includes(preferredSection) ? preferredSection : "";
  }
}

function renderLinkNoteDropdown(filterText = "") {
  const listEl = $("linkNoteList");
  const all = vaultContext?.linkTargets || [];
  const q = filterText.trim().toLowerCase();
  const matched = q ? all.filter((t) => t.label.toLowerCase().includes(q) || t.path.toLowerCase().includes(q)) : all;
  listEl.innerHTML = "";
  if (!matched.length) {
    listEl.hidden = true;
    return;
  }
  for (const target of matched.slice(0, 60)) {
    const item = document.createElement("div");
    item.className = "folder-item" + (target.path === selectedLinkTargetPath ? " is-selected" : "");
    if (target.isKanban) {
      const badge = document.createElement("span");
      badge.className = "target-badge";
      badge.textContent = "看板";
      item.appendChild(badge);
    }
    item.appendChild(document.createTextNode(target.label));
    item.addEventListener("mousedown", (evt) => {
      evt.preventDefault();
      selectedLinkTargetPath = target.path;
      $("linkNoteInput").value = target.label;
      listEl.hidden = true;
      renderLinkSectionSelect(target.path);
    });
    listEl.appendChild(item);
  }
  listEl.hidden = false;
}

async function initLinkTargetPicker() {
  const targets = vaultContext?.linkTargets || [];
  const stored = (await chrome.storage.local.get(LAST_LINK_TARGET_KEY))[LAST_LINK_TARGET_KEY] || null;
  const fallbackPath = vaultContext?.inboxTargetNotePath || targets[0]?.path || "";
  const initialTarget = targets.find((t) => t.path === stored?.path)
    || targets.find((t) => t.path === fallbackPath)
    || targets[0];
  if (initialTarget) {
    selectedLinkTargetPath = initialTarget.path;
    $("linkNoteInput").value = initialTarget.label;
    const prefSec = stored?.path === initialTarget.path ? stored.section : (vaultContext?.inboxTargetSection || "");
    renderLinkSectionSelect(initialTarget.path, prefSec);
  } else {
    selectedLinkTargetPath = "";
    $("linkNoteInput").value = "";
    renderLinkSectionSelect("", "");
  }
}

async function connectAndRender() {
  setStatusDot("");
  $("offlinePanel").hidden = true;
  $("clipPanel").hidden = false;
  $("retryBtn").hidden = false;
  setMsg("clipMsg", "正在连接本地 Obsidian…");

  try {
    const { port, ctx } = await discoverAndFetchContext();
    activePort = port;
    vaultContext = ctx;
    setStatusDot("online");
    const userLabel = vaultContext.displayName || vaultContext.username || "未设置账号";
    $("vaultBar").textContent = `已直连：${vaultContext.vaultName} · ${userLabel}`;
    $("vaultBar").hidden = false;

    await initLinkTargetPicker();
    await applyScope("private");
    await loadPageMeta();
    setMsg("clipMsg", "");
  } catch (error) {
    activePort = null;
    setStatusDot("error");
    $("vaultBar").hidden = true;
    $("clipPanel").hidden = true;
    $("retryBtn").hidden = true;
    $("offlinePanel").hidden = false;
    setMsg("offlineMsg", error instanceof Error ? error.message : String(error), "err");
  }
}

async function handleClip() {
  if (!activePort || !currentTab?.id) return;
  const folder = $("folderInput").value.trim();
  if (!folder) {
    setMsg("clipMsg", "请先选择或输入目标目录", "err");
    return;
  }

  const clipBtn = $("clipBtn");
  clipBtn.disabled = true;
  setMsg("clipMsg", "正在提取网页正文与图片…");

  try {
    await ensureContentScript(currentTab.id);
    const mode = $("modeSelect").value;
    const downloadImages = $("downloadImagesChk").checked;
    const extractReply = await chrome.tabs.sendMessage(currentTab.id, {
      type: "TEAM_CORE_EXTRACT",
      mode,
      downloadImages
    });
    if (!extractReply?.ok) {
      throw new Error(extractReply?.error || "当前页面不支持脚本提取（如浏览器内置页面）");
    }

    const extracted = extractReply.data;
    const tags = $("tagsInput").value
      .split(/[\s,，]+/)
      .map((t) => t.trim().replace(/^#/, ""))
      .filter(Boolean);

    setMsg("clipMsg", `正在保存到 Obsidian（${extracted.images.length} 张图片）…`);
    const saveRes = await fetch(`http://127.0.0.1:${activePort}/clip/save`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Team-Core-Clipper": "1"
      },
      body: JSON.stringify({
        title: $("titleInput").value.trim() || extracted.title,
        url: extracted.url,
        siteName: extracted.siteName,
        author: extracted.author,
        publishedAt: extracted.publishedAt,
        scope: currentScope,
        folder,
        tags,
        markdown: extracted.markdown,
        images: extracted.images,
        addToKanban: $("addToKanbanChk").checked,
        linkTargetNotePath: $("addToKanbanChk").checked ? (selectedLinkTargetPath || $("linkNoteInput").value.trim()) : "",
        linkTargetSection: $("addToKanbanChk").checked ? $("linkSectionSelect").value : "",
        openInObsidian: $("openInObsidianChk").checked
      })
    });
    const saved = await saveRes.json().catch(() => ({}));
    if (!saveRes.ok || !saved.ok) {
      throw new Error(saved.error || `保存失败（HTTP ${saveRes.status}）`);
    }

    const prev = (await chrome.storage.local.get(LAST_FOLDERS_KEY))[LAST_FOLDERS_KEY] || {};
    prev[currentScope] = folder;
    await chrome.storage.local.set({ [LAST_FOLDERS_KEY]: prev });
    if ($("addToKanbanChk").checked && selectedLinkTargetPath) {
      await chrome.storage.local.set({
        [LAST_LINK_TARGET_KEY]: { path: selectedLinkTargetPath, section: $("linkSectionSelect").value }
      });
    }

    const imgNote = saved.importedImages > 0 ? `，本地化 ${saved.importedImages} 张图` : "";
    const kanbanNote = saved.addedToKanban ? "，已插入链接" : "";
    setMsg("clipMsg", `✅ 已保存：${saved.path}${imgNote}${kanbanNote}`, "ok");
  } catch (error) {
    setMsg("clipMsg", `❌ ${error instanceof Error ? error.message : String(error)}`, "err");
  } finally {
    clipBtn.disabled = false;
  }
}

document.addEventListener("DOMContentLoaded", () => {
  $("retryBtn").addEventListener("click", () => void connectAndRender());
  $("reconnectBtn").addEventListener("click", () => void connectAndRender());

  for (const btn of document.querySelectorAll("#scopeSwitch .seg-btn")) {
    btn.addEventListener("click", () => {
      void applyScope(btn.dataset.scope);
    });
  }

  const folderInput = $("folderInput");
  folderInput.addEventListener("focus", () => renderFolderDropdown(folderInput.value));
  folderInput.addEventListener("input", () => renderFolderDropdown(folderInput.value));
  folderInput.addEventListener("blur", () => {
    setTimeout(() => { $("folderList").hidden = true; }, 120);
  });

  $("addToKanbanChk").addEventListener("change", () => {
    $("linkTargetBox").hidden = !$("addToKanbanChk").checked;
  });

  const linkNoteInput = $("linkNoteInput");
  linkNoteInput.addEventListener("focus", () => renderLinkNoteDropdown(linkNoteInput.value));
  linkNoteInput.addEventListener("input", () => {
    const val = linkNoteInput.value.trim();
    const exact = (vaultContext?.linkTargets || []).find((t) => t.label === val || t.path === val);
    selectedLinkTargetPath = exact ? exact.path : val;
    renderLinkNoteDropdown(val);
    if (exact) renderLinkSectionSelect(exact.path);
  });
  linkNoteInput.addEventListener("blur", () => {
    setTimeout(() => { $("linkNoteList").hidden = true; }, 120);
  });

  $("clipBtn").addEventListener("click", () => {
    void handleClip();
  });

  void connectAndRender();
});
