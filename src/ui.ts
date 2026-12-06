import { ButtonComponent, FuzzySuggestModal, ItemView, Modal, Notice, PluginSettingTab, Setting, TFile, WorkspaceLeaf, setIcon, setTooltip, type App, type FuzzyMatch, type Plugin, type SettingDefinition, type SettingDefinitionItem } from "obsidian";
import { exportPrivateSettings, exportSettings, importPrivateSettings, importSettings } from "./config";
import { readManifest } from "./manifest";
import { GitRepository } from "./git";
import type { CommitChangeDetails, CommitDocumentChange, CommitSummary, LocalChangeCategory, LocalChangeItem, LocalChangeSnapshot, ReferenceInfo, TeamCoreSettings } from "./types";
import { buildReferenceAudit, createVaultAdapter, listAssets } from "./vault";
import type { SyncCoordinator } from "./sync";
import { listLocalCommunityPlugins, readSharedPluginIds } from "./shared-plugins";
import { requestConfirmation } from "./confirm";
import { createEmptyFileAuthorRegistry, listAuthorableMarkdownFiles, type FileAuthorRegistry, type FileAuthorService } from "./file-authors";
import { AuthorDisplayService, parseAuthorDisplayMappings, type AuthorDisplayMappings } from "./author-display";
import { AGENTS_GUIDE_PATH, AGENTS_RULES_PATH, PRIVATE_FOLDER } from "./constants";
import { buildDefaultAgentsRules } from "./agents-guide";
import type { AiBridgeRuntimeInfo } from "./ai-bridge";
import { fetchRemoteTeamConfig, pushRemoteTeamConfig } from "./remote-config";

export const DASHBOARD_VIEW_TYPE = "team-core-history";
export const COMMIT_HISTORY_VIEW_TYPE = "team-core-commit-history";
export const LOCAL_CHANGES_VIEW_TYPE = "team-core-local-changes";

type CommitChangeGroupId = "documents" | "attachments" | "settings" | "other";

interface CommitChangeItem {
  text: string;
  summary: string;
  location: string;
  documentPath?: string;
  muted?: boolean;
}

interface CommitChangeGroup {
  id: CommitChangeGroupId;
  label: string;
  items: CommitChangeItem[];
}

