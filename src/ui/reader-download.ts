import { setIcon } from "obsidian";
import type { DownloadProgress } from "../attachment-transfer-machine";
import { hashFromAssetPath, legacyHashFromAssetPath } from "../vault";

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

/** One card per opening. Cancelling a reader releases only its own download request. */
export async function downloadBook(viewport: HTMLElement, title: string, controller: AbortController,
  start: (progress: DownloadProgress) => Promise<void>, retry: () => void): Promise<boolean> {
  const { signal } = controller;
  if (signal.aborted) return false;
  viewport.empty();
  const panel = viewport.createDiv("tc-reader-download");
  const card = panel.createDiv("tc-download-card");
  const icon = card.createSpan({ attr: { "aria-hidden": "true" } });
  setIcon(icon, "cloud-download");
  const name = title.trim();
  const label = name && !hashFromAssetPath(name) && !legacyHashFromAssetPath(name) ? `《${name}》` : "电子书";
  const heading = card.createEl("strong", { text: `正在下载${label}` });
  const bar = card.createEl("progress", { attr: { "aria-label": "电子书下载进度" } });
  const detail = card.createDiv({ text: "正在连接存储服务…", attr: { role: "status" } });
  const button = card.createEl("button", { text: "取消下载", attr: { type: "button" } });

  const stopped = (cancelled: boolean) => {
    setIcon(icon, cancelled ? "book-open" : "cloud-off");
    heading.textContent = label;
    bar.remove();
    detail.textContent = cancelled ? "已取消下载" : "下载失败，请稍后重试";
    button.textContent = "重新下载";
    button.className = "mod-cta";
    button.onclick = () => {
      button.disabled = true;
      if (panel.parentElement === viewport) retry();
    };
  };
  button.onclick = () => {
    controller.abort();
    stopped(true);
  };
  const progress: DownloadProgress = ({ loaded, total }) => {
    if (signal.aborted || bar.parentElement !== card || panel.parentElement !== viewport || !(total > 0)) return;
    const bytes = Math.min(total, Math.max(0, loaded));
    const percent = bytes === total ? 100 : Math.min(99, Math.round(100 * bytes / total));
    bar.setAttribute("max", String(total));
    bar.setAttribute("value", String(bytes));
    detail.textContent = `${size(bytes)} / ${size(total)} · ${percent}%`;
  };

  // Planning may still be waiting for the sync queue. Let the leaf finish
  // immediately on abort, even if the underlying request takes longer to exit.
  let cancel!: () => void;
  const cancelled = new Promise<void>(resolve => { cancel = resolve; });
  signal.addEventListener("abort", cancel, { once: true });
  try {
    await Promise.race([start(progress), cancelled]);
    if (signal.aborted || panel.parentElement !== viewport) return false;
    viewport.textContent = "正在打开电子书…";
    return true;
  } catch {
    if (!signal.aborted && panel.parentElement === viewport) stopped(false);
    return false;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
