import { FileSystemAdapter, type App } from "obsidian";
import type { BookPrompt } from "../ai-events";
import { sha256Hex } from "../crypto";
import type { InlineAi } from "./inline-ai";

export type BookAi = Pick<InlineAi, "running" | "checkBookAccess" | "askBook" | "closeBook" | "sendNote">;

export type BookPanel = {
  host: HTMLElement;
  image?: Blob;
  onClose?: () => void;
} & (
  | { standalone: true; external?: boolean; context: BookPrompt & { citation: string } }
  | { standalone?: false; context: BookPrompt; shared: boolean; save: (markdown: string) => Promise<void> }
);

export function renderBookContext(root: HTMLElement, panel: BookPanel, preview?: string): void {
  const quote = root.createDiv({ cls: "tc-book-ai-quote" });
  if (preview) quote.createEl("img", { attr: { src: preview, alt: panel.context.quote } });
  else quote.createDiv({ text: panel.context.quote });
  if (!panel.standalone) quote.createEl("small", { text: panel.shared ? "存为批注后团队可见" : "存为批注后仅自己可见" });
}

// Each stage rebuilds the header. Delegate to the persistent card so capture
// and the preferred position survive even a reply arriving during a drag.
export function bindBookDrag(root: HTMLElement, host: HTMLElement): () => void {
  const win = root.ownerDocument.defaultView!;
  let position: { x: number; y: number } | undefined;
  let observer: ResizeObserver | undefined;
  let stop: (() => void) | undefined;

  const place = (x: number, y: number) => {
    const { width, height } = root.getBoundingClientRect();
    const left = Math.max(0, Math.min(x, host.clientWidth - width));
    const top = Math.max(0, Math.min(y, host.clientHeight - height));
    root.style.inset = `${top}px auto auto ${left}px`;
    return { x: left, y: top };
  };

  const start = (event: PointerEvent) => {
    const target = event.target as Element;
    if (stop || !event.isPrimary || event.button !== 0 || target.closest("button, .tc-ai-turns") ||
        target.closest(".tc-ai-head")?.parentElement !== root) return;
    event.preventDefault();
    const { pointerId } = event;
    const rect = root.getBoundingClientRect();
    const dx = event.clientX - rect.left, dy = event.clientY - rect.top;
    let source: GlobalEventHandlers = root;
    try {
      root.setPointerCapture(pointerId);
      if (!root.hasPointerCapture(pointerId)) source = win;
    }
    catch { source = win; }
    const controller = new AbortController();
    const { signal } = controller;
    root.classList.add("is-dragging");

    const move = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      const box = host.getBoundingClientRect();
      position = place(e.clientX - box.left - host.clientLeft - dx, e.clientY - box.top - host.clientTop - dy);
      if (!observer) {
        // Re-clamp on pane resizes and animated card height changes without
        // losing the user's location when the available space grows again.
        observer = new ResizeObserver(() => { if (position) place(position.x, position.y); });
        observer.observe(host);
        observer.observe(root, { box: "border-box" });
      }
    };
    const end = (e: PointerEvent) => { if (e.pointerId === pointerId) stop?.(); };
    stop = () => {
      controller.abort();
      root.classList.remove("is-dragging");
      if (root.hasPointerCapture?.(pointerId)) root.releasePointerCapture(pointerId);
      stop = undefined;
    };
    source.addEventListener("pointermove", move, { signal });
    source.addEventListener("pointerup", end, { signal });
    source.addEventListener("pointercancel", end, { signal });
    root.addEventListener("lostpointercapture", end, { signal });
    win.addEventListener("blur", stop, { signal });
  };
  root.addEventListener("pointerdown", start);
  return () => {
    stop?.();
    observer?.disconnect();
    root.removeEventListener("pointerdown", start);
  };
}

// A clip belongs to a live reader panel, never to the synced asset store.
// Serialize cleanup with writes: two readers can select identical pixels.
export class BookClips {
  private readonly dir: string;
  private readonly owners = new Map<HTMLElement, string>();
  private pending: Promise<void>;

  constructor(private readonly app: App) {
    this.dir = `${app.vault.configDir}/plugins/team-core/ai-clips`;
    this.pending = this.cleanStale().catch(() => {});
  }

  private async cleanStale(): Promise<void> {
    const adapter = this.app.vault.adapter;
    if (!await adapter.exists(this.dir)) return;
    for (const file of (await adapter.list(this.dir)).files) {
      if (file.startsWith(`${this.dir}/`) && /^[a-f0-9]{64}\.png$/.test(file.slice(this.dir.length + 1))) await adapter.remove(file);
    }
  }

  acquire(host: HTMLElement, image: Blob): Promise<string> {
    const task = this.pending.then(async () => {
      const adapter = this.app.vault.adapter;
      if (!(adapter instanceof FileSystemAdapter)) throw new Error("需要桌面本地文件系统才能发送框选截图");
      const bytes = await image.arrayBuffer();
      const path = `${this.dir}/${await sha256Hex(bytes)}.png`;
      if (!await adapter.exists(this.dir)) await adapter.mkdir(this.dir);
      if (![...this.owners.values()].includes(path)) {
        try { await adapter.writeBinary(path, bytes); }
        catch (error) { await adapter.remove(path).catch(() => {}); throw error; }
      }
      this.owners.set(host, path);
      return adapter.getFullPath(path);
    });
    this.pending = task.then(() => {}, () => {});
    return task;
  }

  release(host: HTMLElement): void {
    this.pending = this.pending.then(async () => {
      const path = this.owners.get(host);
      this.owners.delete(host);
      if (path && ![...this.owners.values()].includes(path)) await this.app.vault.adapter.remove(path);
    }).catch(() => {});
  }
}
