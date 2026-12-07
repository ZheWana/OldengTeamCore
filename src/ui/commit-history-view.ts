import { ItemView, Notice, TFile, WorkspaceLeaf, setIcon, setTooltip } from "obsidian";
import { GitRepository } from "../git";
import type { CommitChangeDetails, CommitDocumentChange, CommitSummary, TeamCoreSettings } from "../types";
import { createVaultAdapter } from "../vault";
import { listAuthorableMarkdownFiles } from "../file-authors";
import { AuthorDisplayService } from "../author-display";
import { COMMIT_HISTORY_VIEW_TYPE, consoleLogger, DASHBOARD_VIEW_TYPE } from "./shared";

export { COMMIT_HISTORY_VIEW_TYPE };

type CommitChangeGroupId = "documents" | "attachments" | "settings" | "other";
type CommitCategoryFilter = "all" | CommitChangeGroupId;

interface CommitChangeItem {
  category: CommitChangeGroupId;
  badge: "A" | "M" | "D" | "S";
  badgeClass: "is-added" | "is-modified" | "is-deleted";
  badgeTitle: string;
  text: string;
  summary: string;
  location: string;
  documentPath?: string;
  muted?: boolean;
}

export class TeamCoreCommitHistoryView extends ItemView {
  private renderRevision = 0;
  private page = 0;
  private readonly pageSize = 15;
  private query = "";
  private hasLoadedOnce = false;

  private viewportEl: HTMLElement | null = null;
  private resultsEl: HTMLElement | null = null;
  private searchInputEl: HTMLInputElement | null = null;
  private datalistEl: HTMLDataListElement | null = null;
  private refreshBtnEl: HTMLButtonElement | null = null;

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

  async onOpen(): Promise<void> {
    this.ensureShell();
    await this.render();
  }

  private ensureShell(): void {
    if (this.resultsEl && this.viewportEl) return;
    const viewport = this.containerEl.children[1] as HTMLElement;
    viewport.empty();
    viewport.addClass("team-core-history-view");

    const shell = viewport.createDiv("team-core-lc-shell");
    const header = shell.createDiv("team-core-lc-header");
    const title = header.createDiv("team-core-lc-title-wrap");
    title.createEl("h2", { text: "提交历史" });
    title.createSpan({ text: "按文件筛选团队知识库的提交记录" });

    const headerActions = header.createDiv("team-core-ch-header-actions");
    const dashboardBtn = headerActions.createEl("button", { text: "团队看板", cls: "team-core-ch-dash-btn" });
    dashboardBtn.type = "button";
    dashboardBtn.addEventListener("click", () => void this.openDashboard());

    const refresh = headerActions.createEl("button", {
      cls: "clickable-icon team-core-lc-refresh",
      attr: { "aria-label": "刷新提交历史" }
    });
    setIcon(refresh, "refresh-cw");
    setTooltip(refresh, "刷新提交历史");
    refresh.addEventListener("click", () => void this.render());

    const searchRow = shell.createDiv("team-core-ch-search-row");
    const searchWrap = searchRow.createDiv("team-core-ch-search-wrap");
    const searchIcon = searchWrap.createSpan("team-core-ch-search-icon");
    setIcon(searchIcon, "search");
    const input = searchWrap.createEl("input", {
      type: "search",
      placeholder: "按文件路径或文件名筛选…",
      cls: "team-core-ch-search-input"
    });
    input.setAttr("list", "team-core-commit-history-file-list");
    const datalist = searchWrap.createEl("datalist", { attr: { id: "team-core-commit-history-file-list" } });

    const searchBtn = searchRow.createEl("button", { text: "筛选", cls: "team-core-ch-search-btn" });
    searchBtn.type = "button";
    const clearBtn = searchRow.createEl("button", { cls: "clickable-icon team-core-ch-clear-btn", attr: { "aria-label": "清除筛选" } });
    clearBtn.type = "button";
    setIcon(clearBtn, "x");
    setTooltip(clearBtn, "清除筛选");

    const submitSearch = () => {
      this.query = input.value.trim();
      this.page = 0;
      void this.render();
    };
    searchBtn.addEventListener("click", submitSearch);
    clearBtn.addEventListener("click", () => {
      input.value = "";
      this.query = "";
      this.page = 0;
      void this.render();
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") submitSearch();
    });

    this.viewportEl = viewport;
    this.searchInputEl = input;
    this.datalistEl = datalist;
    this.refreshBtnEl = refresh;
    this.resultsEl = shell.createDiv("team-core-ch-results");
  }

