import { ItemView, Modal, Notice, TFile, WorkspaceLeaf, setIcon, setTooltip, type App } from "obsidian";
import type { LocalChangeCategory, LocalChangeItem, LocalChangeSnapshot, SyncSnapshot } from "../types";
import { requestConfirmation } from "../confirm";
import { PRIVATE_FOLDER } from "../constants";
import { LOCAL_CHANGES_VIEW_TYPE } from "./shared";

export { LOCAL_CHANGES_VIEW_TYPE };

type CategoryFilter = "all" | LocalChangeCategory;

interface DiffLine {
  kind: "context" | "added" | "removed" | "hunk";
  oldLine?: number;
  newLine?: number;
  text: string;
}

function computeUnifiedDiff(oldText: string, newText: string, contextLines = 3): { lines: DiffLine[]; added: number; removed: number } {
  const a = oldText ? oldText.replace(/\r\n?/g, "\n").split("\n") : [];
  const b = newText ? newText.replace(/\r\n?/g, "\n").split("\n") : [];

  // Trim shared prefix/suffix to keep LCS fast even on large JSON manifests
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1;
    endB -= 1;
  }

  const raw: DiffLine[] = [];
  for (let i = 0; i < start; i++) {
    raw.push({ kind: "context", oldLine: i + 1, newLine: i + 1, text: a[i] });
  }

  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);
  const maxLcsCells = 250_000;

  if (midA.length * midB.length <= maxLcsCells) {
    const m = midA.length;
    const n = midB.length;
    const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        raw.push({ kind: "context", oldLine: start + i + 1, newLine: start + j + 1, text: midA[i] });
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        raw.push({ kind: "removed", oldLine: start + i + 1, text: midA[i] });
        i += 1;
      } else {
        raw.push({ kind: "added", newLine: start + j + 1, text: midB[j] });
        j += 1;
      }
    }
    while (i < m) {
      raw.push({ kind: "removed", oldLine: start + i + 1, text: midA[i] });
      i += 1;
    }
    while (j < n) {
      raw.push({ kind: "added", newLine: start + j + 1, text: midB[j] });
      j += 1;
    }
  } else {
    for (let i = 0; i < midA.length; i++) raw.push({ kind: "removed", oldLine: start + i + 1, text: midA[i] });
    for (let j = 0; j < midB.length; j++) raw.push({ kind: "added", newLine: start + j + 1, text: midB[j] });
  }

  for (let k = 0; k < a.length - 1 - endA; k++) {
    raw.push({ kind: "context", oldLine: endA + 2 + k, newLine: endB + 2 + k, text: a[endA + 1 + k] });
  }

  let added = 0;
  let removed = 0;
  const keep = new Uint8Array(raw.length);
  for (let idx = 0; idx < raw.length; idx++) {
    if (raw[idx].kind === "added") added += 1;
    if (raw[idx].kind === "removed") removed += 1;
    if (raw[idx].kind !== "context") {
      const from = Math.max(0, idx - contextLines);
      const to = Math.min(raw.length - 1, idx + contextLines);
      for (let k = from; k <= to; k++) keep[k] = 1;
    }
  }

  const lines: DiffLine[] = [];
  let skipping = false;
  for (let idx = 0; idx < raw.length; idx++) {
    if (!keep[idx]) {
      skipping = true;
      continue;
    }
    if (skipping) {
      const next = raw[idx];
      lines.push({
        kind: "hunk",
        text: `@@ -${next.oldLine ?? "?"} +${next.newLine ?? "?"} @@`
      });
      skipping = false;
    }
    lines.push(raw[idx]);
  }

  return { lines, added, removed };
}

export class FileDiffPreviewModal extends Modal {
  private showFull = false;
  private expanded = false;

  constructor(
    app: App,
    private readonly filePath: string,
    private readonly oldContent: string | undefined,
    private readonly newContent: string | undefined,
    private readonly proposal?: { summary: string; decide: (accepted: boolean) => void }
  ) {
    super(app);
  }

  onOpen(): void {
    const { modalEl, contentEl } = this;
    modalEl.addClass("team-core-lc-preview-modal");
    this.renderModal(contentEl);
  }

  onClose(): void { this.proposal?.decide(false); }

