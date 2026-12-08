chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== "TEAM_CORE_FETCH_IMAGE" || !msg.url) return false;
  (async () => {
    const res = await fetch(msg.url, {
      credentials: "include",
      referrerPolicy: "no-referrer"
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    if (!blob.size || blob.size > 15 * 1024 * 1024) {
      throw new Error("Image empty or too large");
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
    sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
  });
  return true;
});
