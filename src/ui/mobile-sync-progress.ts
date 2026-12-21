import { Modal, Notice, type App } from "obsidian";
import { MobileSyncSession } from "../sync-progress";
import type { SyncSnapshot } from "../types";

/** A manual request owns the waiting UI, never the coordinator's actual state. */
export class MobileSyncFeedback {
  private readonly session = new MobileSyncSession();
  private latest: SyncSnapshot = { state: "uninitialized", pendingFiles: [] };
  private modal?: MobileSyncProgressModal;
  private timer?: number;
  private pending = 0;
  private disposed = false;

  constructor(private readonly app: App) {}

  get notified(): boolean { return this.session.notified; }

  async runManual(run: () => Promise<void>): Promise<void> {
    if (this.latest.state === "syncing" || this.disposed) return run();
    this.pending++;
    try {
      if (this.pending === 1) this.show({ state: "syncing", pendingFiles: [] });
      await run();
    } finally {
      this.pending--;
      if (!this.pending) this.update(this.latest);
    }
  }

  update(snapshot: SyncSnapshot): void {
    if (this.disposed) return;
    this.latest = snapshot;
    // Startup inspection emits idle snapshots before the queued run starts.
    // Keep the same modal (and any background choice) until the request settles.
    if (snapshot.state === "syncing") this.show(snapshot);
    else if (!this.pending) {
      const action = this.session.update(snapshot);
      this.hide();
      if (action === "notify") new Notice("同步已完成");
    }
  }

  private show(snapshot: SyncSnapshot): void {
    if (this.session.update(snapshot) !== "show") return;
    if (this.modal) return this.modal.setSnapshot(snapshot);
    if (this.timer !== undefined) return;
    // Let the initiating touch finish before installing the modal backdrop.
    this.timer = window.setTimeout(() => {
      this.timer = undefined;
      const current = this.latest.state === "syncing" ? this.latest : snapshot;
      const modal = new MobileSyncProgressModal(this.app, current, () => {
        if (this.modal !== modal) return;
        this.session.dismissedForCurrentSync = true;
        this.modal = undefined;
      });
      this.modal = modal;
      modal.open();
    }, 0);
  }

  private hide(): void {
    if (this.timer !== undefined) window.clearTimeout(this.timer);
    this.timer = undefined;
    this.modal?.finish();
    this.modal = undefined;
  }

  dispose(): void {
    this.disposed = true;
    this.hide();
  }
}

export class MobileSyncProgressModal extends Modal {
  private canClose = false;
  private bar?: HTMLProgressElement;
  private phase!: HTMLElement;
  private count!: HTMLElement;
  private item!: HTMLElement;

  constructor(app: App, private snapshot: SyncSnapshot, private readonly background: () => void) {
    super(app);
  }

  // Ignore backdrop, close control and back navigation during a transfer.
  close(): void {
    if (this.canClose) super.close();
  }

  finish(): void {
    if (this.canClose) return;
    this.canClose = true;
    this.close();
  }

  onOpen(): void {
    this.modalEl.addClass("team-core-mobile-sync-modal");
    this.containerEl.addClass("team-core-sync-container");
    this.bar = this.contentEl.createEl("progress", { cls: "team-core-mobile-sync-progress", attr: { "aria-label": "整体同步进度" } });
    this.bar.max = 100;
    const summary = this.contentEl.createDiv("team-core-mobile-sync-summary");
    this.phase = summary.createEl("strong");
    this.count = summary.createSpan();
    this.item = this.contentEl.createEl("p", { cls: "team-core-mobile-sync-item" });
    const button = this.contentEl.createEl("button", { cls: "team-core-sync-background mod-cta", text: "后台执行", attr: { type: "button" } });
    button.onclick = () => {
      if (this.canClose) return;
      this.background();
      this.finish();
    };
    this.setSnapshot(this.snapshot);
  }

  setSnapshot(snapshot: SyncSnapshot): void {
    this.snapshot = snapshot;
    if (!this.bar) return;
    const p = snapshot.progress;
    const percent = p?.overallPercent ?? 0;
    this.titleEl.setText(`同步中 · ${percent}%`);
    this.bar.value = percent;
    this.phase.setText(p?.phase ?? "正在准备同步");
    this.count.setText(p && p.total > 0 ? `${p.current}/${p.total}` : "");
    this.item.setText(p?.item ?? "");
  }
}