interface LocalChangeGroup {
  id: LocalChangeCategory;
  label: string;
  items: LocalChangeItem[];
}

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

  async onOpen(): Promise<void> { await this.render(); }

  async render(): Promise<void> {
    const renderRevision = ++this.renderRevision;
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
      container.createEl("p", { text: "请先在插件设置中配置 Git 和 S3。" });
      return;
    }
    const repo = new GitRepository(createVaultAdapter(this.app.vault.adapter), settings, consoleLogger(), this.app.vault.configDir);
    const authorService = this.getAuthorService();
    let authorRegistry = createEmptyFileAuthorRegistry();
    try {
      authorRegistry = await authorService.getRegistry();
    } catch (error) {
      container.createEl("p", { text: `文件作者归属表不可用：${error instanceof Error ? error.message : String(error)}`, cls: "team-core-history-error" });
    }
    const markdownFiles = listAuthorableMarkdownFiles(this.app.vault);
    const localAssets = await listAssets(this.app.vault);
    const summary = container.createDiv("team-core-summary-grid");
    const summaryValues: HTMLElement[] = [];
    for (const [label, value] of [["本地文章", String(markdownFiles.length)], ["本地附件", String(localAssets.length)], ["近一周", "…"], ["近一月", "…"], ["近一年", "…"]]) {
      const card = summary.createDiv("team-core-stat");
      const valueElement = card.createEl("strong", { text: value });
      if (value === "…") summaryValues.push(valueElement);
      card.createSpan({ text: label });
    }
    void this.renderContributionWall(container, repo, renderRevision, summaryValues);
    this.renderAuthorAssignments(container, authorRegistry, authorService);
    const authorSection = container.createDiv("team-core-section");
    authorSection.createEl("h3", { text: "文档作者分布" });
    void this.renderDocumentAuthorChart(authorSection, authorService, markdownFiles, renderRevision);
    this.renderWeeklyUpdates(container, markdownFiles);
  }

  private async openCommitHistory(): Promise<void> {
    const leaf = this.app.workspace.getLeaf(true);
    await leaf.setViewState({ type: COMMIT_HISTORY_VIEW_TYPE, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }

  private renderWeeklyUpdates(container: HTMLElement, files: readonly TFile[]): void {
    const section = container.createDiv("team-core-section team-core-weekly-updates");
    const header = section.createDiv("team-core-history-list-header");
    header.createEl("h3", { text: "本周最新更新" });
    const headerActions = header.createDiv("team-core-weekly-header-actions");
    const refresh = headerActions.createEl("button", { cls: "team-core-weekly-refresh", attr: { "aria-label": "刷新本周更新", title: "刷新本周更新" } });
    setIcon(refresh, "refresh-cw");
    refresh.addEventListener("click", () => void this.render());
    const weekStart = Date.now() - 6 * 86_400_000;
    const updated = [...files]
      .filter((file) => file.stat.mtime >= weekStart || file.basename.includes("置顶-"))
      .sort((left, right) => {
        const leftPinned = left.basename.includes("置顶-");
        const rightPinned = right.basename.includes("置顶-");
        return Number(rightPinned) - Number(leftPinned) || right.stat.mtime - left.stat.mtime || left.path.localeCompare(right.path);
      });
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
      for (const label of ["文章", "目录", "最近保存"]) head.createEl("th", { text: label });
      const body = table.createEl("tbody");
      for (const update of pageItems) {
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
        row.createEl("td", { text: new Date(update.stat.mtime).toLocaleString(), cls: "team-core-weekly-date" });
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
    text.createEl("h3", { text: "文件作者归属" });
    const count = Object.keys(registry.files).length;
    text.createSpan({ text: count ? `已人工设置 ${count} 个文件；其他文件使用 Git 历史作者` : "尚未人工设置；所有文件使用 Git 历史作者" });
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

  private async renderContributionWall(container: HTMLElement, repo: GitRepository, renderRevision: number, summaryValues: readonly HTMLElement[]): Promise<void> {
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
      commits = await repo.logSince(startKey, undefined);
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
    const { writeManifest } = await import("./manifest");
    await writeManifest(adapter, manifest);
    // This adapter write is intentionally followed by an explicit signal:
    // direct adapter writes are not guaranteed to emit an Obsidian Vault event.
    this.onManagedManifestChanged?.();
    new Notice(`已将 ${removed.length} 个孤立附件移入回收站；S3 对象保留`);
    await this.render();
  }
}

export class TeamCoreCommitHistoryView extends ItemView {
  private renderRevision = 0;
  private changeDetailsPageSize = 10;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly getSettings: () => TeamCoreSettings,
    private readonly getAuthorDisplay: () => AuthorDisplayService
  ) {
    super(leaf);
  }

  getViewType(): string { return COMMIT_HISTORY_VIEW_TYPE; }
  getDisplayText(): string { return "提交历史"; }
  getIcon(): string { return "git-commit-horizontal"; }

  async onOpen(): Promise<void> { await this.render(); }

  async render(): Promise<void> {
    const renderRevision = ++this.renderRevision;
    const viewport = this.containerEl.children[1] as HTMLElement;
    viewport.empty();
    viewport.addClass("team-core-history-view");
    const container = viewport.createDiv("team-core-history-content");
    const header = container.createDiv("team-core-commit-history-header");
    const title = header.createDiv();
    title.createEl("h2", { text: "提交历史" });
    title.createSpan({ text: "按文件筛选团队知识库的 Git 提交记录" });
    const dashboard = header.createEl("button", { text: "返回团队看板" });
    dashboard.addEventListener("click", () => void this.openDashboard());
    const settings = this.getSettings();
    if (!settings.gitUrl) {
      container.createEl("p", { text: "请先在插件设置中配置 Git 和 S3。" });
      return;
    }
    const repo = new GitRepository(createVaultAdapter(this.app.vault.adapter), settings, consoleLogger(), this.app.vault.configDir);
    const markdownFiles = listAuthorableMarkdownFiles(this.app.vault);
    const filter = container.createDiv("team-core-history-filter team-core-commit-history-filter");
    const input = filter.createEl("input", { type: "search", placeholder: "按文件路径筛选，例如 notes/readme.md" });
    input.setAttr("list", "team-core-commit-history-file-list");
    const datalist = filter.createEl("datalist", { attr: { id: "team-core-commit-history-file-list" } });
    for (const file of markdownFiles) datalist.createEl("option", { attr: { value: file.path } });
    const searchButton = filter.createEl("button", { attr: { "aria-label": "搜索文件提交历史", title: "搜索文件提交历史" } });
    setIcon(searchButton, "search");
    const clearButton = filter.createEl("button", { attr: { "aria-label": "清除文件筛选", title: "清除文件筛选" } });
    setIcon(clearButton, "x");
    const results = container.createDiv("team-core-history-results");
    const pageSize = 10;
    let requestId = 0;
    const renderResults = async (page = 0): Promise<void> => {
      const scrollTop = viewport.scrollTop;
      const query = input.value.trim();
      const currentRequest = ++requestId;
      results.empty();
      results.createEl("p", { text: query ? `正在查询提交历史（第 ${page + 1} 页）…` : `正在加载提交历史（第 ${page + 1} 页）…`, cls: "team-core-history-loading" });
      try {
        let filepath = query;
        if (query && !query.includes("/")) {
          const normalized = query.toLocaleLowerCase();
          const matches = markdownFiles.filter((file) => file.basename.toLocaleLowerCase() === normalized || file.name.toLocaleLowerCase() === normalized);
          if (matches.length > 1) throw new Error(`存在 ${matches.length} 个同名文件，请从候选项中选择完整路径`);
          if (matches.length === 1) {
            filepath = matches[0].path;
            input.value = filepath;
          }
        }
        // isomorphic-git has no offset parameter. Read one extra item to determine
        // whether a next page exists, while keeping the initial request bounded.
        const loaded = await repo.log(filepath || undefined, (page + 1) * pageSize + 1);
        const filtered = loaded.slice(page * pageSize, (page + 1) * pageSize);
        const hasNext = loaded.length > (page + 1) * pageSize;
        if (currentRequest !== requestId || this.renderRevision !== renderRevision) return;
        results.empty();
        if (filepath) results.createEl("p", { text: filtered.length ? `${filepath} · 第 ${page + 1} 页` : `${filepath} · 暂无提交记录`, cls: "team-core-history-filter-result" });
        this.renderCommitList(results, repo, filtered, page, hasNext, (nextPage) => void renderResults(nextPage));
        window.requestAnimationFrame(() => { viewport.scrollTop = scrollTop; });
      } catch (error) {
        if (currentRequest !== requestId || this.renderRevision !== renderRevision) return;
        results.empty();
        results.createEl("p", { text: `查询失败：${error instanceof Error ? error.message : String(error)}`, cls: "team-core-history-error" });
      }
    };
    searchButton.addEventListener("click", () => void renderResults());
    clearButton.addEventListener("click", () => { input.value = ""; void renderResults(); });
    input.addEventListener("keydown", (event) => { if (event.key === "Enter") void renderResults(); });
    void renderResults();
  }

  private async openDashboard(): Promise<void> {
    const leaf = this.app.workspace.getLeaf(true);
    await leaf.setViewState({ type: DASHBOARD_VIEW_TYPE, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }

  private renderCommitList(container: HTMLElement, repo: GitRepository, commits: CommitSummary[], page: number, hasNext: boolean, onPage: (page: number) => void): void {
    if (!commits.length) {
      container.createEl("p", { text: "暂无提交历史", cls: "team-core-history-empty" });
      return;
    }
    const wrapper = container.createDiv("team-core-commit-table-wrap");
    const table = wrapper.createEl("table", { cls: "team-core-commit-table" });
    const head = table.createEl("thead").createEl("tr");
    for (const label of ["提交说明", "更新内容", "作者", "提交时间", "哈希", "类型"]) head.createEl("th", { text: label });
    const body = table.createEl("tbody");
    const authorDisplay = this.getAuthorDisplay();
    for (const [index, commit] of commits.entries()) {
      const row = body.createEl("tr");
      const message = row.createEl("td", { cls: "team-core-commit-message" });
      message.createSpan({ text: commit.message || "无提交说明" });
      if (page === 0 && index === 0) message.createSpan({ text: "最新", cls: "team-core-commit-latest" });
      const changes = row.createEl("td", { cls: "team-core-commit-changes" });
      const expand = changes.createEl("button", { cls: "team-core-commit-changes-toggle", attr: { "aria-label": `查看 ${commit.shortOid} 的更新内容`, "aria-expanded": "false" } });
      this.setCommitChangesButton(expand, "查看更新内容", "list-tree");
      expand.addEventListener("click", () => void this.toggleCommitChanges(repo, commit, row, message, expand));
      row.createEl("td", { text: authorDisplay.display(commit.author), cls: "team-core-commit-author" });
      row.createEl("td", { text: new Date(commit.timestamp).toLocaleString(), cls: "team-core-commit-date" });
      row.createEl("td", { text: commit.shortOid, cls: "team-core-commit-oid" });
      const type = row.createEl("td");
      type.createSpan({ text: commit.parents.length > 1 ? "合并" : "普通", cls: commit.parents.length > 1 ? "team-core-commit-merge" : "team-core-commit-type" });
    }
    const pagination = container.createDiv("team-core-pagination");
    const first = pagination.createEl("button", { attr: { "aria-label": "跳转到首页", title: "跳转到首页" } });
    setIcon(first, "chevrons-left");
    first.disabled = page === 0;
    first.addEventListener("click", () => onPage(0));
    const previous = pagination.createEl("button", { attr: { "aria-label": "上一页", title: "上一页" } });
    setIcon(previous, "chevron-left");
    previous.disabled = page === 0;
    previous.addEventListener("click", () => onPage(page - 1));
    pagination.createSpan({ text: `第 ${page + 1} 页`, cls: "team-core-pagination-label" });
    const next = pagination.createEl("button", { attr: { "aria-label": "下一页", title: "下一页" } });
    setIcon(next, "chevron-right");
    next.disabled = !hasNext;
    next.addEventListener("click", () => onPage(page + 1));
  }

  private async toggleCommitChanges(repo: GitRepository, commit: CommitSummary, row: HTMLTableRowElement, message: HTMLElement, button: HTMLButtonElement): Promise<void> {
    const existing = row.nextElementSibling;
    if (existing?.classList.contains("team-core-commit-changes-row")) {
      existing.remove();
      this.setCommitChangesButton(button, "查看更新内容", "list-tree");
      button.setAttr("aria-expanded", "false");
      return;
    }
    const detailRow = row.parentElement?.createEl("tr");
    if (!detailRow) return;
    row.insertAdjacentElement("afterend", detailRow);
    detailRow.addClass("team-core-commit-changes-row");
    const detail = detailRow.createEl("td", { attr: { colspan: "6" } });
    detail.createSpan({ text: "正在读取更新内容…", cls: "team-core-commit-changes-loading" });
    button.disabled = true;
    button.setAttr("aria-expanded", "true");
    try {
      const changes = await repo.commitChanges(commit.oid);
      detail.empty();
      this.renderCommitChanges(detail, changes);
      this.renderCommitTypeIndicators(message, changes);
      this.setCommitChangesButton(button, "收起更新内容", "chevron-up");
    } catch (error) {
      detail.empty();
      detail.createSpan({ text: `无法读取更新内容：${error instanceof Error ? error.message : String(error)}`, cls: "team-core-commit-changes-error" });
    } finally {
      button.disabled = false;
    }
  }

  private renderCommitChanges(container: HTMLElement, changes: CommitChangeDetails): void {
    const groups = this.commitChangeGroups(changes);
    const tabs = container.createDiv("team-core-commit-change-tabs");
    const tableArea = container.createDiv("team-core-commit-change-table-area");
    let active = groups.find((group) => group.items.length > 0) ?? groups[0];
    let page = 0;
    const tabButtons = new Map<CommitChangeGroupId, HTMLButtonElement>();

    const renderTable = (): void => {
      tableArea.empty();
      for (const [id, button] of tabButtons) {
        const selected = id === active.id;
        button.classList.toggle("is-active", selected);
        button.setAttr("aria-selected", String(selected));
      }
      if (!active.items.length) {
        tableArea.createEl("p", { text: `本次提交没有${active.label}。`, cls: "team-core-commit-change-empty" });
        return;
      }
      const pageCount = Math.ceil(active.items.length / this.changeDetailsPageSize);
      page = Math.min(page, pageCount - 1);
      const start = page * this.changeDetailsPageSize;
      const visible = active.items.slice(start, start + this.changeDetailsPageSize);
      const meta = tableArea.createDiv("team-core-commit-change-table-meta");
      meta.createSpan({ text: `共 ${active.items.length} 项` });
      const pageSize = meta.createEl("select", { attr: { "aria-label": "每页显示条数", title: "每页显示条数" } });
      for (const size of [10, 25, 50]) pageSize.createEl("option", { text: `${size} 条/页`, value: String(size) });
      pageSize.value = String(this.changeDetailsPageSize);
      pageSize.addEventListener("change", () => {
        this.changeDetailsPageSize = Number(pageSize.value);
        page = 0;
        renderTable();
      });
      const table = tableArea.createEl("table", { cls: "team-core-commit-change-table" });
      const head = table.createEl("thead").createEl("tr");
      head.createEl("th", { text: "更新内容" });
      head.createEl("th", { text: "变更概览" });
      head.createEl("th", { text: "位置" });
      const body = table.createEl("tbody");
      for (const item of visible) {
        const row = body.createEl("tr");
        const content = row.createEl("td", { cls: "team-core-commit-change-content" });
        if (item.documentPath) {
          const link = content.createSpan({ text: item.text, cls: "team-core-commit-change-link", attr: { role: "link", tabindex: "0", title: item.documentPath } });
          link.addEventListener("click", () => void this.openChangedDocument(item.documentPath!));
          link.addEventListener("keydown", (event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            void this.openChangedDocument(item.documentPath!);
          });
        } else content.createSpan({ text: item.text, cls: item.muted ? "is-muted" : "" });
        row.createEl("td", { text: item.summary, cls: item.muted ? "is-muted" : "" });
        row.createEl("td", { text: item.location, cls: "team-core-commit-change-location" });
      }
      if (pageCount > 1) {
        const pagination = tableArea.createDiv("team-core-commit-change-pagination");
        this.createCommitChangePageButton(pagination, "跳转到第一页", "chevrons-left", page === 0, () => { page = 0; renderTable(); });
        this.createCommitChangePageButton(pagination, "上一页", "chevron-left", page === 0, () => { page--; renderTable(); });
        pagination.createSpan({ text: `${page + 1} / ${pageCount}`, cls: "team-core-commit-change-page-label" });
        this.createCommitChangePageButton(pagination, "下一页", "chevron-right", page >= pageCount - 1, () => { page++; renderTable(); });
        this.createCommitChangePageButton(pagination, "跳转到最后一页", "chevrons-right", page >= pageCount - 1, () => { page = pageCount - 1; renderTable(); });
      }
    };

    for (const group of groups) {
      const tab = tabs.createEl("button", { cls: "team-core-commit-change-tab", attr: { role: "tab", "aria-selected": "false" } });
      const icon = tab.createSpan("team-core-commit-change-tab-icon");
      setIcon(icon, group.id === "documents" ? "files" : group.id === "attachments" ? "paperclip" : group.id === "settings" ? "sliders-horizontal" : "ellipsis");
      tab.createSpan({ text: group.label });
      tab.createSpan({ text: String(group.items.length), cls: "team-core-commit-change-count" });
      tab.disabled = group.items.length === 0;
      tab.addEventListener("click", () => {
        active = group;
        page = 0;
        renderTable();
      });
      tabButtons.set(group.id, tab);
    }
    renderTable();
  }

  private setCommitChangesButton(button: HTMLButtonElement, label: string, icon: string): void {
    button.empty();
    button.setAttr("aria-label", label);
    button.setAttr("title", label);
    setIcon(button, icon);
  }

  private createCommitChangePageButton(container: HTMLElement, label: string, icon: string, disabled: boolean, onClick: () => void): HTMLButtonElement {
    const button = container.createEl("button", { attr: { "aria-label": label, title: label } });
    setIcon(button, icon);
    button.disabled = disabled;
    button.addEventListener("click", onClick);
    return button;
  }

  private commitChangeGroups(changes: CommitChangeDetails): CommitChangeGroup[] {
    const documents: CommitChangeItem[] = changes.documentChanges.map((change) => ({
      text: `更改 ${this.documentLabel(change.path)}`,
      summary: this.documentChangeSummary(change),
      location: this.documentLocation(change.path),
      documentPath: change.path
    }));
    const documentChangeByPath = new Map(changes.documentChanges.map((change) => [change.path, change]));
    const attachments: CommitChangeItem[] = changes.attachmentDocumentPaths.map((path) => ({
      text: `更改 ${this.documentLabel(path)} 附件`,
      summary: "关联文档中的附件引用发生变化",
      location: this.documentLocation(path),
      documentPath: path,
      muted: documentChangeByPath.get(path)?.status === "deleted"
    }));
    const settings: CommitChangeItem[] = [
      ...changes.pluginChanges.map((plugin) => ({
        text: `更改 ${plugin.name} 设置`,
        summary: `${plugin.version ? `版本 ${plugin.version} · ` : ""}涉及 ${plugin.changedFileCount} 个文件`,
        location: "公共插件"
      })),
      ...(changes.sharedPluginStateChanged ? [{ text: "更改公共插件启用状态", summary: "团队共享的启用状态已调整", location: "公共插件" }] : []),
      ...(changes.sharedPluginRulesChanged ? [{ text: "更改公共插件同步规则", summary: "共享插件白名单规则已调整", location: "同步配置" }] : []),
      ...(changes.fileAuthorsChanged ? [{ text: "更改文件作者归属", summary: "文档作者归属记录已调整", location: "同步配置" }] : [])
    ];
    const other: CommitChangeItem[] = [
      ...(changes.hasUnassociatedAttachmentChanges ? [{ text: "更改附件（未关联文档）", summary: "未在本次变更的文档中找到引用", location: "附件区", muted: true }] : []),
      ...(changes.hasOtherChanges ? [{ text: "更改团队同步元数据", summary: "不属于文档、附件或公共插件的同步变更", location: "同步配置", muted: true }] : [])
    ];
    return [
      { id: "documents", label: "文档更改", items: documents },
      { id: "attachments", label: "附件更改", items: attachments },
      { id: "settings", label: "设置更改", items: settings },
      { id: "other", label: "其他改动", items: other }
    ];
  }

  private renderCommitTypeIndicators(container: HTMLElement, changes: CommitChangeDetails): void {
    container.querySelector(".team-core-commit-type-indicators")?.remove();
    const indicator = container.createSpan("team-core-commit-type-indicators");
    for (const group of this.commitChangeGroups(changes)) {
      if (!group.items.length) continue;
      const item = indicator.createSpan({ cls: "team-core-commit-type-indicator", attr: { title: `${group.label}：${group.items.length} 项`, "aria-label": `${group.label}：${group.items.length} 项` } });
      setIcon(item, group.id === "documents" ? "file-text" : group.id === "attachments" ? "paperclip" : group.id === "settings" ? "sliders-horizontal" : "ellipsis");
      item.createSpan({ text: String(group.items.length) });
    }
  }

  private documentChangeSummary(change: CommitDocumentChange): string {
    if (change.status === "added") return `新增 · ${change.currentLineCount ?? 0} 行`;
    if (change.status === "deleted") return `删除 · 原 ${change.previousLineCount ?? 0} 行`;
    const previous = change.previousLineCount ?? 0;
    const current = change.currentLineCount ?? 0;
    const delta = current - previous;
    return `修改 · ${previous} -> ${current} 行${delta === 0 ? "" : `（${delta > 0 ? "+" : ""}${delta}）`}`;
  }

  private documentLocation(path: string): string {
    const parent = path.split("/").slice(0, -1).join("/");
    return parent || "根目录";
  }

  private async openChangedDocument(path: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) {
      new Notice("当前知识库中未找到该文档，可能已在后续提交中删除或移动");
      return;
    }
    await this.app.workspace.getLeaf(false).openFile(file);
  }

  private documentLabel(path: string): string {
    const filename = path.split("/").pop() ?? path;
    return filename.replace(/\.md$/i, "");
  }
}

/** Read-only, local-only inspection of changes that have not been synchronized. */
export class TeamCoreLocalChangesView extends ItemView {
  private pageSize = 10;
  private renderRevision = 0;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly getSnapshot: () => Promise<LocalChangeSnapshot>,
    private readonly discardChange: (item: LocalChangeItem) => Promise<"restored" | "removed">
  ) {
    super(leaf);
  }

  getViewType(): string { return LOCAL_CHANGES_VIEW_TYPE; }
  getDisplayText(): string { return "本地修改"; }
  getIcon(): string { return "file-pen-line"; }

  async onOpen(): Promise<void> { await this.render(); }

  async render(): Promise<void> {
    const renderRevision = ++this.renderRevision;
    const viewport = this.containerEl.children[1] as HTMLElement;
    viewport.empty();
    viewport.addClass("team-core-history-view");
    const container = viewport.createDiv("team-core-history-content");
    const header = container.createDiv("team-core-local-changes-header");
    const title = header.createDiv();
    title.createEl("h2", { text: "本地修改" });
    title.createSpan({ text: "按公共知识库和私人笔记查看尚未同步的本地变更" });
    const refresh = header.createEl("button", { attr: { "aria-label": "刷新本地修改", title: "刷新本地修改" } });
    setIcon(refresh, "refresh-cw");
    refresh.addEventListener("click", () => void this.render());
    const content = container.createDiv("team-core-local-changes-content");
    content.createEl("p", { text: "正在读取本地修改…", cls: "team-core-history-loading" });
    try {
      const snapshot = await this.getSnapshot();
      if (this.renderRevision !== renderRevision) return;
      content.empty();
      this.renderSnapshot(content, viewport, snapshot);
    } catch (error) {
      if (this.renderRevision !== renderRevision) return;
      content.empty();
      content.createEl("p", { text: `无法读取本地修改：${error instanceof Error ? error.message : String(error)}`, cls: "team-core-history-error" });
    }
  }

  private renderSnapshot(container: HTMLElement, viewport: HTMLElement, snapshot: LocalChangeSnapshot): void {
    const areas = [
      { id: "public" as const, label: "公共修改", items: snapshot.publicChanges },
      { id: "private" as const, label: "私人修改", items: snapshot.privateChanges }
    ];
    let active = areas[0];
    const areaTabs = container.createDiv("team-core-local-change-area-tabs");
    const body = container.createDiv("team-core-local-changes-body");
    const buttons = new Map<string, HTMLButtonElement>();
    const renderArea = (): void => {
      body.empty();
      for (const [id, button] of buttons) {
        const selected = id === active.id;
        button.classList.toggle("is-active", selected);
        button.setAttr("aria-selected", String(selected));
      }
      if (active.id === "private" && !snapshot.privateSyncEnabled) {
        body.createEl("p", { text: "未启用私人笔记多端同步；“私人笔记”目录不会参与同步。", cls: "team-core-history-empty" });
        return;
      }
      this.renderChangeGroups(body, viewport, active.label, active.items);
    };
    for (const area of areas) {
      const tab = areaTabs.createEl("button", { cls: "team-core-local-change-area-tab", attr: { role: "tab", "aria-selected": "false" } });
      tab.createSpan({ text: area.label });
      tab.createSpan({ text: String(area.items.length), cls: "team-core-commit-change-count" });
      tab.addEventListener("click", () => { active = area; renderArea(); });
      buttons.set(area.id, tab);
    }
    renderArea();
  }

  private renderChangeGroups(container: HTMLElement, viewport: HTMLElement, areaLabel: string, items: readonly LocalChangeItem[]): void {
    const groups: LocalChangeGroup[] = [
      { id: "documents", label: "文档更改", items: items.filter((item) => item.category === "documents") },
      { id: "attachments", label: "附件更改", items: items.filter((item) => item.category === "attachments") },
      { id: "settings", label: "设置更改", items: items.filter((item) => item.category === "settings") },
      { id: "other", label: "其他更改", items: items.filter((item) => item.category === "other") }
    ];
    const tabs = container.createDiv("team-core-commit-change-tabs");
    const tableArea = container.createDiv("team-core-commit-change-table-area");
    let active = groups.find((group) => group.items.length > 0) ?? groups[0];
    let page = 0;
    const buttons = new Map<LocalChangeCategory, HTMLButtonElement>();
    const renderTable = (): void => {
      const scrollTop = viewport.scrollTop;
      tableArea.empty();
      for (const [id, button] of buttons) {
        const selected = id === active.id;
        button.classList.toggle("is-active", selected);
        button.setAttr("aria-selected", String(selected));
      }
      if (!active.items.length) {
        tableArea.createEl("p", { text: `${areaLabel}没有${active.label}。`, cls: "team-core-commit-change-empty" });
        return;
      }
      const pageCount = Math.ceil(active.items.length / this.pageSize);
      page = Math.min(page, pageCount - 1);
      const visible = active.items.slice(page * this.pageSize, (page + 1) * this.pageSize);
      const meta = tableArea.createDiv("team-core-commit-change-table-meta");
      meta.createSpan({ text: `共 ${active.items.length} 项` });
      const pageSize = meta.createEl("select", { attr: { "aria-label": "每页显示条数", title: "每页显示条数" } });
      for (const size of [10, 25, 50]) pageSize.createEl("option", { text: `${size} 条/页`, value: String(size) });
      pageSize.value = String(this.pageSize);
      pageSize.addEventListener("change", () => { this.pageSize = Number(pageSize.value); page = 0; renderTable(); });
      const table = tableArea.createEl("table", { cls: "team-core-commit-change-table team-core-local-change-table" });
      const head = table.createEl("thead").createEl("tr");
      head.createEl("th", { text: "变更内容" });
      head.createEl("th", { text: "状态" });
      head.createEl("th", { text: "位置" });
      head.createEl("th", { text: "操作" });
      const tableBody = table.createEl("tbody");
      for (const item of visible) this.renderChangeRow(tableBody, item, () => void this.render());
      if (pageCount > 1) {
        const pagination = tableArea.createDiv("team-core-commit-change-pagination");
        this.pageButton(pagination, "跳转到第一页", "chevrons-left", page === 0, () => { page = 0; renderTable(); });
        this.pageButton(pagination, "上一页", "chevron-left", page === 0, () => { page--; renderTable(); });
        pagination.createSpan({ text: `${page + 1} / ${pageCount}`, cls: "team-core-commit-change-page-label" });
        this.pageButton(pagination, "下一页", "chevron-right", page >= pageCount - 1, () => { page++; renderTable(); });
        this.pageButton(pagination, "跳转到最后一页", "chevrons-right", page >= pageCount - 1, () => { page = pageCount - 1; renderTable(); });
      }
      window.requestAnimationFrame(() => { viewport.scrollTop = scrollTop; });
    };
    for (const group of groups) {
      const tab = tabs.createEl("button", { cls: "team-core-commit-change-tab", attr: { role: "tab", "aria-selected": "false" } });
      const icon = tab.createSpan("team-core-commit-change-tab-icon");
      setIcon(icon, group.id === "documents" ? "files" : group.id === "attachments" ? "paperclip" : group.id === "settings" ? "sliders-horizontal" : "ellipsis");
      tab.createSpan({ text: group.label });
      tab.createSpan({ text: String(group.items.length), cls: "team-core-commit-change-count" });
      tab.disabled = group.items.length === 0;
      tab.addEventListener("click", () => { active = group; page = 0; renderTable(); });
      buttons.set(group.id, tab);
    }
    renderTable();
  }

  private renderChangeRow(body: HTMLElement, item: LocalChangeItem, onChanged: () => void): void {
    const row = body.createEl("tr");
    const content = row.createEl("td", { cls: "team-core-commit-change-content" });
    const label = this.itemLabel(item);
    if (item.category === "documents" && item.status !== "deleted") {
      const link = content.createSpan({ text: label, cls: "team-core-commit-change-link", attr: { role: "link", tabindex: "0", title: item.path } });
      link.addEventListener("click", () => void this.openDocument(item.path));
      link.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        void this.openDocument(item.path);
      });
    } else content.createSpan({ text: label, attr: { title: item.path } });
    const status = row.createEl("td", { cls: `team-core-local-change-status is-${item.status}` });
    status.setText(this.statusLabel(item.status));
    row.createEl("td", { text: this.location(item.path), cls: "team-core-commit-change-location" });
    const actions = row.createEl("td", { cls: "team-core-local-change-actions" });
    if (item.path === PRIVATE_FOLDER) {
      actions.setText("—");
      return;
    }
    const undo = actions.createEl("button", { text: "撤销", cls: "team-core-local-change-undo", attr: { "aria-label": "撤销此项更改", title: "撤销此项更改" } });
    undo.addEventListener("click", () => void this.discardItemChange(item, undo, onChanged));
  }

  private async discardItemChange(item: LocalChangeItem, button: HTMLButtonElement, onChanged: () => void): Promise<void> {
    const label = this.itemLabel(item);
    const isAdded = item.status === "added";
    const restoringPublicSettings = item.area === "public" && item.category === "settings" && !isAdded;
    if (!await requestConfirmation(this.app, {
      title: isAdded ? "确认撤销新增文件" : "确认撤销本地更改",
      message: isAdded ? `“${label}”尚未同步，撤销会删除该本地文件。` : `将“${label}”恢复到上次已同步版本；不会影响其他文件。`,
      warning: restoringPublicSettings
        ? "撤销只会还原磁盘上的公共设置文件；正在运行的第三方插件可能仍保留旧内存值。若需让撤销后的插件配置生效，请自行重启 Obsidian；在重启前不要继续编辑该插件设置。"
        : undefined,
      confirmText: isAdded ? "删除新增文件" : "撤销此项更改",
      destructive: isAdded
    })) return;
    button.disabled = true;
    try {
      const result = await this.discardChange(item);
      new Notice(result === "removed" ? `已删除未同步新增文件：${label}` : `已撤销本地更改：${label}`);
      onChanged();
    } catch (error) {
      new Notice(`无法撤销更改：${error instanceof Error ? error.message : String(error)}`);
      button.disabled = false;
    }
  }

  private itemLabel(item: LocalChangeItem): string {
    if (item.path === "私人笔记") return "私人笔记尚未建立同步基线";
    const filename = item.path.split("/").pop() ?? item.path;
    if (item.category === "settings") {
      if (item.path === ".gitignore") return "共享插件同步规则";
      if (item.path === ".team/assets-manifest.json") return "公共附件清单";
      if (item.path === ".team/shared-plugins.json") return "公共插件启用状态";
      if (item.path === ".team/file-authors.json") return "文件作者归属";
      return `共享插件或同步设置：${filename}`;
    }
    return item.category === "documents" ? filename.replace(/\.md$/i, "") : filename;
  }

  private statusLabel(status: LocalChangeItem["status"]): string {
    return status === "added" ? "新增" : status === "modified" ? "修改" : status === "deleted" ? "删除" : "待同步";
  }

  private location(path: string): string {
    const parent = path.split("/").slice(0, -1).join("/");
    return parent || "根目录";
  }

  private async openDocument(path: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) { new Notice("当前知识库中未找到该文档，可能已被删除或移动"); return; }
    await this.app.workspace.getLeaf(false).openFile(file);
  }

  private pageButton(container: HTMLElement, label: string, icon: string, disabled: boolean, onClick: () => void): void {
    const button = container.createEl("button", { attr: { "aria-label": label, title: label } });
    setIcon(button, icon);
    button.disabled = disabled;
    button.addEventListener("click", onClick);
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
      this.registry = await this.authorService.getRegistry();
      this.renderContent();
    } catch (error) {
      this.contentEl.empty();
      this.contentEl.createEl("p", { text: `无法读取文件作者归属：${error instanceof Error ? error.message : String(error)}`, cls: "team-core-history-error" });
    }
  }

  private renderContent(): void {
    const container = this.contentEl;
    container.empty();
    container.createEl("p", { text: "人工归属优先于 Git 历史；清除人工归属后将自动恢复 Git 历史作者。", cls: "team-core-file-authors-intro" });
    const controls = container.createDiv("team-core-file-authors-controls");
    const search = controls.createEl("input", { type: "search", placeholder: "搜索文件路径" });
    search.value = this.query;
    const selectVisible = controls.createEl("button", { text: "全选结果" });
    const clearSelection = controls.createEl("button", { text: "取消选择" });
    const selectedStatus = container.createDiv("team-core-file-authors-selected");
    const list = container.createDiv("team-core-file-authors-list");

    const visibleFiles = (): TFile[] => {
      const query = this.query.trim().toLocaleLowerCase();
      return query ? this.files.filter((file) => file.path.toLocaleLowerCase().includes(query)) : this.files;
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
        detail.createSpan({ text: assigned ? this.authorService.displayAuthors(assigned).join(", ") : "使用 Git 历史", cls: assigned ? "team-core-file-author-assigned" : "team-core-file-author-fallback" });
        checkbox.addEventListener("change", () => {
          if (checkbox.checked) this.selected.add(file.path);
          else this.selected.delete(file.path);
          selectedStatus.setText(`已选择 ${this.selected.size} 个文件`);
        });
      }
    };
    search.addEventListener("input", () => { this.query = search.value; renderList(); });
    selectVisible.addEventListener("click", () => { for (const file of visibleFiles()) this.selected.add(file.path); renderList(); });
    clearSelection.addEventListener("click", () => { this.selected.clear(); renderList(); });
    renderList();

    const editor = container.createDiv("team-core-file-authors-editor");
    const authorInput = editor.createEl("input", { type: "text", placeholder: "作者姓名，多个作者使用逗号分隔" });
    const actions = editor.createDiv("team-core-file-authors-actions");
    const clearButton = actions.createEl("button", { text: "恢复 Git 历史" });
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
        this.registry = clear
          ? await this.authorService.clearAuthors(paths)
          : await this.authorService.setAuthors(paths, authors);
        this.onChanged?.();
        new Notice(clear ? `已恢复 ${paths.length} 个文件的 Git 历史作者` : `已设置 ${paths.length} 个文件的作者`);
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

