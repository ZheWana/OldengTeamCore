import { ItemView, Notice, TFile, WorkspaceLeaf, setIcon } from "obsidian";
import { GitRepository } from "../git";
import type { CommitChangeDetails, CommitDocumentChange, CommitSummary, TeamCoreSettings } from "../types";
import { createVaultAdapter } from "../vault";
import { listAuthorableMarkdownFiles } from "../file-authors";
import { AuthorDisplayService } from "../author-display";
import { COMMIT_HISTORY_VIEW_TYPE, consoleLogger, DASHBOARD_VIEW_TYPE } from "./shared";

export { COMMIT_HISTORY_VIEW_TYPE };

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