  private renderModal(contentEl: HTMLElement): void {
    contentEl.empty();
    const diff = computeUnifiedDiff(this.oldContent ?? "", this.newContent ?? "");
    const hasDiff = diff.added > 0 || diff.removed > 0;

    const header = contentEl.createDiv("team-core-lc-preview-header");
    const titleGroup = header.createDiv("team-core-lc-diff-title-group");
    titleGroup.createEl("h3", { text: this.filePath.split("/").pop() ?? this.filePath });
    if (hasDiff) {
      const stats = titleGroup.createSpan("team-core-lc-diff-stats");
      if (diff.added > 0) stats.createSpan({ cls: "is-added", text: `+${diff.added}` });
      if (diff.removed > 0) stats.createSpan({ cls: "is-removed", text: `-${diff.removed}` });
    }

    const actions = header.createDiv("team-core-lc-preview-actions");
    if (this.newContent !== undefined && hasDiff) {
      const modeBtn = actions.createEl("button", { text: this.showFull ? "只看变更" : "查看全文" });
      modeBtn.addEventListener("click", () => {
        this.showFull = !this.showFull;
        this.renderModal(contentEl);
      });
    }

    const copyBtn = actions.createEl("button", { text: "复制路径" });
    copyBtn.addEventListener("click", () => {
      void navigator.clipboard.writeText(this.filePath).then(() => new Notice("已复制文件路径"));
    });

    const appWithExternal = this.app as unknown as { openWithDefaultApp?: (path: string) => void };
    if (typeof appWithExternal.openWithDefaultApp === "function" && this.newContent !== undefined) {
      const extBtn = actions.createEl("button", { text: "用系统程序打开" });
      extBtn.addEventListener("click", () => {
        appWithExternal.openWithDefaultApp?.(this.filePath);
      });
    }

    contentEl.createDiv({ cls: "team-core-lc-preview-path", text: this.filePath });
    const cap = this.expanded ? Infinity : 1200;
    if (this.proposal) {
      contentEl.createDiv({ text: this.proposal.summary || "AI 修改建议" });
      const buttons = contentEl.createDiv("team-core-lc-preview-actions");
      buttons.createEl("button", { text: "拒绝" }).onclick = () => this.close();
      const accept = buttons.createEl("button", { text: "接受", cls: "mod-cta" });
      const count = !this.showFull && hasDiff ? diff.lines.length : (this.newContent ?? "").split(/\r\n?|\n/).length;
      if (count > cap) {
        accept.disabled = true;
        buttons.createEl("button", { text: "显示全部" }).onclick = () => {
          this.expanded = true;
          this.renderModal(contentEl);
        };
      }
      accept.onclick = () => {
        this.proposal?.decide(true);
        this.close();
      };
    }
    const diffBox = contentEl.createDiv("team-core-lc-diff-box");

    if (!this.showFull && hasDiff) {
      for (const line of diff.lines.slice(0, cap)) {
        const row = diffBox.createDiv(`team-core-lc-diff-line is-${line.kind}`);
        if (line.kind === "hunk") {
          row.createSpan({ cls: "team-core-lc-diff-hunk", text: line.text });
          continue;
        }
        row.createSpan({ cls: "team-core-lc-diff-ln", text: line.oldLine ? String(line.oldLine) : "" });
        row.createSpan({ cls: "team-core-lc-diff-ln", text: line.newLine ? String(line.newLine) : "" });
        const sign = line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " ";
        row.createSpan({ cls: "team-core-lc-diff-sign", text: sign });
        row.createSpan({ cls: "team-core-lc-diff-text", text: line.text || " " });
      }
      if (diff.lines.length > cap) {
        diffBox.createDiv({ cls: "team-core-lc-diff-line is-hunk", text: `… 其余 ${diff.lines.length - cap} 行已省略` });
      }
    } else {
      const source = this.newContent ?? this.oldContent ?? "";
      const fullLines = source.replace(/\r\n?/g, "\n").split("\n");
      fullLines.slice(0, cap).forEach((text, i) => {
        const row = diffBox.createDiv("team-core-lc-diff-line is-context");
        row.createSpan({ cls: "team-core-lc-diff-ln", text: String(i + 1) });
        row.createSpan({ cls: "team-core-lc-diff-sign", text: " " });
        row.createSpan({ cls: "team-core-lc-diff-text", text: text || " " });
      });
      if (fullLines.length > cap) {
        diffBox.createDiv({ cls: "team-core-lc-diff-line is-hunk", text: `… 其余 ${fullLines.length - cap} 行已省略` });
      }
    }
  }
}

