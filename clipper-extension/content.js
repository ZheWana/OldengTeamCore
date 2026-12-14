(() => {
  if (window.__oldengTeamCoreClipperV2) return;
  window.__oldengTeamCoreClipperV2 = true;

  async function fetchImageViaBackground(url) {
    if (url.startsWith("data:")) {
      const m = /^data:([^;]+);base64,(.+)$/i.exec(url);
      if (m) return { base64: m[2], mime: m[1], filename: "inline.png" };
    }
    try {
      const reply = await chrome.runtime.sendMessage({ type: "TEAM_CORE_FETCH_IMAGE", url });
      if (reply?.ok && reply.base64) {
        return { base64: reply.base64, mime: reply.mime || "image/png", filename: reply.filename || "image.png" };
      }
    } catch {
      // Fallback to in-page fetch.
    }
    const res = await fetch(url, { credentials: "include", referrerPolicy: "no-referrer-when-downgrade", signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    if (!blob.size || blob.size > 15 * 1024 * 1024) throw new Error("Image empty or too large");
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || "");
        const comma = result.indexOf(",");
        resolve(comma >= 0 ? result.slice(comma + 1) : result);
      };
      reader.onerror = () => reject(reader.error || new Error("FileReader failed"));
      reader.readAsDataURL(blob);
    });
    const urlPath = (() => {
      try { return new URL(url).pathname; } catch { return ""; }
    })();
    const filename = urlPath.slice(urlPath.lastIndexOf("/") + 1) || "image.png";
    return { base64, mime: blob.type || "image/png", filename };
  }

  async function extractClip({ mode = "article", downloadImages = true, bookCard = false }) {
    const engine = window.TeamCoreClipperEngine;
    if (!engine) throw new Error("剪藏提取引擎未加载");
    const result = engine.extractDocument(document, location.href, { mode, downloadImages, bookCard, win: window });
    let markdown = result.markdown;
    const images = [];
    if (bookCard && !result.bookMeta) throw new Error("图书页面已变化，请重新打开剪藏弹窗");
    let coverSkipped = false;
    if (bookCard && result.bookMeta.coverUrl) {
      try {
        const data = await fetchImageViaBackground(result.bookMeta.coverUrl);
        if (!data.mime?.startsWith("image/") || !data.base64) throw new Error("无效的图书封面");
        images.push({ placeholder: "book-cover", ...data });
      } catch {
        // A cover URL promises a local image to the bridge. Submit a coverless card instead.
        delete result.bookMeta.coverUrl;
        coverSkipped = true;
      }
    }

    if (downloadImages && Array.isArray(result.imageUrls) && result.imageUrls.length > 0) {
      for (const entry of result.imageUrls) {
        try {
          const data = await fetchImageViaBackground(entry.url);
          images.push({
            placeholder: entry.placeholder,
            base64: data.base64,
            mime: data.mime,
            filename: data.filename
          });
        } catch {
          markdown = markdown.replaceAll(`![[${entry.placeholder}]]`, `![](${entry.url})`);
        }
      }
    }

    return {
      title: result.title,
      url: result.url,
      siteName: result.siteName,
      author: result.author,
      publishedAt: result.publishedAt || "",
      adapterId: result.adapterId,
      bookMeta: result.bookMeta,
      coverSkipped,
      markdown,
      images,
      totalImages: bookCard ? images.length : result.imageUrls.length
    };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    const engine = window.TeamCoreClipperEngine;
    if (msg?.type === "TEAM_CORE_GET_META") {
      sendResponse({ ok: true, meta: engine ? engine.pickSiteMeta(document, location.href, window) : { title: document.title } });
      return false;
    }
    if (msg?.type === "TEAM_CORE_EXTRACT") {
      extractClip({ mode: msg.mode, downloadImages: msg.downloadImages, bookCard: msg.bookCard })
        .then((data) => sendResponse({ ok: true, data }))
        .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      return true;
    }
    return false;
  });
})();