  async render(): Promise<void> {
    this.ensureShell();
    const viewport = this.viewportEl;
    const results = this.resultsEl;
    if (!viewport || !results) return;
    const renderRevision = ++this.renderRevision;

    const settings = this.getSettings();
    if (!settings.gitUrl) {
      results.empty();
      results.createDiv({ text: "请先在插件设置中导入团队配置。", cls: "team-core-lc-empty" });
      return;
    }

    const markdownFiles = listAuthorableMarkdownFiles(this.app.vault);
    if (this.datalistEl) {
      this.datalistEl.empty();
      for (const file of markdownFiles) {
        this.datalistEl.createEl("option", { attr: { value: file.path } });
      }
    }

    if (this.refreshBtnEl) {
      this.refreshBtnEl.disabled = true;
      this.refreshBtnEl.addClass("is-loading");
    }
    if (!this.hasLoadedOnce) {
      results.empty();
      results.createDiv({ text: "正在加载提交历史…", cls: "team-core-lc-empty" });
    }

    const prevScrollTop = viewport.scrollTop;
    const repo = new GitRepository(createVaultAdapter(this.app.vault.adapter), settings, consoleLogger(), this.app.vault.configDir);

    try {
      let filepath = this.query;
      if (this.query && !this.query.includes("/")) {
        const normalized = this.query.toLocaleLowerCase();
        const matches = markdownFiles.filter((file) => (
          file.basename.toLocaleLowerCase() === normalized || file.name.toLocaleLowerCase() === normalized
        ));
        if (matches.length > 1) throw new Error(`存在 ${matches.length} 个同名文件，请从候选项中选择完整路径`);
        if (matches.length === 1) {
          filepath = matches[0].path;
          this.query = filepath;
          if (this.searchInputEl) this.searchInputEl.value = filepath;
        }
      }

      const loaded = await repo.log(filepath || undefined, (this.page + 1) * this.pageSize + 1);
      const filtered = loaded.slice(this.page * this.pageSize, (this.page + 1) * this.pageSize);
      const hasNext = loaded.length > (this.page + 1) * this.pageSize;
      if (this.renderRevision !== renderRevision) return;

      this.hasLoadedOnce = true;
      results.empty();
      if (filepath) {
        results.createDiv({
          text: filtered.length ? `筛选：${filepath} · 第 ${this.page + 1} 页` : `筛选：${filepath} · 暂无提交记录`,
          cls: "team-core-ch-filter-status"
        });
      }
      this.renderCommitFeed(results, repo, filtered, hasNext);
      viewport.scrollTop = prevScrollTop;
    } catch (error) {
      if (this.renderRevision !== renderRevision) return;
      results.empty();
      results.createDiv({
        text: `查询失败：${error instanceof Error ? error.message : String(error)}`,
        cls: "team-core-lc-error"
      });
    } finally {
      if (this.renderRevision === renderRevision && this.refreshBtnEl) {
        this.refreshBtnEl.disabled = false;
        this.refreshBtnEl.removeClass("is-loading");
      }
    }
  }