export interface TeamCoreToolItem {
  category: string;
  label: string;
  description: string;
  keywords?: string;
  run: () => void;
}

export class TeamCoreToolsModal extends FuzzySuggestModal<TeamCoreToolItem> {
  private readonly items: readonly TeamCoreToolItem[];

  constructor(app: App, items: readonly TeamCoreToolItem[]) {
    super(app);
    this.items = items;
    this.setPlaceholder("搜索工具与高级操作…");
  }

  getItems(): TeamCoreToolItem[] {
    return [...this.items];
  }

  getItemText(item: TeamCoreToolItem): string {
    return `${item.category} ${item.label} ${item.description} ${item.keywords ?? ""}`;
  }

  renderSuggestion(match: FuzzyMatch<TeamCoreToolItem>, el: HTMLElement): void {
    const { item } = match;
    const row = el.createDiv({ cls: "team-core-tool-item" });
    const title = row.createDiv({ cls: "team-core-tool-title" });
    title.createSpan({ text: `[${item.category}] `, cls: "team-core-tool-category" });
    title.createSpan({ text: item.label });
    row.createDiv({ text: item.description, cls: "team-core-tool-desc" });
  }

  onChooseItem(item: TeamCoreToolItem): void {
    item.run();
  }
}

type TeamCorePluginHost = Plugin & {
  teamCoreSettings: TeamCoreSettings;
  coordinator: SyncCoordinator;
  saveSettings(): Promise<void>;
  handleSyncAction(): Promise<void>;
  pullQqInbox(notifyWhenEmpty?: boolean): Promise<void>;
  openConflictEditor(): Promise<void>;
  downloadAllRemoteAttachments(): Promise<void>;
  normalizeAllAttachments(): Promise<void>;
  migratePublicAttachments(): Promise<void>;
  syncPrivateNotes(): Promise<void>;
  pullPrivateNotes(): Promise<void>;
  confirmPrivateRemoteOverwrite(): Promise<void>;
  openDashboard(): Promise<void>;
  openCommitHistory(): Promise<void>;
  openLocalChanges(): Promise<void>;
  confirmClone(): Promise<void>;
  confirmInitialize(): Promise<void>;
  confirmClearRemote(): void;
  copyDiagnostics(): Promise<void>;
  exportDiagnosticsFile(): Promise<void>;
  refreshAuthorDisplays(): void;
  confirmRemoteOverwrite(): Promise<void>;
  getAiBridgeRuntimeInfo(): AiBridgeRuntimeInfo;
  generateAiWorkspaceConfig(): Promise<string[]>;
};

