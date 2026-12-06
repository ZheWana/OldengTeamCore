import { ItemView, Notice, TFile, WorkspaceLeaf, setIcon } from "obsidian";
import type { LocalChangeCategory, LocalChangeItem, LocalChangeSnapshot } from "../types";
import { requestConfirmation } from "../confirm";
import { PRIVATE_FOLDER } from "../constants";
import { LOCAL_CHANGES_VIEW_TYPE } from "./shared";

export { LOCAL_CHANGES_VIEW_TYPE };

interface LocalChangeGroup {
  id: LocalChangeCategory;
  label: string;
  items: LocalChangeItem[];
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
