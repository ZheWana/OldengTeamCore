import { Modal, type App } from "obsidian";
import type { SyncSnapshot } from "../types";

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