type TextSettingKey = "gitUrl" | "gitUsername" | "gitPassword" | "s3Endpoint" | "s3Region" | "s3Bucket" | "s3Prefix" | "s3AccessKey" | "s3SecretKey" | "attachmentWebdavUrl" | "attachmentWebdavUsername" | "attachmentWebdavPassword";
type PrivateTextSettingKey = "privateWebdavUrl" | "privateWebdavUsername" | "privateWebdavPassword" | "privateS3Endpoint" | "privateS3Region" | "privateS3Bucket" | "privateS3Prefix" | "privateS3AccessKey" | "privateS3SecretKey";

export class TeamCoreSettingTab extends PluginSettingTab {
  private readonly teamCorePlugin: TeamCorePluginHost;

  constructor(app: App, plugin: TeamCorePluginHost) {
    super(app, plugin);
    this.teamCorePlugin = plugin;
  }

  private get teamPlugin(): TeamCorePluginHost { return this.teamCorePlugin; }

  getSettingDefinitions(): SettingDefinitionItem[] {
    return [
      this.group("Git", [
        this.textDefinition("Git 远端 URL", "gitUrl", false),
        this.textDefinition("个人 username", "gitUsername", false),
        this.textDefinition("团队密码", "gitPassword", true)
      ]),
      this.group("公共附件存储", this.attachmentStorageDefinitions()),
      this.group("同步", [
        this.toggleDefinition("启用自动同步", "autoSync", "关闭后不会因保存自动同步，只能通过“立即同步”手动执行。"),
        this.toggleDefinition("按需下载附件", "lazyAttachments", "开启后仅在打开笔记时自动拉取缺失附件，大幅降低移动端与大库同步耗时。"),
        this.autoSyncIdleDefinition(),
        this.syncQuickActionsDefinition(),
        this.downloadAllAttachmentsDefinition(),
        this.cloneRemoteDefinition(),
        this.remoteOverwriteDefinition()
      ]),
      this.group("团队视图", [this.teamViewsDefinition()]),
      this.group("私人笔记多端同步", this.privateSyncDefinitions()),
      this.group("AI 协作与本地接口", this.aiBridgeDefinitions()),
      this.group("团队公共插件", [this.sharedPluginsDefinition()]),
      this.group("Git 作者显示", [this.authorDisplayMappingsDefinition()]),
      this.group("快速导入 / 导出", [this.remoteConfigDefinition(), this.transferDefinition()]),
      this.group("维护与诊断", this.maintenanceDefinitions())
    ];
  }

  display(): void {
    this.renderLegacySettings();
  }

  private renderLegacySettings(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("team-core-settings");
    new Setting(containerEl).setName("Git").setHeading();
    this.addTextControl(new Setting(containerEl).setName("Git 远端 URL"), "gitUrl", false);
    this.addTextControl(new Setting(containerEl).setName("个人 username"), "gitUsername", false);
    this.addTextControl(new Setting(containerEl).setName("团队密码"), "gitPassword", true);
    new Setting(containerEl).setName("公共附件存储").setHeading();
    this.addAttachmentProviderControl(new Setting(containerEl).setName("存储方式").setDesc("团队公共附件会以 sha-256 命名并存入此处。切换前请确保所有成员已导入相同配置。"));
    if (this.teamPlugin.teamCoreSettings.attachmentStorageProvider === "webdav") {
      this.addTextControl(new Setting(containerEl).setName("WebDAV 地址").setDesc("填写团队共享的 WebDAV collection 地址。插件会在其中自动创建公共附件目录。"), "attachmentWebdavUrl", false);
      this.addTextControl(new Setting(containerEl).setName("WebDAV 用户名"), "attachmentWebdavUsername", false);
      this.addTextControl(new Setting(containerEl).setName("WebDAV 密码"), "attachmentWebdavPassword", true);
    } else {
      for (const [name, key, secret] of [["Endpoint", "s3Endpoint", false], ["Region", "s3Region", false], ["Bucket / Space", "s3Bucket", false], ["Prefix", "s3Prefix", false], ["Access Key", "s3AccessKey", true], ["Secret Key", "s3SecretKey", true]] as const) this.addTextControl(new Setting(containerEl).setName(name), key, secret);
    }
    this.addAttachmentMigrationAction(new Setting(containerEl).setName("迁移已有附件到当前存储").setDesc("切换公共附件存储后执行。会复制清单中的全部附件到当前存储，不修改 Git、Markdown 或旧存储。"));
    this.addNormalizeAttachmentsAction(new Setting(containerEl).setName("规范化全部附件").setDesc("扫描公共笔记并统一重命名与更新附件引用，适用于初次迁移或修复外部变更。"));
    new Setting(containerEl).setName("同步").setHeading();
    this.addToggleControl(new Setting(containerEl).setName("启用自动同步").setDesc("关闭后不会因保存自动同步，只能通过“立即同步”手动执行。"), "autoSync");
    this.addToggleControl(new Setting(containerEl).setName("按需下载附件").setDesc("开启后仅在打开笔记时自动拉取缺失附件，大幅降低移动端与大库同步耗时。"), "lazyAttachments");
    this.addAutoSyncIdleControl(new Setting(containerEl));
    this.addSyncQuickActions(new Setting(containerEl).setName("快捷同步操作").setDesc("手动执行双向同步、拉取灵感收件箱或处理同步冲突。"));
    this.addDownloadAllAttachmentsAction(new Setting(containerEl).setName("下载全部远端附件").setDesc("一次性把远端公共附件全部缓存到本机，便于离线浏览。"));
    this.addCloneRemoteAction(new Setting(containerEl).setName("从远端知识库导入").setDesc("适用于新成员首次在空知识库中接入已有团队远端。"));
    this.addRemoteOverwriteEntry(new Setting(containerEl).setName("重置本地并重新同步"));
    new Setting(containerEl).setName("团队视图").setHeading();
    this.addTeamViewsActions(new Setting(containerEl).setName("打开团队视图").setDesc("快速打开团队看板、查看未同步的本地修改或浏览提交历史。"));
    this.renderPrivateSyncSettings(containerEl);
    this.renderAiBridgeSettings(containerEl);
    new Setting(containerEl).setName("团队公共插件").setHeading();
    this.addSharedPluginsEntry(new Setting(containerEl).setName("公共插件管理"));
    new Setting(containerEl).setName("Git 作者显示").setHeading();
    this.addAuthorDisplayMappingsEntry(new Setting(containerEl).setName("Git 作者显示名称"));
    new Setting(containerEl).setName("快速导入 / 导出").setHeading();
    this.addRemoteConfigControl(new Setting(containerEl).setName("服务器加密配置"));
    this.addTransferControl(new Setting(containerEl).setName("配置字符串"));
    this.renderMaintenanceSettings(containerEl);
    this.compactSettingDescriptions(containerEl);
  }

  private compactSettingDescriptions(container: HTMLElement): void {
    const items = container.querySelectorAll<HTMLElement>(".setting-item:not(.setting-item-heading)");
    items.forEach((item) => this.compactSingleSetting(item));
  }

