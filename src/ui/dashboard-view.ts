import { ItemView, Modal, Notice, TFile, WorkspaceLeaf, debounce, setIcon, setTooltip, type App } from "obsidian";
import { readManifest } from "../manifest";
import { GitRepository, weeklyArticles } from "../git";
import type { CommitSummary, ReferenceInfo, TeamCoreSettings } from "../types";
import { buildReferenceAudit, createVaultAdapter, listAssets } from "../vault";
import { requestConfirmation } from "../confirm";
import { createEmptyFileAuthorRegistry, isAuthorableFilePath, listAuthorableMarkdownFiles, matchesAuthorFilter, type FileAuthorRegistry, type FileAuthorService } from "../file-authors";
import { AuthorDisplayService } from "../author-display";
import { COMMIT_HISTORY_VIEW_TYPE, consoleLogger, DASHBOARD_VIEW_TYPE } from "./shared";

export { DASHBOARD_VIEW_TYPE };

export class TeamCoreDashboardView extends ItemView {
  private renderRevision = 0;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly getSettings: () => TeamCoreSettings,
    private readonly getAuthorService: () => FileAuthorService,
    private readonly getAuthorDisplay: () => AuthorDisplayService,
    /** Called after this view writes a managed file outside Vault events. */
    private readonly onManagedManifestChanged?: () => void
  ) {
    super(leaf);
  }

  getViewType(): string { return DASHBOARD_VIEW_TYPE; }
  getDisplayText(): string { return "团队看板"; }
  getIcon(): string { return "layout-dashboard"; }

  private refreshWeekly?: () => void;

  async onOpen(): Promise<void> {
    const refresh = debounce(() => this.refreshWeekly?.(), 500, true);
    this.register(() => refresh.cancel());
    const changed = (file: { path: string }) => { if (isAuthorableFilePath(file.path)) refresh(); };
    this.registerEvent(this.app.vault.on("create", changed));
    this.registerEvent(this.app.vault.on("modify", changed));
    this.registerEvent(this.app.vault.on("delete", changed));
    this.registerEvent(this.app.vault.on("rename", (file, old) => {
      if (isAuthorableFilePath(old) || isAuthorableFilePath(file.path)) refresh();
    }));
    await this.render();
  }

  async render(): Promise<void> {
    const renderRevision = ++this.renderRevision;
    this.refreshWeekly = undefined;
    const viewport = this.containerEl.children[1] as HTMLElement;
    viewport.empty();
    viewport.addClass("team-core-history-view");
    const container = viewport.createDiv("team-core-history-content");
    container.createEl("h2", { text: "团队看板" });
    const toolbar = container.createDiv("team-core-toolbar");
    const historyButton = toolbar.createEl("button", { text: "提交历史" });
    historyButton.addEventListener("click", () => void this.openCommitHistory());
    const auditButton = toolbar.createEl("button", { text: "附件审计" });
    auditButton.addEventListener("click", () => void this.renderAudit(container));
    const settings = this.getSettings();
    if (!settings.gitUrl) {
      container.createEl("p", { text: "请先在插件设置中导入团队配置，或手动填写 Git 远端 URL 和公共附件存储（S3 或 WebDAV）。" });
    }
    const repo = new GitRepository(createVaultAdapter(this.app.vault.adapter), settings, consoleLogger(), this.app.vault.configDir);
    const authorService = this.getAuthorService();
    let authorRegistry = createEmptyFileAuthorRegistry();
    try {
      authorRegistry = await authorService.getRegistry(undefined, true);
    } catch (error) {
      container.createEl("p", { text: `无法读取文档作者：${error instanceof Error ? error.message : String(error)}`, cls: "team-core-history-error" });
    }
    const markdownFiles = listAuthorableMarkdownFiles(this.app.vault);
    const localAssets = await listAssets(this.app.vault);
    if (renderRevision !== this.renderRevision) return;
    const summary = container.createDiv("team-core-summary-grid");
    const summaryValues: HTMLElement[] = [];
    for (const [label, value] of [["本地文章", String(markdownFiles.length)], ["本地附件", String(localAssets.length)], ["近一周", "…"], ["近一月", "…"], ["近一年", "…"]]) {
      const card = summary.createDiv("team-core-stat");
      const valueElement = card.createEl("strong", { text: value });
      if (value === "…") summaryValues.push(valueElement);
      card.createSpan({ text: label });
    }
    const weekStart = Date.now() - 7 * 86_400_000;
    const activity = repo.dashboardActivity(Date.now() - 372 * 86_400_000, weekStart);
    void this.renderContributionWall(container, activity, renderRevision, summaryValues);
    this.renderAuthorAssignments(container, authorRegistry, authorService);
    const authorSection = container.createDiv("team-core-section");
    authorSection.createEl("h3", { text: "文档作者分布" });
    void this.renderDocumentAuthorChart(authorSection, authorService, markdownFiles, renderRevision);
    const weekly = container.createDiv("team-core-section team-core-weekly-updates");
    weekly.setText("正在加载本周更新…");
    let request = 0;
    const refresh = async () => {
      const id = ++request;
      const current = () => id === request && renderRevision === this.renderRevision;
      try {
        const { initialized, latest } = await activity;
        if (!current()) return;
        const files = listAuthorableMarkdownFiles(this.app.vault);
        const local = initialized ? await repo.localArticleChanges(files.map(file => file.path)) : new Set<string>();
        if (current()) this.renderWeeklyUpdates(weekly, weeklyArticles(files, Date.now() - 7 * 86_400_000, initialized ? latest : undefined, local));
      } catch (error) {
        if (current()) weekly.setText(`本周更新加载失败：${error instanceof Error ? error.message : String(error)}`);
      }
    };
    this.refreshWeekly = () => void refresh();
    this.refreshWeekly();
  }

  private async openCommitHistory(): Promise<void> {
    const leaf = this.app.workspace.getLeaf(true);
    await leaf.setViewState({ type: COMMIT_HISTORY_VIEW_TYPE, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }

  private renderWeeklyUpdates(section: HTMLElement, updated: ReturnType<typeof weeklyArticles<TFile>>): void {
    section.empty();
    const header = section.createDiv("team-core-history-list-header");
    header.createEl("h3", { text: "本周最新更新" });
    const headerActions = header.createDiv("team-core-weekly-header-actions");
    const refresh = headerActions.createEl("button", { cls: "team-core-weekly-refresh", attr: { "aria-label": "刷新本周更新", title: "刷新本周更新" } });
    setIcon(refresh, "refresh-cw");
    refresh.addEventListener("click", () => void this.render());
    headerActions.createSpan({ text: updated.length ? `${updated.length} 篇` : "本周暂无更新", cls: "team-core-weekly-count" });
    if (!updated.length) { section.createEl("p", { text: "本周还没有公共笔记更新。", cls: "team-core-history-empty" }); return; }
    const pageSize = 10;
    let page = 0;
    const viewport = section.closest(".team-core-history-view");
    const renderPage = (): void => {
      const scrollTop = viewport?.scrollTop ?? 0;
      const pageCount = Math.ceil(updated.length / pageSize);
      const pageItems = updated.slice(page * pageSize, (page + 1) * pageSize);
      section.querySelectorAll(".team-core-weekly-table-wrap, .team-core-pagination").forEach((element) => element.remove());
      const wrapper = section.createDiv("team-core-weekly-table-wrap");
      const table = wrapper.createEl("table", { cls: "team-core-weekly-table" });
      const head = table.createEl("thead").createEl("tr");
      for (const label of ["文章", "目录", "最近更新"]) head.createEl("th", { text: label });
      const body = table.createEl("tbody");
      for (const { file: update, time, pending } of pageItems) {
        const row = body.createEl("tr", { attr: { title: update.path, tabindex: "0" } });
        row.addEventListener("click", () => void this.app.workspace.openLinkText(update.path, "", true));
        row.addEventListener("keydown", (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            void this.app.workspace.openLinkText(update.path, "", true);
          }
        });
        const title = row.createEl("td", { cls: "team-core-weekly-title" });
        title.createSpan({ text: update.basename });
        if (update.basename.includes("置顶-")) title.createSpan({ text: "置顶", cls: "team-core-weekly-pinned" });
        row.createEl("td", { text: update.parent?.path || "根目录", cls: "team-core-weekly-path" });
        row.createEl("td", { text: time === undefined ? "—" : `${pending ? "未提交 · " : ""}${new Date(time).toLocaleString()}`, cls: "team-core-weekly-date" });
      }
      if (pageCount <= 1) return;
      const pagination = section.createDiv("team-core-pagination");
      const firstButton = pagination.createEl("button", { attr: { "aria-label": "跳转到首页", title: "跳转到首页" } });
      setIcon(firstButton, "chevrons-left");
      firstButton.disabled = page === 0;
      firstButton.addEventListener("click", () => { page = 0; renderPage(); });
      const previousButton = pagination.createEl("button", { attr: { "aria-label": "上一页", title: "上一页" } });
      setIcon(previousButton, "chevron-left");
      previousButton.disabled = page === 0;
      previousButton.addEventListener("click", () => { page -= 1; renderPage(); });
      pagination.createSpan({ text: `${page + 1} / ${pageCount}`, cls: "team-core-pagination-label" });
      const nextButton = pagination.createEl("button", { attr: { "aria-label": "下一页", title: "下一页" } });
      setIcon(nextButton, "chevron-right");
      nextButton.disabled = page >= pageCount - 1;
      nextButton.addEventListener("click", () => { page += 1; renderPage(); });
      if (viewport) window.requestAnimationFrame(() => { viewport.scrollTop = scrollTop; });
    };
    renderPage();
  }

  private renderAuthorAssignments(container: HTMLElement, registry: FileAuthorRegistry, authorService: FileAuthorService): void {
    const section = container.createDiv("team-core-author-assignments");
    const text = section.createDiv("team-core-author-assignments-text");
    text.createEl("h3", { text: "文档作者" });
    const count = Object.keys(registry.files).length;
    text.createSpan({ text: `已有 ${count} 篇笔记设置了 authors 属性。未设置时按提交历史显示作者。` });
    const button = section.createEl("button");
    setIcon(button, "users");
    button.appendText("管理文件作者");
    button.addEventListener("click", () => new FileAuthorManagerModal(this.app, authorService, () => void this.render()).open());
  }

  private async renderDocumentAuthorChart(
    container: HTMLElement,
    authorService: FileAuthorService,
    files: readonly TFile[],
    renderRevision: number
  ): Promise<void> {
    const chart = container.createDiv("team-core-author-chart");
    const loading = chart.createEl("p", {
      text: files.length ? `正在统计文档作者 0/${files.length}` : "正在统计文档作者",
      cls: "team-core-history-loading"
    });
    try {
      const authors = await authorService.getDocumentAuthorCounts(files.map((file) => file.path), ({ current, total, path }) => {
        if (this.renderRevision === renderRevision && (current === total || current % 10 === 0)) {
          loading.setText(path === "Git 历史" ? `正在扫描 Git 历史 ${current}/${total}` : `正在统计文档作者 ${current}/${total}`);
        }
      });
      if (this.renderRevision !== renderRevision) return;
      chart.empty();
      const sortedAuthors = [...authors.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
      if (!sortedAuthors.length) {
        chart.createEl("p", { text: "暂无文档作者记录", cls: "team-core-history-empty" });
        return;
      }
      const maxDocuments = sortedAuthors[0]?.[1] ?? 0;
      for (const [author, count] of sortedAuthors) {
        const row = chart.createDiv("team-core-author-row");
        row.createSpan({ text: author, cls: "team-core-author-name" });
        const track = row.createDiv("team-core-author-track");
        const bar = track.createDiv("team-core-author-bar");
        bar.style.width = `${maxDocuments > 0 ? Math.max(3, count / maxDocuments * 100) : 0}%`;
        row.createSpan({ text: `${count} 篇`, cls: "team-core-author-count" });
        row.setAttr("aria-label", `${author}：${count} 篇文档`);
      }
    } catch (error) {
      if (this.renderRevision !== renderRevision) return;
      chart.empty();
      chart.createEl("p", { text: `作者统计失败：${error instanceof Error ? error.message : String(error)}`, cls: "team-core-history-error" });
    }
  }

  private async renderContributionWall(container: HTMLElement, activity: ReturnType<GitRepository["dashboardActivity"]>, renderRevision: number, summaryValues: readonly HTMLElement[]): Promise<void> {
    const weeks = 53;
    const end = new Date();
    const endKey = Date.UTC(end.getFullYear(), end.getMonth(), end.getDate());
    // Anchor the grid to the current week's Sunday. The previous calculation
    // started 370 days back, which left the final two days outside 53 columns.
    const currentWeekStart = new Date(end);
    currentWeekStart.setHours(0, 0, 0, 0);
    currentWeekStart.setDate(currentWeekStart.getDate() - currentWeekStart.getDay());
    const start = new Date(currentWeekStart);
    start.setDate(start.getDate() - (weeks - 1) * 7);
    const startKey = Date.UTC(start.getFullYear(), start.getMonth(), start.getDate());
    const wall = container.createDiv("team-core-contribution-wall");
    wall.createEl("p", { text: "正在加载近一年提交活动…", cls: "team-core-history-loading" });
    let commits: CommitSummary[];
    try {
      commits = (await activity).commits;
    } catch (error) {
      if (this.renderRevision !== renderRevision) return;
      wall.empty();
      const fallback = wall.createDiv("team-core-history-error");
      fallback.setText(`提交活动统计失败：${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (this.renderRevision !== renderRevision) return;
    const now = Date.now();
    const values = [
      commits.filter((commit) => now - commit.timestamp <= 7 * 86_400_000).length,
      commits.filter((commit) => now - commit.timestamp <= 30 * 86_400_000).length,
      commits.filter((commit) => now - commit.timestamp <= 365 * 86_400_000).length
    ];
    for (const [index, value] of values.entries()) summaryValues[index]?.setText(String(value));
    const counts = new Map<number, number>();
    for (const commit of commits) {
      const date = new Date(commit.timestamp);
      const key = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
      if (key < startKey || key > endKey) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const peak = Math.max(0, ...counts.values());
    wall.empty();
    const wallHeader = wall.createDiv("team-core-contribution-header");
    const title = wallHeader.createDiv("team-core-contribution-title");
    title.createEl("h3", { text: "提交活动" });
    title.createSpan({ text: `${[...counts.values()].reduce((sum, value) => sum + value, 0)} 次提交 · 近一年`, cls: "team-core-contribution-total" });
    const legend = wallHeader.createDiv("team-core-contribution-legend");
    legend.createSpan({ text: "少" });
    for (let level = 0; level <= 4; level++) legend.createSpan(`team-core-contribution-cell is-level-${level}`);
    legend.createSpan({ text: "多" });

    const scroller = wall.createDiv("team-core-contribution-scroller");
    const monthLabels = scroller.createDiv("team-core-contribution-months");
    let previousMonth = -1;
    for (let week = 0; week < weeks; week++) {
      const date = new Date(start);
      date.setDate(start.getDate() + week * 7);
      if (date.getMonth() === previousMonth) continue;
      previousMonth = date.getMonth();
      // A short partial month at the left edge would overlap the next label.
      if (week === 0 && date.getDate() > 14) continue;
      const label = monthLabels.createSpan({ text: `${date.getMonth() + 1}月` });
      label.style.gridColumn = String(week + 1);
    }
    const grid = scroller.createDiv("team-core-contribution-grid");
    for (let week = 0; week < weeks; week++) {
      for (let day = 0; day < 7; day++) {
        const date = new Date(start);
        date.setDate(start.getDate() + week * 7 + day);
        const key = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
        const count = counts.get(key) ?? 0;
        const level = count === 0 || peak === 0 ? 0 : Math.min(4, Math.ceil((count / peak) * 4));
        const cell = grid.createSpan(`team-core-contribution-cell is-level-${level}`);
        const description = `${date.getMonth() + 1}月${date.getDate()}日有${count}个提交`;
        cell.setAttr("aria-label", description);
        setTooltip(cell, description, { placement: "top" });
      }
    }
  }

  private async renderAudit(container: HTMLElement): Promise<void> {
    container.empty();
    const header = container.createDiv("team-core-audit-header");
    const heading = header.createDiv("team-core-audit-heading");
    heading.createEl("h2", { text: "附件审计" });
    heading.createSpan({ text: "检查公共附件是否仍被笔记引用" });
    const actions = header.createDiv("team-core-audit-actions");
    const back = actions.createEl("button", { text: "返回历史" });
    back.addEventListener("click", () => void this.render());
    const audit = await buildReferenceAudit(this.app.vault);
    const orphan = audit.filter((item) => item.orphan);
    if (orphan.length) {
      const clean = actions.createEl("button", { text: `清理 ${orphan.length} 个孤立附件`, cls: "team-core-audit-clean team-core-destructive-button" });
      setIcon(clean, "trash-2");
      clean.addEventListener("click", () => void this.cleanupOrphans(orphan));
    }
    const summary = container.createDiv("team-core-audit-summary");
    const total = summary.createDiv("team-core-audit-metric");
    total.createEl("strong", { text: String(audit.length) });
    total.createSpan({ text: "附件总数" });
    const orphanMetric = summary.createDiv(`team-core-audit-metric${orphan.length ? " is-warning" : ""}`);
    orphanMetric.createEl("strong", { text: String(orphan.length) });
    orphanMetric.createSpan({ text: "孤立附件" });
    summary.createSpan({ text: orphan.length ? "孤立附件已置顶，可确认后清理。" : "所有附件都至少被一篇笔记引用。", cls: "team-core-audit-summary-note" });

    const wrapper = container.createDiv("team-core-audit-table-wrap");
    const table = wrapper.createEl("table", { cls: "team-core-audit-table" });
    const tableHead = table.createEl("thead").createEl("tr");
    for (const label of ["状态", "引用笔记", "引用", "对象标识"]) tableHead.createEl("th", { text: label });
    const body = table.createEl("tbody");
    const ordered = [...audit].sort((left, right) => Number(right.orphan) - Number(left.orphan) || right.count - left.count || left.path.localeCompare(right.path));
    for (const item of ordered) {
      const row = body.createEl("tr");
      const status = row.createEl("td", { cls: "team-core-audit-status-cell" });
      status.createSpan({ text: item.orphan ? "孤立" : "已引用", cls: `team-core-audit-status${item.orphan ? " is-orphan" : ""}` });

      const references = row.createEl("td", { cls: "team-core-audit-references" });
      if (!item.references.length) {
        references.createSpan({ text: "未被笔记引用", cls: "team-core-audit-no-reference" });
      } else {
        for (const path of item.references.slice(0, 2)) {
          const note = references.createEl("button", { cls: "team-core-audit-note", attr: { title: path } });
          const slash = path.lastIndexOf("/");
          note.createSpan({ text: slash >= 0 ? path.slice(slash + 1) : path, cls: "team-core-audit-note-name" });
          if (slash >= 0) note.createSpan({ text: path.slice(0, slash), cls: "team-core-audit-note-folder" });
          note.addEventListener("click", () => void this.app.workspace.openLinkText(path, "", true));
        }
        if (item.references.length > 2) references.createSpan({ text: `另 ${item.references.length - 2} 篇`, cls: "team-core-audit-more-references" });
      }

      const count = row.createEl("td", { cls: "team-core-audit-count-cell" });
      count.createSpan({ text: String(item.count), cls: "team-core-audit-count" });

      const assetCell = row.createEl("td", { cls: "team-core-audit-asset-cell" });
      const asset = assetCell.createDiv("team-core-audit-asset");
      const filename = item.path.split("/").pop() ?? item.path;
      const extension = filename.includes(".") ? filename.slice(filename.lastIndexOf(".") + 1).toUpperCase() : "文件";
      const hash = filename.replace(/^tc-sha256-/, "").replace(/\.[^.]+$/, "");
      const compactHash = hash.length > 14 ? `${hash.slice(0, 7)}…${hash.slice(-5)}` : hash;
      const type = asset.createDiv("team-core-audit-asset-type");
      const icon = type.createSpan("team-core-audit-asset-icon");
      setIcon(icon, extension === "PDF" ? "file-text" : ["PNG", "JPG", "JPEG", "GIF", "WEBP", "SVG", "AVIF"].includes(extension) ? "image" : "paperclip");
      type.createSpan({ text: extension });
      asset.createSpan({ text: compactHash, cls: "team-core-audit-asset-hash", attr: { title: item.path } });
      const copy = asset.createEl("button", { cls: "team-core-audit-copy", attr: { "aria-label": "复制完整附件路径", title: "复制完整附件路径" } });
      setIcon(copy, "copy");
      copy.addEventListener("click", () => void navigator.clipboard.writeText(item.path).then(() => new Notice("附件路径已复制")));
    }
  }

  private async cleanupOrphans(orphan: ReferenceInfo[]): Promise<void> {
    if (!await requestConfirmation(this.app, {
      title: "清理孤立附件",
      message: `确定将 ${orphan.length} 个本地孤立附件移入 Obsidian 回收站吗？它们的 S3 对象不会删除。`,
      confirmText: "移入回收站",
      destructive: true
    })) return;
    const removed: ReferenceInfo[] = [];
    for (const item of orphan) {
      const file = this.app.vault.getAbstractFileByPath(item.path);
      if (!(file instanceof TFile)) continue;
      await this.app.fileManager.trashFile(file);
      removed.push(item);
    }
    if (!removed.length) {
      new Notice("没有可清理的孤立附件，审计结果将刷新");
      await this.render();
      return;
    }
    const manifest = await readManifest(createVaultAdapter(this.app.vault.adapter));
    for (const item of removed) delete manifest.files[item.path];
    const adapter = createVaultAdapter(this.app.vault.adapter);
    const { writeManifest } = await import("../manifest");
    await writeManifest(adapter, manifest);
    // This adapter write is intentionally followed by an explicit signal:
    // direct adapter writes are not guaranteed to emit an Obsidian Vault event.
    this.onManagedManifestChanged?.();
    new Notice(`已将 ${removed.length} 个孤立附件移入回收站；S3 对象保留`);
    await this.render();
  }
}

class FileAuthorManagerModal extends Modal {
  private readonly selected = new Set<string>();
  private registry = createEmptyFileAuthorRegistry();
  private files: TFile[] = [];
  private query = "";

  constructor(app: App, private readonly authorService: FileAuthorService, private readonly onChanged?: () => void) {
    super(app);
  }

  async onOpen(): Promise<void> {
    this.modalEl.addClass("team-core-file-authors-modal");
    this.setTitle("管理文件作者");
    this.files = listAuthorableMarkdownFiles(this.app.vault);
    try {
      this.registry = await this.authorService.getRegistry(undefined, true);
      this.renderContent();
    } catch (error) {
      this.contentEl.empty();
      this.contentEl.createEl("p", { text: `无法读取文档作者：${error instanceof Error ? error.message : String(error)}`, cls: "team-core-history-error" });
    }
  }

  private renderContent(): void {
    const container = this.contentEl;
    container.empty();
    container.createEl("p", { text: "设置作者会替换所选笔记的 authors 属性。清除后，笔记将按提交历史显示作者。", cls: "team-core-file-authors-intro" });
    const filter = container.createEl("label");
    const onlyUnset = filter.createEl("input", { type: "checkbox" });
    filter.appendText("仅看未设置作者");
    const controls = container.createDiv("team-core-file-authors-controls");
    const search = controls.createEl("input", { type: "search", placeholder: "搜索文件路径" });
    search.value = this.query;
    const selectVisible = controls.createEl("button", { text: "全选结果" });
    const clearSelection = controls.createEl("button", { text: "取消选择" });
    const selectedStatus = container.createDiv("team-core-file-authors-selected");
    const list = container.createDiv("team-core-file-authors-list");

    const visibleFiles = (): TFile[] => {
      return this.files.filter(file => matchesAuthorFilter(file.path, this.registry, this.query, onlyUnset.checked));
    };
    const renderList = (): void => {
      selectedStatus.setText(`已选择 ${this.selected.size} 个文件`);
      list.empty();
      const visible = visibleFiles();
      if (!visible.length) {
        list.createEl("p", { text: "没有匹配的文件", cls: "team-core-history-empty" });
        return;
      }
      for (const file of visible) {
        const label = list.createEl("label", { cls: "team-core-file-author-item" });
        const checkbox = label.createEl("input", { type: "checkbox" });
        checkbox.checked = this.selected.has(file.path);
        const detail = label.createDiv("team-core-file-author-detail");
        detail.createSpan({ text: file.path, cls: "team-core-file-author-path" });
        const assigned = this.registry.files[file.path];
        detail.createSpan({ text: assigned ? this.authorService.displayAuthors(assigned).join(", ") : "未设置 · 按提交历史显示", cls: assigned ? "team-core-file-author-assigned" : "team-core-file-author-fallback" });
        checkbox.addEventListener("change", () => {
          if (checkbox.checked) this.selected.add(file.path);
          else this.selected.delete(file.path);
          selectedStatus.setText(`已选择 ${this.selected.size} 个文件`);
        });
      }
    };
    search.addEventListener("input", () => { this.query = search.value; renderList(); });
    onlyUnset.addEventListener("change", () => { this.selected.clear(); renderList(); });
    selectVisible.addEventListener("click", () => { for (const file of visibleFiles()) this.selected.add(file.path); renderList(); });
    clearSelection.addEventListener("click", () => { this.selected.clear(); renderList(); });
    renderList();

    const editor = container.createDiv("team-core-file-authors-editor");
    const authorInput = editor.createEl("input", { type: "text", placeholder: "作者姓名，多个作者使用逗号分隔" });
    const actions = editor.createDiv("team-core-file-authors-actions");
    const clearButton = actions.createEl("button", { text: "清除作者" });
    const saveButton = actions.createEl("button", { text: "设置作者", cls: "mod-cta" });
    const save = async (clear: boolean): Promise<void> => {
      const paths = [...this.selected];
      if (!paths.length) {
        new Notice("请至少选择一个文件");
        return;
      }
      const authors = authorInput.value.split(/[,，\n]+/).map((author) => author.trim()).filter(Boolean);
      if (!clear && !authors.length) {
        new Notice("请输入至少一个作者姓名");
        return;
      }
      saveButton.disabled = true;
      clearButton.disabled = true;
      try {
        if (clear) await this.authorService.clearAuthors(paths);
        else await this.authorService.setAuthors(paths, authors);
        this.registry = await this.authorService.getRegistry(undefined, true);
        if (onlyUnset.checked) this.selected.clear();
        this.onChanged?.();
        new Notice(clear ? `已清除 ${paths.length} 篇笔记的作者属性` : `已设置 ${paths.length} 篇笔记的作者`);
        renderList();
      } catch (error) {
        new Notice(`保存文件作者失败：${error instanceof Error ? error.message : String(error)}`);
      } finally {
        saveButton.disabled = false;
        clearButton.disabled = false;
      }
    };
    clearButton.addEventListener("click", () => void save(true));
    saveButton.addEventListener("click", () => void save(false));
  }
}