/** Clean, in-place local changes inspector styled after modern Git/Linear file lists. */
export class TeamCoreLocalChangesView extends ItemView {
  private pageSize = 25;
  private renderRevision = 0;
  private activeAreaId: "public" | "private" = "public";
  private activeCategory: CategoryFilter = "all";
  private page = 0;
  private hasLoadedOnce = false;
  private viewportEl: HTMLElement | null = null;
  private contentHostEl: HTMLElement | null = null;
  private refreshBtnEl: HTMLButtonElement | null = null;
  private refreshTimer?: number;
  private syncing = false;
  private unsubscribe?: () => void;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly getSnapshot: () => Promise<LocalChangeSnapshot>,
    private readonly discardChange: (item: LocalChangeItem) => Promise<"restored" | "removed">,
    private readonly readHeadText: (path: string) => Promise<string | undefined>,
    private readonly subscribe: (listener: (snapshot: SyncSnapshot) => void) => () => void
  ) {
    super(leaf);
  }

  getViewType(): string { return LOCAL_CHANGES_VIEW_TYPE; }
  getDisplayText(): string { return "本地修改"; }
  getIcon(): string { return "file-pen-line"; }

  async onOpen(): Promise<void> {
    this.ensureShell();
    const schedule = () => {
      window.clearTimeout(this.refreshTimer);
      if (!this.syncing) this.refreshTimer = window.setTimeout(() => void this.render(), 250);
    };
    const { vault } = this.app;
    const events = [vault.on("create", schedule), vault.on("modify", schedule), vault.on("delete", schedule), vault.on("rename", schedule)];
    const off = this.subscribe(snapshot => {
      this.syncing = snapshot.state === "syncing";
      schedule();
    });
    this.unsubscribe = () => {
      off();
      for (const event of events) vault.offref(event);
      window.clearTimeout(this.refreshTimer);
    };
    if (!this.syncing) await this.render();
  }

  onClose(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.renderRevision++;
    return Promise.resolve();
  }

  private ensureShell(): void {
    if (this.contentHostEl && this.viewportEl) return;
    const viewport = this.containerEl.children[1] as HTMLElement;
    viewport.empty();
    viewport.addClass("team-core-history-view");
    const container = viewport.createDiv("team-core-lc-shell");
    const header = container.createDiv("team-core-lc-header");
    const title = header.createDiv("team-core-lc-title-wrap");
    title.createEl("h2", { text: "本地修改" });
    title.createSpan({ text: "尚未同步的本地文件变更" });

    const refresh = header.createEl("button", {
      cls: "clickable-icon team-core-lc-refresh",
      attr: { "aria-label": "刷新本地修改" }
    });
    setIcon(refresh, "refresh-cw");
    setTooltip(refresh, "刷新本地修改");
    refresh.addEventListener("click", () => void this.render());

    this.viewportEl = viewport;
    this.refreshBtnEl = refresh;
    this.contentHostEl = container.createDiv("team-core-lc-content");
  }

  async render(): Promise<void> {
    window.clearTimeout(this.refreshTimer);
    this.ensureShell();
    const viewport = this.viewportEl;
    const content = this.contentHostEl;
    if (!viewport || !content) return;
    const renderRevision = ++this.renderRevision;

    if (this.refreshBtnEl) {
      this.refreshBtnEl.disabled = true;
      this.refreshBtnEl.addClass("is-loading");
    }
    if (!this.hasLoadedOnce) {
      content.empty();
      content.createDiv({ text: "正在读取本地修改…", cls: "team-core-lc-empty" });
    }

    const prevScrollTop = viewport.scrollTop;
    try {
      const snapshot = await this.getSnapshot();
      if (this.renderRevision !== renderRevision) return;
      this.hasLoadedOnce = true;
      content.empty();
      this.renderSnapshot(content, snapshot);
      viewport.scrollTop = prevScrollTop;
    } catch (error) {
      if (this.renderRevision !== renderRevision) return;
      content.empty();
      content.createDiv({
        text: `无法读取本地修改：${error instanceof Error ? error.message : String(error)}`,
        cls: "team-core-lc-error"
      });
    } finally {
      if (this.renderRevision === renderRevision && this.refreshBtnEl) {
        this.refreshBtnEl.disabled = false;
        this.refreshBtnEl.removeClass("is-loading");
      }
    }
  }

  private renderSnapshot(container: HTMLElement, snapshot: LocalChangeSnapshot): void {
    const areas = [
      { id: "public" as const, label: "公共修改", items: snapshot.publicChanges },
      { id: "private" as const, label: "私人修改", items: snapshot.privateChanges }
    ];
    let activeArea = areas.find((a) => a.id === this.activeAreaId) ?? areas[0];

    const bar = container.createDiv("team-core-lc-bar");
    const segmented = bar.createDiv("team-core-lc-segmented");
    const filtersEl = bar.createDiv("team-core-lc-filters");
    const listHost = container.createDiv("team-core-lc-list-host");

    const areaButtons = new Map<string, HTMLButtonElement>();
    const renderBody = (): void => {
      for (const [id, btn] of areaButtons) {
        btn.classList.toggle("is-active", id === activeArea.id);
      }
      filtersEl.empty();
      listHost.empty();

      if (activeArea.id === "private" && !snapshot.privateSyncEnabled) {
        listHost.createDiv({
          text: `未启用私人笔记多端同步，“${PRIVATE_FOLDER}/” 仅保存在本机。`,
          cls: "team-core-lc-empty"
        });
        return;
      }

      const items = activeArea.items;
      const categories: Array<{ id: CategoryFilter; label: string; count: number }> = [
        { id: "all", label: "全部", count: items.length },
        { id: "documents", label: "文档", count: items.filter((i) => i.category === "documents").length },
        { id: "attachments", label: "附件", count: items.filter((i) => i.category === "attachments").length },
        { id: "settings", label: "设置", count: items.filter((i) => i.category === "settings").length },
        { id: "other", label: "其他", count: items.filter((i) => i.category === "other").length }
      ];

      if (this.activeCategory !== "all" && !categories.find((c) => c.id === this.activeCategory && c.count > 0)) {
        this.activeCategory = "all";
      }

      for (const cat of categories) {
        if (cat.id !== "all" && cat.count === 0) continue;
        const chip = filtersEl.createEl("button", {
          cls: `team-core-lc-filter${this.activeCategory === cat.id ? " is-active" : ""}`
        });
        chip.type = "button";
        chip.createSpan({ text: cat.label });
        chip.createSpan({ text: String(cat.count), cls: "team-core-lc-chip-count" });
        chip.addEventListener("click", () => {
          this.activeCategory = cat.id;
          this.page = 0;
          renderBody();
        });
      }

      const filtered = this.activeCategory === "all"
        ? items
        : items.filter((i) => i.category === this.activeCategory);

      if (!filtered.length) {
        const empty = listHost.createDiv("team-core-lc-empty");
        const okIcon = empty.createSpan("team-core-lc-empty-icon");
        setIcon(okIcon, "check-circle-2");
        empty.createSpan({ text: `${activeArea.label}已全部同步，当前没有待提交变更` });
        return;
      }

      const pageCount = Math.max(1, Math.ceil(filtered.length / this.pageSize));
      this.page = Math.min(this.page, pageCount - 1);
      const visible = filtered.slice(this.page * this.pageSize, (this.page + 1) * this.pageSize);

      const card = listHost.createDiv("team-core-lc-card");
      for (const item of visible) {
        this.renderRow(card, item);
      }

      if (pageCount > 1) {
        const pager = listHost.createDiv("team-core-lc-pager");
        const prev = pager.createEl("button", { text: "上一页" });
        prev.disabled = this.page === 0;
        prev.addEventListener("click", () => { this.page -= 1; renderBody(); });
        pager.createSpan({ text: `${this.page + 1} / ${pageCount}（共 ${filtered.length} 项）` });
        const next = pager.createEl("button", { text: "下一页" });
        next.disabled = this.page >= pageCount - 1;
        next.addEventListener("click", () => { this.page += 1; renderBody(); });
      }
    };

    for (const area of areas) {
      const btn = segmented.createEl("button", { cls: "team-core-lc-seg-btn" });
      btn.type = "button";
      btn.createSpan({ text: area.label });
      btn.createSpan({ text: String(area.items.length), cls: "team-core-lc-seg-count" });
      btn.addEventListener("click", () => {
        activeArea = area;
        this.activeAreaId = area.id;
        this.activeCategory = "all";
        this.page = 0;
        renderBody();
      });
      areaButtons.set(area.id, btn);
    }

    renderBody();
  }

  private renderRow(parent: HTMLElement, item: LocalChangeItem): void {
    const row = parent.createDiv("team-core-lc-row");

    const badge = row.createSpan({
      cls: `team-core-lc-badge is-${item.status}`,
      text: this.statusShortCode(item.status)
    });
    setTooltip(badge, this.statusLabel(item.status));

    const main = row.createDiv("team-core-lc-row-main");
    const label = this.itemLabel(item);
    const openable = item.status !== "deleted";
    if (openable) {
      const link = main.createEl("a", { text: label, cls: "team-core-lc-name is-link", href: "#" });
      link.addEventListener("click", (event) => {
        event.preventDefault();
        void this.openItem(item.path);
      });
    } else {
      main.createSpan({ text: label, cls: "team-core-lc-name is-deleted" });
    }

    const location = this.locationLabel(item.path);
    if (location) {
      main.createSpan({ text: location, cls: "team-core-lc-path" });
    }

    const rowActions = row.createDiv("team-core-lc-row-actions");
    if (this.isTextLikePath(item.path)) {
      const diffBtn = rowActions.createEl("button", { cls: "team-core-lc-diff-btn", text: "对比" });
      diffBtn.type = "button";
      setTooltip(diffBtn, "查看变更 Diff");
      diffBtn.addEventListener("click", () => void this.openDiffPreview(item.path));
    }

    if (item.area === "public" && item.category === "attachments") return;
    const undo = rowActions.createEl("button", {
      cls: "team-core-lc-undo",
      text: "撤销"
    });
    undo.type = "button";
    setTooltip(undo, `撤销对 ${item.path} 的本地修改`);
    undo.addEventListener("click", () => void this.confirmAndDiscard(item, undo));
  }

  private async confirmAndDiscard(item: LocalChangeItem, button: HTMLButtonElement): Promise<void> {
    const title = item.status === "added" ? "删除本地新增文件？" : "撤销该文件的本地修改？";
    const message = item.status === "added"
      ? `将从本地删除“${item.path}”，此操作无法撤销。`
      : item.status === "deleted"
        ? `将恢复已删除的文件“${item.path}”。`
        : `将放弃“${item.path}”尚未同步的本地修改，并恢复到上次同步时的版本。`;
    const confirmed = await requestConfirmation(this.app, {
      title,
      message,
      confirmText: item.status === "added" ? "删除" : "撤销修改",
      destructive: item.status !== "deleted"
    });
    if (!confirmed) return;
    button.disabled = true;
    try {
      const action = await this.discardChange(item);
      new Notice(action === "removed" ? `已移除本地新增：${item.path}` : `已恢复文件：${item.path}`);
      await this.render();
    } catch (error) {
      button.disabled = false;
      new Notice(`撤销失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private itemLabel(item: LocalChangeItem): string {
    const filename = item.path.split("/").pop() ?? item.path;
    return item.category === "documents" ? filename.replace(/\.md$/i, "") : filename;
  }

  private statusShortCode(status: LocalChangeItem["status"]): string {
    if (status === "added") return "A";
    if (status === "deleted") return "D";
    return "M";
  }

  private statusLabel(status: LocalChangeItem["status"]): string {
    if (status === "added") return "新增";
    if (status === "deleted") return "删除";
    if (status === "pending") return "待同步";
    return "修改";
  }

  private locationLabel(path: string): string {
    const parts = path.split("/");
    return parts.length > 1 ? parts.slice(0, -1).join("/") : "";
  }

  private isTextLikePath(path: string): boolean {
    return /\.(json|md|txt|js|mjs|cjs|ts|css|yml|yaml|xml|html|sh|gitignore)$/i.test(path)
      || path.endsWith(".gitignore");
  }

  private async openDiffPreview(path: string): Promise<void> {
    try {
      const existsLocally = await this.app.vault.adapter.exists(path);
      const [oldText, newText] = await Promise.all([
        this.readHeadText(path),
        existsLocally ? this.app.vault.adapter.read(path) : Promise.resolve(undefined)
      ]);
      if (oldText === undefined && newText === undefined) {
        new Notice(`文件不存在：${path}`);
        return;
      }
      new FileDiffPreviewModal(this.app, path, oldText, newText).open();
    } catch (error) {
      new Notice(`读取变更对比失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async openItem(path: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile) {
      await this.app.workspace.getLeaf(true).openFile(file);
      return;
    }
    if (this.isTextLikePath(path)) {
      await this.openDiffPreview(path);
      return;
    }
    try {
      if (!(await this.app.vault.adapter.exists(path))) {
        new Notice(`文件不存在：${path}`);
        return;
      }
      const appWithExternal = this.app as unknown as { openWithDefaultApp?: (target: string) => void };
      if (typeof appWithExternal.openWithDefaultApp === "function") {
        appWithExternal.openWithDefaultApp(path);
      } else {
        new Notice(`暂不支持在当前设备直接打开：${path}`);
      }
    } catch (error) {
      new Notice(`打开文件失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