  private compactSingleSetting(item: HTMLElement, fallbackDesc = ""): void {
    const nameEl = item.querySelector<HTMLElement>(".setting-item-name");
    const descEl = item.querySelector<HTMLElement>(".setting-item-description");
    if (!nameEl || !descEl) return;
    if (nameEl.querySelector(".team-core-setting-info-icon")) return;
    const text = (descEl.textContent?.trim() || fallbackDesc.trim());
    if (!text) return;

    const iconEl = nameEl.createSpan({ cls: "team-core-setting-info-icon" });
    iconEl.setAttr("tabindex", "0");
    iconEl.setAttr("role", "button");
    iconEl.setAttr("aria-label", text);
    setIcon(iconEl, "info");
    setTooltip(iconEl, text, { placement: "top" });
    iconEl.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      new Notice(text, 6000);
    });

    const liveMatch = /^运行中：127\.0\.0\.1:\d+/.exec(text);
    if (liveMatch) {
      descEl.setText(liveMatch[0]);
      descEl.addClass("team-core-setting-live-status");
      descEl.removeClass("team-core-desc-hidden");
    } else {
      descEl.setText("");
      descEl.addClass("team-core-desc-hidden");
    }
  }

  private wrapCompactDefinition(item: SettingDefinition): SettingDefinition {
    if (!("render" in item) || typeof item.render !== "function") return item;
    const originalDesc = typeof item.desc === "string" ? item.desc.trim() : "";
    const originalRender = item.render;
    const aliases = originalDesc ? [...(item.aliases ?? []), originalDesc] : item.aliases;
    return {
      ...item,
      desc: undefined,
      aliases,
      render: (setting, index) => {
        originalRender(setting, index);
        this.compactSingleSetting(setting.settingEl, originalDesc);
      }
    };
  }

  private group(heading: string, items: SettingDefinition[]): SettingDefinitionItem {
    return {
      type: "group",
      heading,
      cls: "team-core-settings",
      items: items.map((item) => this.wrapCompactDefinition(item))
    };
  }

  private textDefinition(name: string, key: TextSettingKey, secret: boolean): SettingDefinition {
    return { name, aliases: [String(key)], render: (setting) => this.addTextControl(setting, key, secret) };
  }

  private autoSyncIdleDefinition(): SettingDefinition {
    return {
      name: "无操作后同步",
      desc: "任意公共修改都会重置倒计时；独立私人笔记同步使用同一等待时间。手动同步不等待。",
      aliases: ["自动同步窗口", "无操作", "秒后同步"],
      render: (setting) => this.addAutoSyncIdleControl(setting)
    };
  }

  private toggleDefinition(name: string, key: "autoSync" | "lazyAttachments", desc: string): SettingDefinition {
    return {
      name,
      desc,
      aliases: [String(key)],
      render: (setting) => this.addToggleControl(setting, key)
    };
  }

  private remoteOverwriteDefinition(): SettingDefinition {
    return {
      name: "重置本地并重新同步",
      desc: "保留远端，清空本地公共知识库和 Git 元数据，再从远端完整下载。",
      aliases: ["清空本地", "覆盖导入", "强制导入", "重新同步整个仓库"],
      render: (setting) => this.addRemoteOverwriteEntry(setting)
    };
  }

  private attachmentStorageDefinitions(): SettingDefinition[] {
    const definitions: SettingDefinition[] = [{
      name: "存储方式",
      desc: "团队公共附件会以 sha-256 命名并存入此处。切换前请确保所有成员已导入相同配置。",
      render: (setting) => this.addAttachmentProviderControl(setting)
    }];
    if (this.teamPlugin.teamCoreSettings.attachmentStorageProvider === "webdav") {
      definitions.push(
        { name: "WebDAV 地址", desc: "填写团队共享的 WebDAV collection 地址。插件会自动创建公共附件目录。", render: (setting) => this.addTextControl(setting, "attachmentWebdavUrl", false) },
        { name: "WebDAV 用户名", render: (setting) => this.addTextControl(setting, "attachmentWebdavUsername", false) },
        { name: "WebDAV 密码", render: (setting) => this.addTextControl(setting, "attachmentWebdavPassword", true) }
      );
    } else {
      for (const [name, key, secret] of [["Endpoint", "s3Endpoint", false], ["Region", "s3Region", false], ["Bucket / Space", "s3Bucket", false], ["Prefix", "s3Prefix", false], ["Access Key", "s3AccessKey", true], ["Secret Key", "s3SecretKey", true]] as const) {
        definitions.push({ name, render: (setting) => this.addTextControl(setting, key, secret) });
      }
    }
    definitions.push({
      name: "迁移已有附件到当前存储",
      desc: "切换公共附件存储后执行。会复制清单中的全部附件到当前存储，不修改 Git、Markdown 或旧存储。",
      render: (setting) => this.addAttachmentMigrationAction(setting)
    });
    definitions.push({
      name: "规范化全部附件",
      desc: "扫描公共笔记并统一重命名与更新附件引用，适用于初次迁移或修复外部变更。",
      aliases: ["规范化附件", "整理附件"],
      render: (setting) => this.addNormalizeAttachmentsAction(setting)
    });
    return definitions;
  }

  private addNormalizeAttachmentsAction(setting: Setting): void {
    setting.addButton((button) => {
      button.setIcon("wand-2").setTooltip("规范化全部附件");
      button.buttonEl.appendText("规范化附件");
      button.onClick(async () => {
        button.setDisabled(true);
        try { await this.teamPlugin.normalizeAllAttachments(); }
        finally { button.setDisabled(false); }
      });
    });
  }

  private syncQuickActionsDefinition(): SettingDefinition {
    return {
      name: "快捷同步操作",
      desc: "手动执行双向同步、拉取灵感收件箱或处理同步冲突。",
      aliases: ["立即同步", "拉取灵感收件箱", "解决同步冲突"],
      render: (setting) => this.addSyncQuickActions(setting)
    };
  }

  private addSyncQuickActions(setting: Setting): void {
    setting.addButton((button) => {
      button.setButtonText("立即同步").onClick(() => void this.teamPlugin.handleSyncAction());
    });
    setting.addButton((button) => {
      button.setButtonText("拉取收件箱").onClick(() => void this.teamPlugin.pullQqInbox(true));
    });
    setting.addButton((button) => {
      button.setButtonText("解决冲突").onClick(() => void this.teamPlugin.openConflictEditor());
    });
  }

  private downloadAllAttachmentsDefinition(): SettingDefinition {
    return {
      name: "下载全部远端附件",
      desc: "一次性把远端公共附件全部缓存到本机，便于离线浏览。",
      aliases: ["离线附件", "缓存附件"],
      render: (setting) => this.addDownloadAllAttachmentsAction(setting)
    };
  }

  private addDownloadAllAttachmentsAction(setting: Setting): void {
    setting.addButton((button) => {
      button.setIcon("download").setTooltip("下载全部远端附件");
      button.buttonEl.appendText("下载全部附件");
      button.onClick(async () => {
        button.setDisabled(true);
        try { await this.teamPlugin.downloadAllRemoteAttachments(); }
        finally { button.setDisabled(false); }
      });
    });
  }

  private cloneRemoteDefinition(): SettingDefinition {
    return {
      name: "从远端知识库导入",
      desc: "适用于新成员首次在空知识库中接入已有团队远端。",
      aliases: ["克隆远端", "首次导入"],
      render: (setting) => this.addCloneRemoteAction(setting)
    };
  }

  private addCloneRemoteAction(setting: Setting): void {
    setting.addButton((button) => {
      button.setIcon("folder-down").setTooltip("从远端知识库导入");
      button.buttonEl.appendText("导入远端");
      button.onClick(() => void this.teamPlugin.confirmClone());
    });
  }

  private teamViewsDefinition(): SettingDefinition {
    return {
      name: "打开团队视图",
      desc: "快速打开团队看板、查看未同步的本地修改或浏览提交历史。",
      aliases: ["团队看板", "本地修改", "提交历史"],
      render: (setting) => this.addTeamViewsActions(setting)
    };
  }

  private addTeamViewsActions(setting: Setting): void {
    setting.addButton((button) => {
      button.setButtonText("团队看板").onClick(() => void this.teamPlugin.openDashboard());
    });
    setting.addButton((button) => {
      button.setButtonText("本地修改").onClick(() => void this.teamPlugin.openLocalChanges());
    });
    setting.addButton((button) => {
      button.setButtonText("提交历史").onClick(() => void this.teamPlugin.openCommitHistory());
    });
  }

  private maintenanceDefinitions(): SettingDefinition[] {
    return [
      {
        name: "诊断日志",
        desc: "遇到同步异常时可导出脱敏诊断日志或复制到剪贴板，发送给管理员排查。",
        aliases: ["导出诊断日志", "复制诊断信息", "排错"],
        render: (setting) => this.addDiagnosticsActions(setting)
      },
      {
        name: "初始化并同步当前知识库",
        desc: "仅限管理员创建全新的空远端仓库时使用；普通成员请使用“从远端知识库导入”。",
        aliases: ["初始化远端", "管理员建库"],
        render: (setting) => this.addInitializeRemoteAction(setting)
      },
      {
        name: "测试：清空远端 Git 与公共附件",
        desc: "仅用于测试环境，会删除远端主分支和公共附件对象，并要求二次确认。生产库切勿点击。",
        aliases: ["清空远端", "测试清空"],
        render: (setting) => this.addClearRemoteAction(setting)
      }
    ];
  }

  private renderMaintenanceSettings(container: HTMLElement): void {
    new Setting(container).setName("维护与诊断").setHeading();
    this.addDiagnosticsActions(new Setting(container).setName("诊断日志").setDesc("遇到同步异常时可导出脱敏诊断日志或复制到剪贴板，发送给管理员排查。"));
    this.addInitializeRemoteAction(new Setting(container).setName("初始化并同步当前知识库").setDesc("仅限管理员创建全新的空远端仓库时使用；普通成员请使用“从远端知识库导入”。"));
    this.addClearRemoteAction(new Setting(container).setName("测试：清空远端 Git 与公共附件").setDesc("仅用于测试环境，会删除远端主分支和公共附件对象，并要求二次确认。生产库切勿点击。"));
  }

  private addDiagnosticsActions(setting: Setting): void {
    setting.addButton((button) => {
      button.setButtonText("导出诊断日志").onClick(() => void this.teamPlugin.exportDiagnosticsFile());
    });
    setting.addButton((button) => {
      button.setButtonText("复制诊断信息").onClick(() => void this.teamPlugin.copyDiagnostics());
    });
  }

  private addInitializeRemoteAction(setting: Setting): void {
    setting.addButton((button) => {
      button.setButtonText("初始化远端").onClick(() => void this.teamPlugin.confirmInitialize());
    });
  }

  private addClearRemoteAction(setting: Setting): void {
    setting.addButton((button) => {
      button.setButtonText("清空远端测试数据");
      button.buttonEl.addClass("team-core-destructive-button");
      button.onClick(() => void this.teamPlugin.confirmClearRemote());
    });
  }

  private addAttachmentMigrationAction(setting: Setting): void {
    setting.addButton((button) => {
      button.setIcon("hard-drive-upload").setTooltip("迁移已有附件到当前存储");
      button.buttonEl.appendText("迁移附件");
      button.onClick(async () => {
        button.setDisabled(true);
        try { await this.teamPlugin.migratePublicAttachments(); }
        finally { button.setDisabled(false); }
      });
    });
  }

  private addRemoteOverwriteEntry(setting: Setting): void {
    setting.setDesc("远端 Git 与公共附件存储保持不变；清空本地公共知识库和 Git 元数据后，从远端完整下载。请先备份。");
    setting.addButton((button) => {
      button.setIcon("refresh-cw").setTooltip("重置本地并重新同步");
      button.buttonEl.appendText("清空并重新同步");
      button.buttonEl.addClass("team-core-destructive-button");
      button.onClick(() => void this.teamPlugin.confirmRemoteOverwrite());
    });
  }

  private sharedPluginsDefinition(): SettingDefinition {
    return {
      name: "公共插件管理",
      desc: "仅供负责维护团队插件配置的核心成员使用。",
      aliases: ["团队插件", "共享插件", "插件同步", "gitignore"],
      render: (setting) => this.addSharedPluginsEntry(setting)
    };
  }

  private authorDisplayMappingsDefinition(): SettingDefinition {
    return {
      name: "Git 作者显示名称",
      desc: "将 Git 历史中的原始作者名映射为本地显示名称，不修改 Git 提交。",
      aliases: ["作者映射", "用户名映射", "中文作者", "Git 作者"],
      render: (setting) => this.addAuthorDisplayMappingsEntry(setting)
    };
  }

  private transferDefinition(): SettingDefinition {
    return {
      name: "配置字符串",
      aliases: ["导入配置", "导出配置"],
      render: (setting) => this.addTransferControl(setting)
    };
  }

  private privateSyncDefinitions(): SettingDefinition[] {
    const definitions: SettingDefinition[] = [{
      name: "启用私人笔记多端同步",
      desc: "默认关闭。开启后，“私人笔记/”会通过你自己的 WebDAV 或 S3 账号同步，不会进入团队 Git、团队公共附件存储或团队配置字符串。",
      aliases: ["私人同步", "WebDAV", "私人 S3"],
      render: (setting) => this.addPrivateToggle(setting)
    }];
    if (!this.teamPlugin.teamCoreSettings.privateSyncEnabled) return definitions;
    definitions.push({
      name: "随公共知识库一并同步",
      desc: "默认关闭。开启后，普通同步、初始化、远端导入和重置本地公共知识库会执行对应的私人笔记同步操作。",
      render: (setting) => this.addPrivateFollowToggle(setting)
    });
    definitions.push({ name: "同步方式", render: (setting) => this.addPrivateProviderControl(setting) });
    if (this.teamPlugin.teamCoreSettings.privateSyncProvider === "webdav") {
      definitions.push(
        { name: "WebDAV 地址", render: (setting) => this.addPrivateTextControl(setting, "privateWebdavUrl", false) },
        { name: "WebDAV 用户名", render: (setting) => this.addPrivateTextControl(setting, "privateWebdavUsername", false) },
        { name: "WebDAV 密码", render: (setting) => this.addPrivateTextControl(setting, "privateWebdavPassword", true) }
      );
    } else {
      for (const key of ["privateS3Endpoint", "privateS3Region", "privateS3Bucket", "privateS3Prefix", "privateS3AccessKey", "privateS3SecretKey"] as const) {
        definitions.push({ name: this.privateS3Name(key), render: (setting) => this.addPrivateTextControl(setting, key, key === "privateS3AccessKey" || key === "privateS3SecretKey") });
      }
    }
    definitions.push(this.privateTransferDefinition());
    definitions.push({
      name: "立即同步私人笔记",
      desc: "仅同步“私人笔记/”，不会提交或拉取团队知识库。",
      render: (setting) => this.addPrivateSyncAction(setting)
    });
    definitions.push({
      name: "从远端导入私人笔记",
      desc: "只下载远端新增或更新的私人笔记，不向远端上传或删除文件。",
      render: (setting) => this.addPrivatePullAction(setting)
    });
    definitions.push({
      name: "重置私人笔记并重新同步",
      desc: "清空本地“私人笔记/”后从远端完整恢复，远端不会修改。",
      render: (setting) => this.addPrivateOverwriteAction(setting)
    });
    return definitions;
  }

  private renderPrivateSyncSettings(container: HTMLElement): void {
    new Setting(container).setName("私人笔记多端同步").setHeading();
    const toggle = new Setting(container).setName("启用私人笔记多端同步").setDesc("默认关闭。开启后，“私人笔记/”会通过你自己的 WebDAV 或 S3 账号同步，不会进入团队 Git、团队公共附件存储或团队配置字符串。");
    this.addPrivateToggle(toggle);
    if (!this.teamPlugin.teamCoreSettings.privateSyncEnabled) return;
    this.addPrivateFollowToggle(new Setting(container).setName("随公共知识库一并同步").setDesc("默认关闭。开启后，普通同步、初始化、远端导入和重置本地公共知识库会执行对应的私人笔记同步操作。"));
    const provider = new Setting(container).setName("同步方式").setDesc("仅同步“私人笔记/”目录。切换方式会重置本机同步快照，不会删除任何文件。");
    this.addPrivateProviderControl(provider);
    if (this.teamPlugin.teamCoreSettings.privateSyncProvider === "webdav") {
      this.addPrivateTextControl(new Setting(container).setName("WebDAV 地址").setDesc("填写 WebDAV collection 地址，例如 nextcloud 的 WebDAV 文件目录。插件会在其中自动创建私人同步目录。"), "privateWebdavUrl", false);
      this.addPrivateTextControl(new Setting(container).setName("WebDAV 用户名"), "privateWebdavUsername", false);
      this.addPrivateTextControl(new Setting(container).setName("WebDAV 密码"), "privateWebdavPassword", true);
    } else {
      for (const key of ["privateS3Endpoint", "privateS3Region", "privateS3Bucket", "privateS3Prefix", "privateS3AccessKey", "privateS3SecretKey"] as const) {
        this.addPrivateTextControl(new Setting(container).setName(this.privateS3Name(key)), key, key === "privateS3AccessKey" || key === "privateS3SecretKey");
      }
    }
    this.addPrivateTransferControl(new Setting(container).setName("私人笔记配置字符串"));
    this.addPrivateSyncAction(new Setting(container).setName("立即同步私人笔记").setDesc("仅同步“私人笔记/”，不会提交或拉取团队知识库。"));
    this.addPrivatePullAction(new Setting(container).setName("从远端导入私人笔记").setDesc("只下载远端新增或更新的私人笔记，不向远端上传或删除文件。"));
    this.addPrivateOverwriteAction(new Setting(container).setName("重置私人笔记并重新同步").setDesc("清空本地“私人笔记/”后从远端完整恢复，远端不会修改。"));
  }

  private privateTransferDefinition(): SettingDefinition {
    return { name: "私人笔记配置字符串", desc: "仅导入或导出你的私人 WebDAV/S3 设置，不包含团队配置或同步快照。", render: (setting) => this.addPrivateTransferControl(setting) };
  }

  private aiBridgeStatusDescription(): string {
    const info = this.teamPlugin.getAiBridgeRuntimeInfo();
    if (info.running && info.port) {
      return `运行中：127.0.0.1:${info.port}（仅本机回环访问，鉴权令牌保存在本机配置目录中）。`;
    }
    return "默认开启，仅桌面端可用。开启后在本机 127.0.0.1 自动运行本地协议服务，供外部 AI 工具安全读写公共与私人笔记。";
  }

  private aiBridgeDefinitions(): SettingDefinition[] {
    const definitions: SettingDefinition[] = [
      {
        name: "启用本地 AI 桥接服务",
        desc: this.aiBridgeStatusDescription(),
        aliases: ["AI", "MCP", "AGENTS.md", "aiBridgeEnabled"],
        render: (setting) => this.addAiBridgeToggle(setting, "aiBridgeEnabled")
      },
      {
        name: "允许 AI 执行写操作与同步",
        desc: "允许通过本地桥接修改作者归属、编辑私人笔记、将私人草稿发布到公共库以及触发安全同步。关闭后仅允许只读查询。",
        aliases: ["aiBridgeAllowWrite", "AI 写权限"],
        render: (setting) => this.addAiBridgeToggle(setting, "aiBridgeAllowWrite")
      },
      {
        name: "允许 AI 管理私人笔记",
        desc: `默认开启。开启后，本地桥接允许读写与发布“${PRIVATE_FOLDER}/”目录内的笔记；关闭时私人笔记对 AI 完全不可见。`,
        aliases: ["aiBridgeAllowPrivateNotes", "私人笔记 AI"],
        render: (setting) => this.addAiBridgeToggle(setting, "aiBridgeAllowPrivateNotes")
      },
      {
        name: "Agent 公共规范",
        desc: `编辑保存在 ${AGENTS_RULES_PATH} 并随团队同步的公共 Agent 规范；插件会自动写入本机 ${AGENTS_GUIDE_PATH} 的托管区块，区块外可保留个人规范。`,
        aliases: ["AGENTS.md", "agents-rules", "Agent 公共规范"],
        render: (setting) => this.addAgentsRulesEntry(setting)
      },
      {
        name: "生成知识库 AI 规范与目录级配置",
        desc: "重新生成本地 AI 规范文件与目录级桥接配置。",
        aliases: ["AI 规范", "生成桥接配置"],
        render: (setting) => this.addGenerateAiWorkspaceAction(setting)
      }
    ];
    return definitions;
  }

  private addGenerateAiWorkspaceAction(setting: Setting): void {
    setting.addButton((button) => {
      button.setButtonText("立即生成").onClick(async () => {
        button.setDisabled(true);
        try { await this.teamPlugin.generateAiWorkspaceConfig(); }
        finally { button.setDisabled(false); }
      });
    });
  }

  private renderAiBridgeSettings(container: HTMLElement): void {
    new Setting(container).setName("AI 协作与本地接口").setHeading();
    this.addAiBridgeToggle(
      new Setting(container).setName("启用本地 AI 桥接服务").setDesc(this.aiBridgeStatusDescription()),
      "aiBridgeEnabled"
    );
    this.addAiBridgeToggle(
      new Setting(container).setName("允许 AI 执行写操作与同步").setDesc("允许通过本地桥接修改作者归属、编辑私人笔记、将私人草稿发布到公共库以及触发安全同步。关闭后仅允许只读查询。"),
      "aiBridgeAllowWrite"
    );
    this.addAiBridgeToggle(
      new Setting(container).setName("允许 AI 管理私人笔记").setDesc(`默认开启。开启后，本地桥接允许读写与发布“${PRIVATE_FOLDER}/”目录内的笔记；关闭时私人笔记对 AI 完全不可见。`),
      "aiBridgeAllowPrivateNotes"
    );
    this.addAgentsRulesEntry(
      new Setting(container)
        .setName("Agent 公共规范")
        .setDesc(`编辑保存在 ${AGENTS_RULES_PATH} 并随团队同步的公共 Agent 规范；插件会自动写入本机 ${AGENTS_GUIDE_PATH} 的托管区块，区块外可保留个人规范。`)
    );
    this.addGenerateAiWorkspaceAction(
      new Setting(container)
        .setName("生成知识库 AI 规范与目录级配置")
        .setDesc("重新生成本地 AI 规范文件与目录级桥接配置。")
    );
  }

  private addAiBridgeToggle(setting: Setting, key: "aiBridgeEnabled" | "aiBridgeAllowWrite" | "aiBridgeAllowPrivateNotes"): void {
    setting.addToggle((toggle) => {
      toggle.setValue(this.teamPlugin.teamCoreSettings[key]).onChange(async (value) => {
        this.teamPlugin.teamCoreSettings[key] = value;
        await this.teamPlugin.saveSettings();
        this.refreshSettings();
      });
    });
  }

  private addAgentsRulesEntry(setting: Setting): void {
    setting.addButton((button) => {
      button
        .setIcon("scroll-text")
        .setTooltip(`编辑 ${AGENTS_RULES_PATH} 中的团队公共 Agent 规范`)
        .onClick(() => void this.openAgentsRulesManager());
      button.buttonEl.appendText("编辑公共规范");
    });
  }

  private async openAgentsRulesManager(): Promise<void> {
    try {
      const { content } = await this.teamPlugin.coordinator.readTeamAgentsRules();
      const defaultContent = buildDefaultAgentsRules(this.app.vault.configDir);
      new AgentsRulesModal(this.app, content, defaultContent, async (nextContent) => {
        await this.teamPlugin.coordinator.saveTeamAgentsRules(nextContent);
        new Notice(`已保存团队公共规范到 ${AGENTS_RULES_PATH}，并更新本机 ${AGENTS_GUIDE_PATH}`);
      }).open();
    } catch (error) {
      new Notice(`读取团队 Agent 公共规范失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private addSharedPluginsEntry(setting: Setting): void {
    setting.setDesc("仅供负责维护团队插件配置的核心成员使用。");
    setting.addButton((button) => {
      button
        .setIcon("settings-2")
        .setTooltip("进入公共插件管理")
        .onClick(() => void this.openSharedPluginManager());
      button.buttonEl.appendText("管理公共插件");
    });
  }

  private async openSharedPluginManager(): Promise<void> {
    const confirmed = await requestConfirmation(this.app, {
      title: "进入公共插件管理",
      message: "这里的更改会修改团队公共插件配置，并在同步后影响所有成员。只有确认自己正在维护团队配置时才应继续。",
      confirmText: "进入管理",
      destructive: true
    });
    if (!confirmed) return;
    new SharedPluginsModal(this.app, (container) => this.renderSharedPlugins(container)).open();
  }

  private addAuthorDisplayMappingsEntry(setting: Setting): void {
    setting.setDesc("仅修改本机的作者显示；导出的配置字符串可同步给团队成员，不会改写 Git 历史。");
    setting.addButton((button) => {
      button
        .setIcon("languages")
        .setTooltip("管理 Git 作者显示名称")
        .onClick(() => void this.openAuthorDisplayMappingsManager());
      button.buttonEl.appendText("管理显示名称");
    });
  }

  private async openAuthorDisplayMappingsManager(): Promise<void> {
    const confirmed = await requestConfirmation(this.app, {
      title: "管理 Git 作者显示名称",
      message: "这里的设置会改变本机笔记标题、提交历史和作者统计中的显示名称。它不会修改 Git 提交或服务器账户；通过配置字符串导入的成员会获得相同显示规则。",
      confirmText: "进入管理",
      destructive: true
    });
    if (!confirmed) return;
    new AuthorDisplayMappingsModal(this.app, this.teamPlugin.teamCoreSettings.authorDisplayMappings, async (mappings) => {
      this.teamPlugin.teamCoreSettings.authorDisplayMappings = mappings;
      await this.teamPlugin.saveSettings();
      this.teamPlugin.refreshAuthorDisplays();
      this.refreshSettings();
      new Notice("Git 作者显示名称已保存");
    }).open();
  }

  private remoteConfigDefinition(): SettingDefinition {
    return {
      name: "服务器加密配置",
      desc: "通过 HTTPS 从服务器拉取或推送端到端加密的团队配置（口令仅用于本机加解密，不落盘，不上传明文）。",
      aliases: ["服务器配置", "remoteConfigUrl", "加密配置"],
      render: (setting) => this.addRemoteConfigControl(setting)
    };
  }

  private addRemoteConfigControl(setting: Setting): void {
    setting.setDesc("通过 HTTPS 从服务器拉取或推送端到端加密的团队配置（口令仅用于本机加解密，不落盘，不上传明文）。");
    setting.setClass("team-core-config-transfer");
    const urlInput = setting.controlEl.createEl("input", {
      type: "text",
      placeholder: "服务器配置地址（如 https://example.com/team-core-inbox/api/team-config）",
      cls: "team-core-config-input"
    });
    urlInput.value = this.teamPlugin.teamCoreSettings.remoteConfigUrl;
    urlInput.setAttr("aria-label", "服务器配置地址");
    urlInput.addEventListener("change", () => {
      this.teamPlugin.teamCoreSettings.remoteConfigUrl = urlInput.value.trim();
      void this.teamPlugin.saveSettings();
    });

    const passInput = setting.controlEl.createEl("input", {
      type: "password",
      placeholder: "团队口令（至少 4 位）",
      cls: "team-core-config-input"
    });
    passInput.setAttr("aria-label", "团队口令");

    const pullButton = setting.controlEl.createEl("button", { text: "从服务器拉取", cls: "team-core-config-action" });
    pullButton.type = "button";
    const pushButton = setting.controlEl.createEl("button", { text: "加密推送到服务器", cls: "team-core-config-action" });
    pushButton.type = "button";

    pullButton.addEventListener("click", () => {
      void (async () => {
        pullButton.disabled = true;
        pushButton.disabled = true;
        try {
          const current = this.teamPlugin.teamCoreSettings;
          const result = await fetchRemoteTeamConfig(
            urlInput.value,
            current.gitUsername,
            current.gitPassword,
            passInput.value,
            current
          );
          this.teamPlugin.teamCoreSettings = result.settings;
          await this.teamPlugin.saveSettings();
          this.teamPlugin.refreshAuthorDisplays();
          passInput.value = "";
          const meta = result.updatedBy ? `（由 ${result.updatedBy} 更新）` : "";
          new Notice(`已从服务器解密并导入团队配置${meta}`);
          this.refreshSettings();
        } catch (error) {
          new Notice(error instanceof Error ? error.message : "从服务器拉取配置失败", 8000);
        } finally {
          pullButton.disabled = false;
          pushButton.disabled = false;
        }
      })();
    });

    pushButton.addEventListener("click", () => {
      void (async () => {
        pullButton.disabled = true;
        pushButton.disabled = true;
        try {
          const current = this.teamPlugin.teamCoreSettings;
          const url = urlInput.value.trim();
          const meta = await pushRemoteTeamConfig(
            url,
            current.gitUsername,
            current.gitPassword,
            passInput.value,
            current
          );
          if (current.remoteConfigUrl !== url) {
            current.remoteConfigUrl = url;
            await this.teamPlugin.saveSettings();
          }
          passInput.value = "";
          new Notice(`已在本机加密并推送团队配置到服务器${meta.etag ? `（版本 ${meta.etag}）` : ""}`);
        } catch (error) {
          new Notice(error instanceof Error ? error.message : "推送服务器配置失败", 8000);
        } finally {
          pullButton.disabled = false;
          pushButton.disabled = false;
        }
      })();
    });
  }

  private addTransferControl(transfer: Setting): void {
    transfer.setClass("team-core-config-transfer");
    const configInput = transfer.controlEl.createEl("input", { type: "text", placeholder: "粘贴配置字符串", cls: "team-core-config-input" });
    configInput.setAttr("aria-label", "配置字符串");
    const importButton = transfer.controlEl.createEl("button", { text: "导入配置", cls: "team-core-config-action" });
    importButton.type = "button";
    importButton.addEventListener("click", () => {
      try {
        this.teamPlugin.teamCoreSettings = importSettings(configInput.value, this.teamPlugin.teamCoreSettings);
        void this.teamPlugin.saveSettings().then(() => { new Notice("配置已导入"); this.refreshSettings(); });
      } catch (error) { new Notice(error instanceof Error ? error.message : "配置导入失败"); }
    });
    const exportButton = transfer.controlEl.createEl("button", { text: "复制导出字符串", cls: "team-core-config-action" });
    exportButton.type = "button";
    exportButton.addEventListener("click", () => void navigator.clipboard.writeText(exportSettings(this.teamPlugin.teamCoreSettings)).then(() => new Notice("配置字符串已复制")));
  }

  private addPrivateTransferControl(transfer: Setting): void {
    transfer.setDesc("仅包含你的私人 WebDAV/S3 凭据，不包含团队 Git/S3 配置或同步快照。字符串未加密，请只通过可信私密渠道保存和传递。");
    transfer.setClass("team-core-config-transfer");
    const input = transfer.controlEl.createEl("input", { type: "text", placeholder: "粘贴私人笔记配置字符串", cls: "team-core-config-input" });
    input.setAttr("aria-label", "私人笔记配置字符串");
    const importButton = transfer.controlEl.createEl("button", { text: "导入私人配置", cls: "team-core-config-action" });
    importButton.type = "button";
    importButton.addEventListener("click", () => {
      try {
        this.teamPlugin.teamCoreSettings = importPrivateSettings(input.value, this.teamPlugin.teamCoreSettings);
        this.resetPrivateSyncState();
        void this.teamPlugin.saveSettings().then(() => { new Notice("私人笔记配置已导入"); this.refreshSettings(); });
      } catch (error) { new Notice(error instanceof Error ? error.message : "私人笔记配置导入失败"); }
    });
    const exportButton = transfer.controlEl.createEl("button", { text: "复制私人配置", cls: "team-core-config-action" });
    exportButton.type = "button";
    exportButton.addEventListener("click", () => void navigator.clipboard.writeText(exportPrivateSettings(this.teamPlugin.teamCoreSettings)).then(() => new Notice("私人笔记配置字符串已复制")));
  }

  private addPrivateSyncAction(setting: Setting): void {
    setting.addButton((button) => {
      button.setButtonText("同步私人笔记").setCta();
      button.onClick(() => void this.teamPlugin.syncPrivateNotes());
    });
  }

  private addPrivatePullAction(setting: Setting): void {
    setting.addButton((button) => {
      button.setButtonText("从远端导入");
      button.onClick(() => void this.teamPlugin.pullPrivateNotes());
    });
  }

  private addPrivateOverwriteAction(setting: Setting): void {
    setting.addButton((button) => {
      button.setButtonText("清空并从远端恢复");
      button.buttonEl.addClass("team-core-destructive-button");
      button.onClick(() => void this.teamPlugin.confirmPrivateRemoteOverwrite());
    });
  }

  private refreshSettings(): void {
    const update = (this as { update?: () => void }).update;
    if (typeof update === "function") update.call(this);
    else this.renderLegacySettings();
  }

  private async renderSharedPlugins(container: HTMLElement): Promise<void> {
    try {
      const vault = createVaultAdapter(this.app.vault.adapter);
      const [localPlugins, selected] = await Promise.all([
        listLocalCommunityPlugins(vault, this.app.vault.configDir),
        readSharedPluginIds(vault, this.app.vault.configDir)
      ]);
      const pluginsById = new Map(localPlugins.map((plugin) => [plugin.id, plugin]));
      for (const id of selected) if (!pluginsById.has(id)) pluginsById.set(id, { id, name: id });
      const plugins = [...pluginsById.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      container.empty();
      if (!plugins.length) {
        container.createEl("p", { text: "尚未发现其他已安装插件。安装插件后重新打开此设置页即可选择。", cls: "team-core-shared-plugins-empty" });
        return;
      }
      const selectedSet = new Set(selected);
      for (const plugin of plugins) {
        const local = localPlugins.some(({ id }) => id === plugin.id);
        const detail = plugin.version ? `${plugin.id} · v${plugin.version}` : local ? plugin.id : `${plugin.id} · 文件尚未同步到本机`;
        new Setting(container)
          .setName(plugin.name)
          .setDesc(detail)
          .addToggle((toggle) => {
            toggle.setValue(selectedSet.has(plugin.id));
            toggle.setTooltip(`共享 ${plugin.name}`);
            toggle.onChange(async (enabled) => {
              toggle.setDisabled(true);
              try {
                if (enabled) selectedSet.add(plugin.id);
                else selectedSet.delete(plugin.id);
                await this.teamPlugin.coordinator.setSharedPluginIds([...selectedSet]);
                new Notice(enabled ? `已将 ${plugin.name} 加入团队共享` : `已将 ${plugin.name} 保留为本地插件`);
              } catch (error) {
                toggle.setValue(!enabled);
                new Notice(`共享插件设置失败：${error instanceof Error ? error.message : String(error)}`, 10_000);
              } finally {
                toggle.setDisabled(false);
              }
            });
          });
      }
    } catch (error) {
      container.empty();
      container.createEl("p", { text: `无法读取共享插件白名单：${error instanceof Error ? error.message : String(error)}`, cls: "team-core-shared-plugins-error" });
    }
  }

  private addTextControl(setting: Setting, key: TextSettingKey, secret: boolean): void {
    setting.addText((component) => {
      component.setValue(this.teamPlugin.teamCoreSettings[key]);
      component.inputEl.type = secret ? "password" : "text";
      component.onChange(async (value) => {
        this.teamPlugin.teamCoreSettings[key] = value;
        await this.teamPlugin.saveSettings();
      });
    });
  }

  private addPrivateTextControl(setting: Setting, key: PrivateTextSettingKey, secret: boolean): void {
    setting.addText((component) => {
      component.setValue(this.teamPlugin.teamCoreSettings[key]);
      component.inputEl.type = secret ? "password" : "text";
      component.onChange(async (value) => {
        if (this.teamPlugin.teamCoreSettings[key] === value) return;
        this.teamPlugin.teamCoreSettings[key] = value;
        this.resetPrivateSyncState();
        await this.teamPlugin.saveSettings();
      });
    });
  }

  private addAutoSyncIdleControl(setting: Setting): void {
    setting.settingEl.empty();
    setting.settingEl.addClass("team-core-auto-sync-window");
    const sentence = setting.settingEl.createDiv({ cls: "team-core-auto-sync-window-sentence" });
    sentence.appendText("无操作");
    const input = sentence.createEl("input", { type: "number", cls: "team-core-auto-sync-window-input" });
    input.min = "1";
    input.step = "1";
    input.value = String(Math.round(this.teamPlugin.teamCoreSettings.autoSyncIdleMs / 1_000));
    sentence.appendText("秒后同步");
    const idleDesc = "任意公共或私人修改都会重置倒计时。到时有本地修改时执行完整双向同步；没有本地修改时仅拉取远端更新。手动同步不等待。";
    const iconEl = sentence.createSpan({ cls: "team-core-setting-info-icon" });
    iconEl.setAttr("tabindex", "0");
    iconEl.setAttr("role", "button");
    iconEl.setAttr("aria-label", idleDesc);
    setIcon(iconEl, "info");
    setTooltip(iconEl, idleDesc, { placement: "top" });
    iconEl.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      new Notice(idleDesc, 6000);
    });
    input.addEventListener("change", () => {
      const seconds = Number(input.value);
      if (!Number.isFinite(seconds) || seconds < 1) {
        input.value = String(Math.round(this.teamPlugin.teamCoreSettings.autoSyncIdleMs / 1_000));
        return;
      }
      const next = Math.round(seconds) * 1_000;
      if (next === this.teamPlugin.teamCoreSettings.autoSyncIdleMs) return;
      this.teamPlugin.teamCoreSettings.autoSyncIdleMs = next;
      void this.teamPlugin.saveSettings();
    });
  }

  private addToggleControl(setting: Setting, key: "autoSync" | "lazyAttachments"): void {
    setting.addToggle((component) => {
      component.setValue(this.teamPlugin.teamCoreSettings[key]);
      component.onChange(async (value) => {
        this.teamPlugin.teamCoreSettings[key] = value;
        await this.teamPlugin.saveSettings();
      });
    });
  }

  private addPrivateToggle(setting: Setting): void {
    setting.addToggle((component) => {
      component.setValue(this.teamPlugin.teamCoreSettings.privateSyncEnabled);
      component.onChange(async (enabled) => {
        this.teamPlugin.teamCoreSettings.privateSyncEnabled = enabled;
        this.resetPrivateSyncState();
        await this.teamPlugin.saveSettings();
        this.refreshSettings();
      });
    });
  }

  private addPrivateFollowToggle(setting: Setting): void {
    setting.addToggle((component) => {
      component.setValue(this.teamPlugin.teamCoreSettings.privateSyncWithTeam);
      component.onChange(async (enabled) => {
        this.teamPlugin.teamCoreSettings.privateSyncWithTeam = enabled;
        await this.teamPlugin.saveSettings();
      });
    });
  }

  private addPrivateProviderControl(setting: Setting): void {
    setting.addDropdown((dropdown) => {
      dropdown.addOption("webdav", "WebDAV");
      dropdown.addOption("s3", "S3 对象存储");
      dropdown.setValue(this.teamPlugin.teamCoreSettings.privateSyncProvider);
      dropdown.onChange(async (value) => {
        const provider = value === "s3" ? "s3" : "webdav";
        if (this.teamPlugin.teamCoreSettings.privateSyncProvider === provider) return;
        this.teamPlugin.teamCoreSettings.privateSyncProvider = provider;
        this.resetPrivateSyncState();
        await this.teamPlugin.saveSettings();
        this.refreshSettings();
      });
    });
  }

  private addAttachmentProviderControl(setting: Setting): void {
    setting.addDropdown((dropdown) => {
      dropdown.addOption("s3", "S3 对象存储");
      dropdown.addOption("webdav", "WebDAV");
      dropdown.setValue(this.teamPlugin.teamCoreSettings.attachmentStorageProvider);
      dropdown.onChange(async (value) => {
        const provider = value === "webdav" ? "webdav" : "s3";
        if (this.teamPlugin.teamCoreSettings.attachmentStorageProvider === provider) return;
        this.teamPlugin.teamCoreSettings.attachmentStorageProvider = provider;
        await this.teamPlugin.saveSettings();
        this.refreshSettings();
      });
    });
  }

  private resetPrivateSyncState(): void {
    this.teamPlugin.teamCoreSettings.privateSyncState = { version: 1, entries: {} };
  }

  private privateS3Name(key: PrivateTextSettingKey): string {
    return ({
      privateS3Endpoint: "S3 Endpoint",
      privateS3Region: "S3 Region",
      privateS3Bucket: "S3 Bucket / Space",
      privateS3Prefix: "S3 Prefix",
      privateS3AccessKey: "S3 Access Key",
      privateS3SecretKey: "S3 Secret Key"
    } as Partial<Record<PrivateTextSettingKey, string>>)[key] ?? key;
  }
}

class SharedPluginsModal extends Modal {
  constructor(app: App, private readonly renderPlugins: (container: HTMLElement) => Promise<void>) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("team-core-shared-plugins-modal");
    this.titleEl.setText("公共插件管理");
    this.contentEl.empty();
    this.contentEl.createEl("p", {
      text: "启用后会同步该插件目录中的全部文件，包括 main.js、配置和样式。关闭后插件仍保留在本机。",
      cls: "team-core-shared-plugins-intro"
    });
    const warning = this.contentEl.createEl("p", {
      text: "公共插件包含可执行 JavaScript，远端版本会替换其他成员的本地版本。",
      cls: "team-core-shared-plugins-warning"
    });
    warning.setAttr("role", "note");
    const list = this.contentEl.createDiv("team-core-shared-plugins-list");
    list.createEl("p", { text: "正在读取本地插件……", cls: "team-core-shared-plugins-loading" });
    void this.renderPlugins(list);
    const footer = this.contentEl.createDiv("team-core-shared-plugins-footer");
    new ButtonComponent(footer).setButtonText("完成").setCta().onClick(() => this.close());
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class AuthorDisplayMappingsModal extends Modal {
  constructor(
    app: App,
    private readonly mappings: AuthorDisplayMappings,
    private readonly onSave: (mappings: AuthorDisplayMappings) => Promise<void>
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("team-core-author-display-modal");
    this.titleEl.setText("Git 作者显示名称");
    this.contentEl.empty();
    this.contentEl.createEl("p", {
      text: "为每个需要替换显示名称的 Git 作者添加一行映射。原始名称匹配不区分大小写。",
      cls: "team-core-author-display-intro"
    });
    this.contentEl.createEl("p", {
      text: "映射仅影响本机显示和配置字符串，不会改写任何 Git 提交、服务器账户或文件内容。",
      cls: "team-core-author-display-note"
    });
    const table = this.contentEl.createDiv("team-core-author-display-table");
    const header = table.createDiv("team-core-author-display-header");
    header.createSpan({ text: "原始 Git 作者名称" });
    header.createSpan({ text: "=" });
    header.createSpan({ text: "显示名称" });
    header.createSpan({ text: "操作" });
    const rows = table.createDiv("team-core-author-display-rows");
    const rowInputs: Array<{ source: HTMLInputElement; display: HTMLInputElement }> = [];
    const addRow = (source = "", display = ""): void => {
      const row = rows.createDiv("team-core-author-display-row");
      const sourceInput = row.createEl("input", { type: "text", placeholder: "团队成员账号" });
      sourceInput.value = source;
      sourceInput.setAttr("aria-label", "原始 Git 作者名称");
      sourceInput.setAttr("spellcheck", "false");
      row.createSpan({ text: "=", cls: "team-core-author-display-equals" });
      const displayInput = row.createEl("input", { type: "text", placeholder: "显示名称" });
      displayInput.value = display;
      displayInput.setAttr("aria-label", "显示名称");
      const remove = new ButtonComponent(row)
        .setIcon("trash-2")
        .setTooltip("删除此映射")
        .onClick(() => {
          const index = rowInputs.findIndex((inputs) => inputs.source === sourceInput);
          if (index >= 0) rowInputs.splice(index, 1);
          row.remove();
        });
      remove.buttonEl.addClass("team-core-author-display-remove");
      rowInputs.push({ source: sourceInput, display: displayInput });
    };
    for (const [source, display] of Object.entries(this.mappings)) addRow(source, display);
    new ButtonComponent(this.contentEl.createDiv("team-core-author-display-add"))
      .setIcon("plus")
      .setButtonText("新增映射")
      .onClick(() => {
        addRow();
        rowInputs[rowInputs.length - 1]?.source.focus();
      });
    const error = this.contentEl.createEl("p", { cls: "team-core-author-display-error" });
    const actions = this.contentEl.createDiv("team-core-author-display-actions");
    const cancel = new ButtonComponent(actions).setButtonText("取消").onClick(() => this.close());
    const save = new ButtonComponent(actions).setButtonText("保存显示名称").setCta().onClick(async () => {
      let mappings: AuthorDisplayMappings;
      try {
        mappings = parseAuthorDisplayMappings(rowInputs.map(({ source, display }) => `${source.value}=${display.value}`).join("\n"));
        error.empty();
      } catch (cause) {
        error.setText(cause instanceof Error ? cause.message : String(cause));
        rowInputs.find(({ source, display }) => !source.value.trim() || !display.value.trim())?.source.focus();
        return;
      }
      cancel.setDisabled(true);
      save.setDisabled(true);
      try {
        await this.onSave(mappings);
        this.close();
      } catch (cause) {
        error.setText(`保存失败：${cause instanceof Error ? cause.message : String(cause)}`);
        cancel.setDisabled(false);
        save.setDisabled(false);
      }
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class AgentsRulesModal extends Modal {
  constructor(
    app: App,
    private readonly initialContent: string,
    private readonly defaultContent: string,
    private readonly onSave: (content: string) => Promise<void>
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("team-core-diagnostics-modal");
    this.titleEl.setText("Agent 公共规范");
    this.contentEl.empty();
    this.contentEl.createEl("p", {
      text: `此规范保存在 ${AGENTS_RULES_PATH} 中，会随 Git 同步给全体团队成员。`,
      cls: "team-core-author-display-intro"
    });
    this.contentEl.createEl("p", {
      text: `插件会自动将此处内容写入本机 ${AGENTS_GUIDE_PATH} 的托管区块并防止被篡改；${AGENTS_GUIDE_PATH} 不进入 Git，成员可在托管区块下方自由维护个人规范。`,
      cls: "team-core-author-display-note"
    });
    const editor = this.contentEl.createEl("textarea", { cls: "team-core-diagnostics-text" });
    editor.value = this.initialContent;
    editor.setAttr("aria-label", "Agent 公共规范内容");
    editor.setAttr("spellcheck", "false");
    const error = this.contentEl.createEl("p", { cls: "team-core-author-display-error" });
    const actions = this.contentEl.createDiv("team-core-diagnostics-actions");
    const reset = new ButtonComponent(actions).setButtonText("恢复默认模板").onClick(() => {
      editor.value = this.defaultContent;
      error.empty();
      editor.focus();
    });
    const cancel = new ButtonComponent(actions).setButtonText("取消").onClick(() => this.close());
    const save = new ButtonComponent(actions).setButtonText("保存并更新 AGENTS.md").setCta().onClick(async () => {
      const next = editor.value.trim();
      if (!next) {
        error.setText("公共规范不能为空，如需重置请点击「恢复默认模板」。");
        editor.focus();
        return;
      }
      error.empty();
      reset.setDisabled(true);
      cancel.setDisabled(true);
      save.setDisabled(true);
      try {
        await this.onSave(editor.value);
        this.close();
      } catch (cause) {
        error.setText(`保存失败：${cause instanceof Error ? cause.message : String(cause)}`);
        reset.setDisabled(false);
        cancel.setDisabled(false);
        save.setDisabled(false);
      }
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

function consoleLogger() {
  return { debug: () => {}, warn: (message: string, details?: unknown) => console.warn(message, details), error: (message: string, details?: unknown) => console.error(message, details) };
}