  private async openDashboard(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(DASHBOARD_VIEW_TYPE)[0];
    const leaf = existing ?? this.app.workspace.getLeaf(true);
    await leaf.setViewState({ type: DASHBOARD_VIEW_TYPE, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }

  private renderCommitFeed(container: HTMLElement, repo: GitRepository, commits: CommitSummary[], hasNext: boolean): void {
    if (!commits.length) {
      container.createDiv({ text: "暂无提交历史", cls: "team-core-lc-empty" });
      return;
    }

    const card = container.createDiv("team-core-lc-card");
    const authorDisplay = this.getAuthorDisplay();

    commits.forEach((commit, index) => {
      const itemWrap = card.createDiv("team-core-ch-item");
      const row = itemWrap.createDiv("team-core-ch-row");
      const chevron = row.createSpan("team-core-ch-chevron");
      setIcon(chevron, "chevron-right");

      const main = row.createDiv("team-core-ch-main");
      const topLine = main.createDiv("team-core-ch-top");
      topLine.createSpan({ text: commit.message || "无提交说明", cls: "team-core-ch-msg" });
      if (this.page === 0 && index === 0) {
        topLine.createSpan({ text: "最新", cls: "team-core-ch-pill is-latest" });
      }
      if (commit.parents.length > 1) {
        topLine.createSpan({ text: "合并", cls: "team-core-ch-pill is-merge" });
      }

      const metaLine = main.createDiv("team-core-ch-meta");
      metaLine.createSpan({ text: authorDisplay.display(commit.author), cls: "team-core-ch-author" });
      metaLine.createSpan({ text: "·", cls: "team-core-ch-sep" });
      metaLine.createSpan({ text: this.formatTime(commit.timestamp), cls: "team-core-ch-time" });

      row.createSpan({ text: commit.shortOid, cls: "team-core-ch-oid" });

      let detailsEl: HTMLElement | null = null;
      let loading = false;
      row.addEventListener("click", () => {
        if (loading) return;
        if (detailsEl) {
          const nextHidden = !detailsEl.hasClass("is-hidden");
          detailsEl.toggleClass("is-hidden", nextHidden);
          itemWrap.toggleClass("is-expanded", !nextHidden);
          setIcon(chevron, nextHidden ? "chevron-right" : "chevron-down");
          return;
        }
        loading = true;
        itemWrap.addClass("is-expanded");
        setIcon(chevron, "chevron-down");
        detailsEl = itemWrap.createDiv("team-core-ch-details");
        detailsEl.createDiv({ text: "正在读取变更详情…", cls: "team-core-ch-details-loading" });

        void repo.commitChanges(commit.oid).then((changes) => {
          if (!detailsEl) return;
          detailsEl.empty();
          this.renderCommitDetails(detailsEl, changes);
        }).catch((error) => {
          if (!detailsEl) return;
          detailsEl.empty();
          detailsEl.createDiv({
            text: `无法读取更新内容：${error instanceof Error ? error.message : String(error)}`,
            cls: "team-core-lc-error"
          });
        }).finally(() => {
          loading = false;
        });
      });
    });

    if (this.page > 0 || hasNext) {
      const pager = container.createDiv("team-core-lc-pager");
      const first = pager.createEl("button", { text: "首页" });
      first.disabled = this.page === 0;
      first.addEventListener("click", () => { this.page = 0; void this.render(); });

      const prev = pager.createEl("button", { text: "上一页" });
      prev.disabled = this.page === 0;
      prev.addEventListener("click", () => { this.page -= 1; void this.render(); });

      pager.createSpan({ text: `第 ${this.page + 1} 页` });

      const next = pager.createEl("button", { text: "下一页" });
      next.disabled = !hasNext;
      next.addEventListener("click", () => { this.page += 1; void this.render(); });
    }
  }

  private renderCommitDetails(container: HTMLElement, changes: CommitChangeDetails): void {
    const allItems = this.collectChangeItems(changes);
    if (!allItems.length) {
      container.createDiv({ text: "本次提交没有记录到文件变更。", cls: "team-core-ch-details-loading" });
      return;
    }

    const categories: Array<{ id: CommitCategoryFilter; label: string; count: number }> = [
      { id: "all", label: "全部", count: allItems.length },
      { id: "documents", label: "文档", count: allItems.filter((i) => i.category === "documents").length },
      { id: "attachments", label: "附件", count: allItems.filter((i) => i.category === "attachments").length },
      { id: "settings", label: "设置", count: allItems.filter((i) => i.category === "settings").length },
      { id: "other", label: "其他", count: allItems.filter((i) => i.category === "other").length }
    ];

    let activeCat: CommitCategoryFilter = "all";
    const filterBar = container.createDiv("team-core-lc-filters team-core-ch-detail-filters");
    const listWrap = container.createDiv("team-core-ch-detail-list");

    const renderList = () => {
      filterBar.empty();
      for (const cat of categories) {
        if (cat.id !== "all" && cat.count === 0) continue;
        const btn = filterBar.createEl("button", {
          cls: `team-core-lc-filter${activeCat === cat.id ? " is-active" : ""}`
        });
        btn.type = "button";
        btn.createSpan({ text: cat.label });
        btn.createSpan({ text: String(cat.count), cls: "team-core-lc-chip-count" });
        btn.addEventListener("click", () => {
          activeCat = cat.id;
          renderList();
        });
      }

      listWrap.empty();
      const visible = activeCat === "all" ? allItems : allItems.filter((i) => i.category === activeCat);
      for (const item of visible) {
        const row = listWrap.createDiv("team-core-lc-row team-core-ch-detail-row");
        const badge = row.createSpan({ cls: `team-core-lc-badge ${item.badgeClass}`, text: item.badge });
        setTooltip(badge, item.badgeTitle);

        const main = row.createDiv("team-core-lc-row-main");
        if (item.documentPath) {
          const docPath = item.documentPath;
          const link = main.createEl("a", {
            text: item.text,
            cls: `team-core-lc-name is-link${item.muted ? " is-deleted" : ""}`,
            href: "#"
          });
          link.addEventListener("click", (event) => {
            event.preventDefault();
            void this.openChangedDocument(docPath);
          });
        } else {
          main.createSpan({ text: item.text, cls: `team-core-lc-name${item.muted ? " is-deleted" : ""}` });
        }
        if (item.location) {
          main.createSpan({ text: item.location, cls: "team-core-lc-path" });
        }

        row.createSpan({ text: item.summary, cls: "team-core-ch-detail-summary" });
      }
    };

    renderList();
  }

  private collectChangeItems(changes: CommitChangeDetails): CommitChangeItem[] {
    const items: CommitChangeItem[] = [];
    const docByPath = new Map(changes.documentChanges.map((c) => [c.path, c]));

    for (const change of changes.documentChanges) {
      const badge = change.status === "added" ? "A" : change.status === "deleted" ? "D" : "M";
      const badgeClass = change.status === "added" ? "is-added" : change.status === "deleted" ? "is-deleted" : "is-modified";
      const badgeTitle = change.status === "added" ? "新增文档" : change.status === "deleted" ? "删除文档" : "修改文档";
      items.push({
        category: "documents",
        badge,
        badgeClass,
        badgeTitle,
        text: this.documentLabel(change.path),
        summary: this.documentChangeSummary(change),
        location: this.documentLocation(change.path),
        documentPath: change.status === "deleted" ? undefined : change.path,
        muted: change.status === "deleted"
      });
    }

    for (const path of changes.attachmentDocumentPaths) {
      const isDeleted = docByPath.get(path)?.status === "deleted";
      items.push({
        category: "attachments",
        badge: "M",
        badgeClass: "is-modified",
        badgeTitle: "附件引用变更",
        text: `${this.documentLabel(path)}（附件）`,
        summary: "附件引用更新",
        location: this.documentLocation(path),
        documentPath: isDeleted ? undefined : path,
        muted: isDeleted
      });
    }

    for (const plugin of changes.pluginChanges) {
      items.push({
        category: "settings",
        badge: "S",
        badgeClass: "is-modified",
        badgeTitle: "公共插件变更",
        text: `${plugin.name} 插件设置`,
        summary: `${plugin.version ? `v${plugin.version} · ` : ""}${plugin.changedFileCount} 个文件`,
        location: "公共插件"
      });
    }
    if (changes.sharedPluginStateChanged) {
      items.push({ category: "settings", badge: "S", badgeClass: "is-modified", badgeTitle: "配置变更", text: "公共插件启用状态", summary: "团队共享启用状态调整", location: "公共插件" });
    }
    if (changes.sharedPluginRulesChanged) {
      items.push({ category: "settings", badge: "S", badgeClass: "is-modified", badgeTitle: "配置变更", text: "公共插件白名单规则", summary: "共享白名单调整", location: "同步配置" });
    }
    if (changes.fileAuthorsChanged) {
      items.push({ category: "settings", badge: "S", badgeClass: "is-modified", badgeTitle: "作者归属", text: "文件作者归属", summary: "作者记录调整", location: "同步配置" });
    }
    if (changes.hasUnassociatedAttachmentChanges) {
      items.push({ category: "other", badge: "M", badgeClass: "is-modified", badgeTitle: "附件变更", text: "未关联文档的附件变更", summary: "附件清单调整", location: "附件区", muted: true });
    }
    if (changes.hasOtherChanges) {
      items.push({ category: "other", badge: "M", badgeClass: "is-modified", badgeTitle: "元数据变更", text: "团队同步元数据", summary: "其他同步变更", location: "同步配置", muted: true });
    }

    return items;
  }

  private formatTime(timestamp: number): string {
    const d = new Date(timestamp);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  private documentChangeSummary(change: CommitDocumentChange): string {
    if (change.status === "added") return `+${change.currentLineCount ?? 0} 行`;
    if (change.status === "deleted") return `-${change.previousLineCount ?? 0} 行`;
    const previous = change.previousLineCount ?? 0;
    const current = change.currentLineCount ?? 0;
    const delta = current - previous;
    if (delta === 0) return `${current} 行`;
    return `${current} 行 (${delta > 0 ? "+" : ""}${delta})`;
  }

  private documentLocation(path: string): string {
    const parent = path.split("/").slice(0, -1).join("/");
    return parent || "";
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
