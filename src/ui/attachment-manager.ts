import { Modal, Notice, Setting, type App } from "obsidian";
import type { CacheItem } from "../attachment-cache";
import { requestConfirmation } from "../confirm";
import type { SyncCoordinator } from "../sync";

const labels = { missing: "未下载", presentUnverified: "本机已有", verified: "校验通过", dirty: "使用中或待同步", conflict: "内容不符" };
const phases = { checking: "检查中", waiting: "下载中", applying: "安装中", paused: "已暂停", cancelled: "已取消", backoff: "等待重试", delivered: "已完成", stale: "清单已变化", protected: "已保护", failed: "失败" };
const unit = "MiB";
const mib = (bytes: number) => `${(bytes / 1048576).toFixed(2)} ${unit}`;

export class AttachmentManager extends Modal {
  private timer?: number;
  private generation = 0;
  private items: CacheItem[] = [];
  private page = 0;
  private list!: HTMLElement;

  constructor(app: App, private readonly sync: SyncCoordinator, private query = "") { super(app); }

  onOpen(): void {
    this.setTitle("附件传输与本地缓存");
    const status = this.contentEl.createDiv();
    let previous = "";
    const refresh = () => {
      const { batch, jobs } = this.sync.attachmentStatus();
      const signature = JSON.stringify({ batch, jobs });
      if (previous === signature) return;
      previous = signature;
      status.empty();
      const controls = new Setting(status).setName("公共附件").setDesc(batch ? `${phases[batch.phase]} · ${batch.current}/${batch.total} ${batch.message ?? ""}` : "仅管理本机公共附件");
      if (batch && ["checking", "waiting", "backoff", "paused"].includes(batch.phase)) {
        const paused = batch.phase === "paused";
        controls.addButton(b => b.setButtonText(paused ? "继续" : "暂停").onClick(() => this.sync.controlDownloads(paused ? "resume" : "pause")))
          .addButton(b => b.setButtonText("取消").onClick(() => this.sync.controlDownloads("cancel")));
      } else controls.addButton(b => b.setButtonText("下载全部").setTooltip("用于离线准备，建议在空闲时下载").onClick(() => this.run(() => this.sync.downloadAllAttachments())));
      for (const job of jobs.slice(0, 8)) status.createDiv({ text: `${job.direction === "upload" ? "上传" : "下载"} #${job.id} · ${mib(job.bytes)} / ${mib(job.total)} · ${job.consumers} 个请求` });
    };
    refresh();
    this.timer = window.setInterval(refresh, 400);
    new Setting(this.contentEl).setName("检查本地副本").addButton(b => b.setButtonText("完整性检查").onClick(() => this.load(true)))
      .addButton(b => b.setButtonText("刷新").onClick(() => this.load()));
    let limit = "1024";
    new Setting(this.contentEl).setName("按容量释放").setDesc(`上限单位为 ${unit}。按修改时间从旧到新处理，清理前会回读远端文件，产生下载流量。`)
      .addText(t => t.setValue(limit).onChange(v => { limit = v; }))
      .addButton(b => b.setButtonText("清理至上限").onClick(async () => {
        if (!/^\d+$/.test(limit)) { new Notice("请输入非负整数"); return; }
        const bytes = Number(limit) * 1048576;
        if (!await requestConfirmation(this.app, { title: "释放本地缓存", message: `将已发布且可恢复的公共缓存清理至 ${limit} MiB。保留使用中、离线保留及有修改的文件。`, confirmText: "清理" })) return;
        await this.run(async () => {
          const result = await this.sync.attachmentCache.trim(bytes);
          new Notice(`释放 ${mib(result.released)}，跳过 ${result.skipped} 个`);
        });
      }));
    new Setting(this.contentEl).setName("按路径筛选").addSearch(s => s.setValue(this.query).onChange(value => { this.query = value; this.page = 0; this.render(); }));
    this.list = this.contentEl.createDiv();
    void this.load();
  }

  private async run(operation: () => Promise<void>): Promise<void> {
    try { await operation(); if (this.timer !== undefined) await this.load(); }
    catch (error) { new Notice(error instanceof Error ? error.message : String(error)); }
  }

  private async load(verify = false): Promise<void> {
    const generation = ++this.generation;
    this.list.setText(verify ? "正在校验附件内容…" : "正在读取本地缓存…");
    try {
      const items = await this.sync.attachmentCache.list(verify);
      if (generation !== this.generation) return;
      this.items = items;
      this.render();
    } catch (error) { if (generation === this.generation) this.list.setText(String(error)); }
  }

  private render(): void {
    const filtered = this.items.filter(item => item.path.toLowerCase().includes(this.query.toLowerCase()));
    const cache = this.sync.attachmentCache;
    this.list.empty();
    const present = this.items.filter(f => f.state !== "missing");
    const summary = new Setting(this.list).setName(`已缓存 ${present.length}/${this.items.length} · ${mib(present.reduce((sum, item) => sum + item.size, 0))}`)
      .setDesc(`匹配 ${filtered.length} 项 · 内容不符 ${this.items.filter(i => i.state === "conflict").length} 项`);
    if (this.page) summary.addButton(b => b.setButtonText("上一页").onClick(() => { this.page--; this.render(); }));
    if (this.page * 20 + 20 < filtered.length) summary.addButton(b => b.setButtonText("下一页").onClick(() => { this.page++; this.render(); }));
    for (const file of filtered.slice(this.page * 20, this.page * 20 + 20)) {
      const row = new Setting(this.list).setName(file.path).setDesc(`${labels[file.state]} · ${mib(file.size)}${file.pinned ? " · 离线保留" : ""}`);
      if (file.state === "missing") row.addButton(b => b.setButtonText("下载").onClick(() => this.run(() => this.sync.ensurePublicAsset(file.path))));
      if (file.state === "conflict") row.addButton(b => b.setButtonText("修复").onClick(async () => {
        if (await requestConfirmation(this.app, { title: "重新下载附件", message: `用核验后的远端内容替换本地副本？有待同步编辑的文件将跳过。\n${file.path}`, confirmText: "修复" })) await this.run(() => this.sync.repairAttachment(file.path));
      }));
      row.addButton(b => b.setButtonText(file.pinned ? "取消保留" : "离线保留").onClick(() => this.run(() => cache.pin(file.path, !file.pinned))));
      if (!file.pinned && ["verified", "presentUnverified"].includes(file.state)) row.addButton(b => b.setButtonText("释放").onClick(() => this.run(async () => { await cache.release(file.path); })));
    }
  }

  onClose(): void {
    this.generation++;
    window.clearInterval(this.timer);
    this.timer = undefined;
    this.contentEl.empty();
  }
}
