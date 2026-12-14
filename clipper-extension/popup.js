const LAST_LINK_TARGET_KEY = "teamCoreClipperLastLinkTarget";

let activePort = null;
let vaultContext = null;
let currentScope = "private";
let currentTab = null;
let selectedLinkTargetPath = "";
let bookMeta = null;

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

function foldersForScope() {
  if (!vaultContext) return [];
  return currentScope === "private" ? vaultContext.privateFolders : vaultContext.publicFolders;
}

function renderFolderDropdown(filterText = "") {
  if (bookMeta) return;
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

function showScope(scope) {
  currentScope = scope;
  for (const btn of document.querySelectorAll("#scopeSwitch .seg-btn")) {
    btn.classList.toggle("is-active", btn.dataset.scope === scope);
    btn.setAttribute("aria-pressed", String(btn.dataset.scope === scope));
  }
}

async function applyScope(scope) {
  showScope(scope);
  if (bookMeta) {
    $("folderInput").value = preferredFolder(scope, vaultContext, null, bookMeta);
    $("folderList").hidden = true;
    $("linkNoteList").hidden = true;
    if (scope === "private" && !selectedLinkTargetPath.startsWith("私人笔记/")) {
      const target = linkTargets()[0];
      selectedLinkTargetPath = target?.path || "";
      $("linkNoteInput").value = target?.label || "";
      renderLinkSectionSelect(selectedLinkTargetPath);
    }
    return;
  }
  const stored = await chrome.storage.local.get(LAST_FOLDERS_KEY);
  if (currentScope !== scope || bookMeta) return;
  $("folderInput").value = preferredFolder(scope, vaultContext, stored[LAST_FOLDERS_KEY], null);
  $("folderList").hidden = true;
}

function linkTargets() {
  const targets = vaultContext?.linkTargets || [];
  return bookMeta && currentScope === "private" ? targets.filter(t => t.path.startsWith("私人笔记/")) : targets;
}

async function loadPageMeta() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tab || null;
  if (!tab?.id) return;
  $("titleInput").value = tab.title || "";
  try {
    await ensureContentScript(tab.id);
    const reply = await chrome.tabs.sendMessage(tab.id, { type: "TEAM_CORE_GET_META" }, { frameId: 0 });
    if (reply?.ok && reply.meta) {
      if (reply.meta.title) $("titleInput").value = reply.meta.title;
      $("modeSelect").value = reply.meta.hasSelection ? "selection" : "article";
      if (reply.meta.bookMeta) {
        bookMeta = reply.meta.bookMeta;
        $("titleInput").value = bookMeta.title;
      }
    }
  } catch {
    // Keep tab.title fallback.
  }
}

function renderLinkSectionSelect(targetPath, preferredSection = "") {
  const selectEl = $("linkSectionSelect");
  selectEl.innerHTML = "";
  const targets = linkTargets();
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
  const all = linkTargets();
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
  const targets = linkTargets();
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
  bookMeta = null;
  $("clipBtn").disabled = true;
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

    await loadPageMeta();
    const prefs = await chrome.storage.local.get(ARTICLE_PREFS_KEY);
    $("downloadImagesChk").checked = prefs[ARTICLE_PREFS_KEY]?.downloadImages !== false;
    $("clipPanel").classList.toggle("is-book", Boolean(bookMeta));
    $("folderInput").readOnly = Boolean(bookMeta);
    document.querySelector('label[for="titleInput"]').textContent = $("titleInput").placeholder = bookMeta ? "书名" : "文章标题";
    $("clipBtn").textContent = bookMeta ? "创建书籍卡" : "剪藏到 Obsidian";
    await applyScope("private");
    await initLinkTargetPicker();
    $("clipBtn").disabled = false;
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
  const book = bookMeta;
  const scope = currentScope;
  const folder = $("folderInput").value.trim();
  if (!folder) {
    setMsg("clipMsg", "请先选择或输入目标目录", "err");
    return;
  }

  const clipBtn = $("clipBtn");
  clipBtn.disabled = true;
  for (const btn of document.querySelectorAll("#scopeSwitch button")) btn.disabled = true;
  setMsg("clipMsg", "正在提取网页正文与图片…");

  try {
    await ensureContentScript(currentTab.id);
    const mode = book ? "article" : $("modeSelect").value;
    const downloadImages = Boolean(book) || $("downloadImagesChk").checked;
    const extracted = await extractPage(currentTab.id, 0, mode, book, downloadImages);
    const tags = $("tagsInput").value
      .split(/[\s,，]+/)
      .map((t) => t.trim().replace(/^#/, ""))
      .filter(Boolean);

    setMsg("clipMsg", `正在保存到 Obsidian（${extracted.images.length} 张图片）…`);
    const saved = await saveClip(activePort, extracted, book, {
      title: $("titleInput").value.trim() || book?.title || extracted.title,
      scope, folder, tags,
      addToKanban: $("addToKanbanChk").checked,
      linkTargetNotePath: $("addToKanbanChk").checked ? (selectedLinkTargetPath || $("linkNoteInput").value.trim()) : "",
      linkTargetSection: $("addToKanbanChk").checked ? $("linkSectionSelect").value : "",
      openInObsidian: $("openInObsidianChk").checked
    });
    if (book) {
      await chrome.storage.local.set({ [BOOK_SCOPE_KEY]: scope });
    } else {
      const prev = (await chrome.storage.local.get(LAST_FOLDERS_KEY))[LAST_FOLDERS_KEY] || {};
      prev[scope] = folder;
      await chrome.storage.local.set({ [LAST_FOLDERS_KEY]: prev, [ARTICLE_PREFS_KEY]: { scope, downloadImages } });
    }
    if ($("addToKanbanChk").checked && selectedLinkTargetPath) {
      await chrome.storage.local.set({
        [LAST_LINK_TARGET_KEY]: { path: selectedLinkTargetPath, section: $("linkSectionSelect").value }
      });
    }

    const imgNote = extracted.coverSkipped ? `，${COVER_SKIPPED}` : saved.importedImages > 0 ? `，本地化 ${saved.importedImages} 张图` : "";
    const kanbanNote = saved.addedToKanban ? "，已插入链接" : "";
    setMsg("clipMsg", `✅ 已保存：${saved.path}${imgNote}${kanbanNote}`, "ok");
  } catch (error) {
    setMsg("clipMsg", `❌ ${clipErrorMessage(error)}`, "err");
  } finally {
    clipBtn.disabled = false;
    for (const btn of document.querySelectorAll("#scopeSwitch button")) btn.disabled = false;
  }
}

document.addEventListener("DOMContentLoaded", () => {
  void chrome.storage.session.get(MENU_STATUS_KEY).then(async stored => {
    const status = stored[MENU_STATUS_KEY];
    if (!status) return;
    setMsg("menuError", status.saved ? `上次右键剪藏已保存，${status.message}` : `上次右键剪藏失败：${clipErrorMessage(status.message)}`, status.saved ? "ok" : "err");
    $("menuError").hidden = false;
    await chrome.storage.session.remove(MENU_STATUS_KEY);
    if (!status.saved) await chrome.action.setBadgeText({ tabId: status.tabId, text: "" }).catch(() => {});
  });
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
    const exact = linkTargets().find((t) => t.label === val || t.path === val);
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
