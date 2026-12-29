import { FuzzySuggestModal, MarkdownRenderer, Menu, Modal, Notice, Platform, Scope, TFile, TextFileView, WorkspaceLeaf, setIcon, setTooltip, type App, type FuzzyMatch } from "obsidian";
import { focusedLane, moveMobileCard } from "../mobile-board";
import { setBoardLayout, setBoardOpenMode } from "../kanban-settings";
import { PRIVATE_FOLDER } from "../constants";
import { linkedBookProgress, parseBookCard } from "../book-index";
import type { ReadingState } from "../reading-state";
import { isNativeSuggestOpen, mountNativeMarkdownEditor, type MountedNativeEditor } from "./native-editor";
import {
  archiveCompletedCards,
  createKanbanCard,
  deleteKanbanLane,
  moveKanbanCard,
  moveKanbanLane,
  parseKanbanMarkdown,
  serializeKanbanMarkdown,
  type KanbanBoard,
  type KanbanCard,
  type KanbanLane,
  type KanbanViewMode
} from "../kanban-parser";
import { isPrivatePath, normalizeVaultPath } from "../vault";
import { KANBAN_VIEW_TYPE } from "./shared";

export { KANBAN_VIEW_TYPE };

const LANE_ACCENTS = [
  "#f59e0b",
  "#3b82f6",
  "#10b981",
  "#8b5cf6",
  "#ec4899",
  "#06b6d4",
  "#f97316",
  "#ef4444"
] as const;

export interface KanbanViewCallbacks {
  noteText: (path:string,text:string)=>string;
  reading: ReadingState;
  onOpenAsMarkdown: (leaf: WorkspaceLeaf) => Promise<void>;
  onPullInbox: () => Promise<void>;
}

class NoteSuggestModal extends FuzzySuggestModal<TFile> {
  private readonly files: TFile[];

  constructor(app: App, private readonly onPick: (file: TFile) => void) {
    super(app);
    this.files = app.vault.getMarkdownFiles().sort((a, b) => b.stat.mtime - a.stat.mtime);
    this.setPlaceholder("搜索要关联的文章…");
  }

  getItems(): TFile[] {
    return this.files;
  }

  getItemText(file: TFile): string {
    return `${file.basename} ${file.path}`;
  }

  renderSuggestion(match: FuzzyMatch<TFile>, el: HTMLElement): void {
    const file = match.item;
    const row = el.createDiv({ cls: "team-core-tool-item" });
    row.createDiv({ text: file.basename, cls: "team-core-tool-title" });
    row.createDiv({ text: file.path, cls: "team-core-tool-desc" });
  }

  onChooseItem(file: TFile): void {
    this.onPick(file);
  }
}

function extractMarkdownWikiLinks(app: App, text: string, sourcePath: string): TFile[] {
  const re = /(!)?\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g;
  const results: TFile[] = [];
  const seen = new Set<string>();
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match[1] === "!") continue;
    const linkpath = match[2].trim();
    if (!linkpath) continue;
    const dest = app.metadataCache.getFirstLinkpathDest(linkpath, sourcePath);
    if (dest instanceof TFile && dest.extension.toLowerCase() === "md" && !seen.has(dest.path)) {
      seen.add(dest.path);
      results.push(dest);
    }
  }
  return results;
}

function formatShortMtime(mtime: number): string {
  const date = new Date(mtime);
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  if (sameDay) return `今天 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function countNoteStats(content: string): { totalTasks: number; doneTasks: number; chars: number } {
  const body = content.replace(/\r\n?/g, "\n").replace(/^---\n[\s\S]*?\n---(?:\n|$)/, "");
  let totalTasks = 0;
  let doneTasks = 0;
  for (const line of body.split("\n")) {
    const m = /^\s*[-*]\s+\[([ xX])\]\s+/.exec(line);
    if (!m) continue;
    totalTasks += 1;
    if (m[1].toLowerCase() === "x") doneTasks += 1;
  }
  const chars = body.replace(/\s+/g, "").length;
  return { totalTasks, doneTasks, chars };
}

class KanbanCardEditorModal extends Modal {
  private readonly initialText: string;
  private done: boolean;
  private selectedLaneIdx: number;
  private nativeEditor: MountedNativeEditor | null = null;
  private fallbackTextarea: HTMLTextAreaElement | null = null;

  constructor(
    app: App,
    private readonly options: {
      mode: "create" | "edit";
      sourceFile: TFile | null;
      lanes: readonly KanbanLane[];
      laneIdx: number;
      rawText: string;
      done: boolean;
      onSave: (nextText: string, nextDone: boolean, nextLaneIdx: number) => void;
      onClose?: () => void;
    }
  ) {
    super(app);
    this.initialText = options.rawText.replace(/<br\s*\/?>/gi, "\n");
    this.done = options.done;
    this.selectedLaneIdx = options.laneIdx;
  }

  private getCurrentValue(): string {
    if (this.nativeEditor) {
      return this.nativeEditor.getValue().trim();
    }
    return (this.fallbackTextarea?.value ?? "").trim();
  }

  private insertTextAtCursor(text: string): void {
    if (this.nativeEditor?.editor) {
      this.nativeEditor.editor.replaceSelection(text);
      this.nativeEditor.editor.focus();
      return;
    }
    if (this.fallbackTextarea) {
      const ta = this.fallbackTextarea;
      const cursor = ta.selectionStart ?? ta.value.length;
      const before = ta.value.slice(0, cursor);
      const after = ta.value.slice(cursor);
      ta.value = `${before}${text}${after}`;
      const pos = before.length + text.length;
      ta.setSelectionRange(pos, pos);
      ta.focus();
    }
  }

  onOpen(): void {
    const { modalEl, contentEl } = this;
    modalEl.addClass("team-core-kanban-card-modal");
    contentEl.empty();

    const header = contentEl.createDiv({ cls: "team-core-kanban-modal-header" });
    header.createEl("h3", { text: this.options.mode === "create" ? "新建卡片" : "编辑卡片" });

    const controls = header.createDiv({ cls: "team-core-kanban-modal-controls" });
    const laneSelect = controls.createEl("select", { cls: "dropdown" });
    this.options.lanes.forEach((lane, idx) => {
      laneSelect.createEl("option", { value: String(idx), text: lane.title });
    });
    laneSelect.value = String(this.selectedLaneIdx);
    laneSelect.addEventListener("change", () => {
      this.selectedLaneIdx = Number(laneSelect.value);
    });

    const doneLabel = controls.createEl("label", { cls: "team-core-kanban-modal-done" });
    const doneCb = doneLabel.createEl("input", { type: "checkbox", cls: "task-list-item-checkbox" });
    doneCb.checked = this.done;
    doneCb.addEventListener("change", () => { this.done = doneCb.checked; });
    doneLabel.createSpan({ text: "已完成" });

    const submit = () => {
      const next = this.getCurrentValue();
      if (!next) {
        new Notice("卡片内容不能为空");
        return;
      }
      this.close();
      this.options.onSave(next, this.done, this.selectedLaneIdx);
    };

    const editorHost = contentEl.createDiv({ cls: "team-core-kanban-native-editor markdown-source-view mod-cm6 is-live-preview" });
    const mounted = mountNativeMarkdownEditor(this.app, editorHost, {
      initialValue: this.initialText,
      sourceFile: this.options.sourceFile
    });

    if (mounted) {
      this.nativeEditor = mounted;

      editorHost.addEventListener("keydown", (event) => {
        if (isNativeSuggestOpen()) return;
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          submit();
        }
      }, true);

      window.requestAnimationFrame(() => {
        const ed = mounted.editor;
        if (ed) {
          const lastLine = Math.max(0, ed.lineCount() - 1);
          ed.setCursor({ line: lastLine, ch: ed.getLine(lastLine).length });
        }
        mounted.focus();
      });
    } else {
      const textarea = editorHost.createEl("textarea", {
        cls: "team-core-kanban-modal-textarea",
        placeholder: "输入卡片内容…"
      });
      textarea.value = this.initialText;
      this.fallbackTextarea = textarea;
      textarea.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          submit();
        }
      });
      window.setTimeout(() => textarea.focus(), 15);
    }

    const footer = contentEl.createDiv({ cls: "team-core-kanban-modal-footer" });
    footer.createSpan({
      cls: "team-core-kanban-modal-hint",
      text: "原生 Obsidian 编辑器 · Enter 保存 · Shift+Enter 换行"
    });

    const actions = footer.createDiv({ cls: "team-core-kanban-editor-actions" });
    const linkBtn = actions.createEl("button", { text: "关联文章" });
    linkBtn.type = "button";
    linkBtn.addEventListener("click", () => {
      new NoteSuggestModal(this.app, (picked) => {
        const linkTarget = picked.path.replace(/\.md$/i, "");
        this.insertTextAtCursor(`[[${linkTarget}|${picked.basename}]]`);
      }).open();
    });

    const cancelBtn = actions.createEl("button", { text: "取消" });
    const saveBtn = actions.createEl("button", { text: "保存", cls: "mod-cta" });
    cancelBtn.addEventListener("click", () => this.close());
    saveBtn.addEventListener("click", submit);
  }

  onClose(): void {
    if (this.nativeEditor) {
      this.nativeEditor.destroy();
      this.nativeEditor = null;
    }
    this.fallbackTextarea = null;
    this.options.onClose?.();
  }
}

class TextPromptModal extends Modal {
  private value: string;

  constructor(
    app: App,
    private readonly titleText: string,
    private readonly placeholderText: string,
    initialValue: string,
    private readonly onSubmit: (value: string) => void
  ) {
    super(app);
    this.value = initialValue;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h3", { text: this.titleText });
    const input = contentEl.createEl("input", {
      type: "text",
      placeholder: this.placeholderText,
      cls: "team-core-kanban-prompt-input"
    });
    input.value = this.value;
    const actions = contentEl.createDiv({ cls: "team-core-kanban-prompt-actions" });
    const cancelBtn = actions.createEl("button", { text: "取消" });
    const okBtn = actions.createEl("button", { text: "确定", cls: "mod-cta" });
    const commit = () => {
      const next = input.value.trim();
      if (!next) return;
      this.close();
      this.onSubmit(next);
    };
    cancelBtn.addEventListener("click", () => this.close());
    okBtn.addEventListener("click", commit);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        commit();
      }
    });
    window.setTimeout(() => {
      input.focus();
      input.select();
    }, 10);
  }
}

export class TeamCoreKanbanView extends TextFileView {
  private board: KanbanBoard = parseKanbanMarkdown("");
  private searchQuery = "";
  private selectedLane?: KanbanLane;
  private laneStorageKey(): string { return `team-core:kanban-focus:${this.file?.path ?? ""}`; }

  private laneIndex(): number {
    if (!Platform.isMobile || this.board.viewMode !== "board") return 0;
    const current = this.selectedLane ? this.board.lanes.indexOf(this.selectedLane) : -1;
    if (current >= 0) return current;
    const index = focusedLane(this.board.lanes, this.app.loadLocalStorage(this.laneStorageKey()));
    this.selectedLane = this.board.lanes[index];
    return index;
  }

  private rememberLane(lane: KanbanLane): void {
    this.selectedLane = lane;
    if (this.file) this.app.saveLocalStorage(this.laneStorageKey(), { title: lane.title, index: this.board.lanes.indexOf(lane) });
  }
  private activeTag = "";
  private dragSource: { laneIdx: number; cardIdx: number } | null = null;
  private cancelCardSort?: () => void;

  private bodyEl: HTMLElement | null = null;
  private tagBarEl: HTMLElement | null = null;
  private modeActionBtn: HTMLElement | null = null;

  constructor(leaf: WorkspaceLeaf, private readonly callbacks: KanbanViewCallbacks) {
    super(leaf);
  }

  getViewType(): string { return KANBAN_VIEW_TYPE; }
  getDisplayText(): string { return this.file?.basename ?? "看板"; }
  getIcon(): string { return "kanban"; }

  onload(): void {
    super.onload();
    this.modeActionBtn = this.addAction("layout-grid", "切换视图形态（看板 / 列表 / 表格）", (event) => {
      const menu = new Menu();
      const modes: Array<{ mode: KanbanViewMode; label: string; icon: string }> = [
        { mode: "board", label: "看板视图", icon: "columns-3" },
        { mode: "list", label: "列表视图", icon: "list" },
        { mode: "table", label: "表格视图", icon: "table" }
      ];
      for (const item of modes) {
        menu.addItem((mi) => mi
          .setTitle(item.label)
          .setIcon(item.icon)
          .setChecked(this.board.viewMode === item.mode)
          .onClick(() => {
            if (this.board.viewMode === item.mode) return;
            this.board.viewMode = item.mode;
            this.commitBoardChange();
          }));
      }
      menu.showAtMouseEvent(event);
    });
    this.addAction("file-text", "以 Markdown 原文打开", () => {
      void this.callbacks.onOpenAsMarkdown(this.leaf);
    });
    this.registerEvent(this.app.vault.on("modify", (changed) => {
      if (!(changed instanceof TFile) || changed.path === this.file?.path) return;
      const linked = this.board.lanes.some((lane) => lane.cards.some((card) => (
        extractMarkdownWikiLinks(this.app, card.rawText, this.file?.path ?? "").some((dest) => dest.path === changed.path)
      )));
      if (linked) this.renderBoard();
    }));
    this.scope = new Scope(this.app.scope);
    this.scope.register(["Mod"], "N", (event) => {
      if (document.querySelector(".modal-container")) return;
      if (!this.board.lanes.length) return;
      event.preventDefault();
      this.openCreateCardModal(this.laneIndex());
      return false;
    });
    this.registerDomEvent(window, "keydown", (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "n") return;
      if (this.app.workspace.getActiveViewOfType(TeamCoreKanbanView) !== this) return;
      if (document.querySelector(".modal-container")) return;
      if (!this.board.lanes.length) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      this.openCreateCardModal(this.laneIndex());
    }, true);
    this.buildShell();
    this.register(this.callbacks.reading.subscribe(() => this.refreshBookProgress()));
    this.registerEvent(this.app.metadataCache.on("changed", file => this.refreshBookProgress(file.path)));
    this.register(() => this.cancelCardSort?.());
  }

  private activeCardModals = 0;
  private pendingExternalData: string | null = null;

  getViewData(): string {
    return this.data;
  }

  async openAsMarkdown():Promise<void> {
    this.data = setBoardOpenMode(this.data,"markdown");
    await this.save();
  }

  setViewData(data: string, clear: boolean): void {
    if (clear) {
      this.activeTag = "";
      this.pendingExternalData = null;
    } else if (this.activeCardModals > 0) {
      this.pendingExternalData = data;
      return;
    }
    this.data = data;
    this.board = parseKanbanMarkdown(data);
    this.updateModeActionIcon();
    this.renderBoard();
  }

  clear(): void {
    this.cancelCardSort?.();
    this.board = parseKanbanMarkdown("");
  }

  private commitBoardChange(layoutOnly = false): void {
    if (Platform.isMobile && this.selectedLane && this.board.lanes.includes(this.selectedLane)) this.rememberLane(this.selectedLane);
    try {
      this.data = layoutOnly ? setBoardLayout(this.data,this.board) : serializeKanbanMarkdown(this.board);
      this.requestSave();
    } catch {
      this.board = parseKanbanMarkdown(this.data);
      new Notice("未保存本次修改，请打开 Markdown 原文检查文末的看板设置。");
    }
    this.updateModeActionIcon();
    this.renderBoard();
  }

  private updateModeActionIcon(): void {
    if (!this.modeActionBtn) return;
    const icon = this.board.viewMode === "list" ? "list" : this.board.viewMode === "table" ? "table" : "columns-3";
    setIcon(this.modeActionBtn, icon);
  }

  private buildShell(): void {
    const container = this.contentEl;
    container.empty();
    container.addClass("team-core-kanban-view");
    container.toggleClass("tc-phone-board", Platform.isMobile);

    const toolbar = container.createDiv({ cls: "team-core-kanban-toolbar" });
    const left = toolbar.createDiv({ cls: "team-core-kanban-toolbar-left" });

    const searchWrap = left.createDiv({ cls: "team-core-kanban-search-wrap" });
    const searchIcon = searchWrap.createSpan({ cls: "team-core-kanban-search-icon" });
    setIcon(searchIcon, "search");
    const searchInput = searchWrap.createEl("input", {
      type: "search",
      placeholder: "筛选卡片或标签…",
      cls: "team-core-kanban-search"
    });
    searchInput.addEventListener("input", () => {
      this.searchQuery = searchInput.value.trim().toLowerCase();
      this.renderBoard();
    });

    this.tagBarEl = (Platform.isMobile ? container : left).createDiv({ cls: "team-core-kanban-tag-bar" });

    const right = toolbar.createDiv({ cls: "team-core-kanban-toolbar-right" });
    this.addToolbarButton(right, "inbox", "拉取灵感", () => {
      void this.callbacks.onPullInbox();
    });
    this.addToolbarButton(right, "plus", "新建列", () => {
      new TextPromptModal(this.app, "新建看板列", "输入列名称，例如：待办", "", (title) => {
        this.board.lanes.push({ id: `lane-${Date.now()}`, title, collapsed: false, cards: [] });
        if (Platform.isMobile) this.rememberLane(this.board.lanes[this.board.lanes.length - 1]);
        this.commitBoardChange();
      }).open();
    });
    this.addToolbarButton(right, "archive", "归档已完成", () => {
      const count = archiveCompletedCards(this.board);
      if (!count) {
        new Notice("当前没有已勾选完成的卡片");
        return;
      }
      this.commitBoardChange();
      new Notice(`已归档 ${count} 张已完成卡片`);
    });

    this.bodyEl = container.createDiv({ cls: "team-core-kanban-body" });
  }

  private addToolbarButton(parent: HTMLElement, icon: string, label: string, onClick: () => void): void {
    const btn = parent.createEl("button", { cls: "team-core-kanban-tool-btn" });
    btn.type = "button";
    const iconSpan = btn.createSpan({ cls: "team-core-kanban-tool-btn-icon" });
    setIcon(iconSpan, icon);
    if (Platform.isMobile) btn.setAttribute("aria-label", label);
    else btn.createSpan({ text: label });
    btn.addEventListener("click", onClick);
  }

  private matchesFilter(card: KanbanCard): boolean {
    if (this.activeTag && !card.tags.includes(this.activeTag)) return false;
    if (!this.searchQuery) return true;
    return card.rawText.toLowerCase().includes(this.searchQuery)
      || card.tags.some((t) => t.toLowerCase().includes(this.searchQuery));
  }

  private renderTagFilterBar(): void {
    if (!this.tagBarEl) return;
    this.tagBarEl.empty();
    const counts = new Map<string, number>();
    for (const lane of this.board.lanes) {
      for (const card of lane.cards) {
        for (const tag of card.tags) {
          counts.set(tag, (counts.get(tag) ?? 0) + 1);
        }
      }
    }
    if (Platform.isMobile && !counts.has(this.activeTag)) this.activeTag = "";
    if (!counts.size) return;
    const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
    for (const [tag, count] of sorted) {
      const pill = this.tagBarEl.createEl("button", {
        cls: `team-core-kanban-filter-pill${this.activeTag === tag ? " is-active" : ""}`,
        text: `#${tag} ${count}`
      });
      pill.type = "button";
      pill.addEventListener("click", () => {
        this.activeTag = this.activeTag === tag ? "" : tag;
        this.renderBoard();
      });
    }
  }

  private renderBoard(): void {
    this.cancelCardSort?.();
    if (!this.bodyEl) return;
    this.dragSource = null;
    this.renderTagFilterBar();
    this.bodyEl.empty();
    this.bodyEl.removeClass("mode-board", "mode-list", "mode-table");
    this.bodyEl.addClass(`mode-${this.board.viewMode}`);

    if (!this.board.lanes.length) {
      const empty = this.bodyEl.createDiv({ cls: "team-core-kanban-empty" });
      empty.createDiv({ text: "当前看板还没有列" });
      const addBtn = empty.createEl("button", { text: "新建第一列", cls: "mod-cta" });
      addBtn.addEventListener("click", () => {
        this.board.lanes.push({ id: `lane-${Date.now()}`, title: "灵感", collapsed: false, cards: [] });
        this.commitBoardChange();
      });
      return;
    }

    if (this.board.viewMode === "table") {
      this.renderTableMode(this.bodyEl);
    } else {
      this.renderLanesMode(this.bodyEl);
    }
  }

  private renderPills(container: HTMLElement, index: number): void {
    const strip = container.createDiv({ cls: "tc-lane-pills", attr: { "aria-label": "切换看板列" } });
    this.board.lanes.forEach((lane, i) => {
      const button = strip.createEl("button", { cls: "tc-lane-pill", attr: { "aria-pressed": String(i === index), "aria-label": lane.title } });
      button.style.setProperty("--lane-accent", lane.color ?? LANE_ACCENTS[i % LANE_ACCENTS.length]);
      button.createSpan({ cls: "team-core-kanban-lane-dot" });
      button.createSpan({ cls: "tc-lane-label", text: lane.title });
      button.createSpan({ cls: "tc-lane-total", text: String(lane.cards.filter(card => this.matchesFilter(card)).length) });
      button.onclick = () => {
        if (i === index) return;
        this.rememberLane(lane);
        this.renderBoard();
      };
      if (i === index) window.requestAnimationFrame(() => {
        if (button.isConnected) strip.scrollLeft = button.offsetLeft - (strip.clientWidth - button.offsetWidth) / 2;
      });
    });
  }

  private renderLanesMode(container: HTMLElement): void {
    const single = Platform.isMobile && this.board.viewMode === "board";
    const selected = this.laneIndex();
    if (single) this.renderPills(container, selected);
    const track = container.createDiv({ cls: "team-core-kanban-lanes" });
    const isBoard = this.board.viewMode === "board";
    this.board.lanes.forEach((lane, laneIdx) => {
      if (single && laneIdx !== selected) return;
      const accent = lane.color ?? LANE_ACCENTS[laneIdx % LANE_ACCENTS.length];
      const collapsed = !single && lane.collapsed;
      const laneEl = track.createDiv({ cls: `team-core-kanban-lane${collapsed ? " is-collapsed" : ""}${lane.width && !collapsed && !single ? " has-custom-width" : ""}` });
      laneEl.style.setProperty("--lane-accent", accent);
      if (!single && lane.width && !lane.collapsed && this.board.viewMode === "board") {
        laneEl.style.setProperty("--lane-width", `${lane.width}px`);
      }

      const header = laneEl.createDiv({ cls: "team-core-kanban-lane-header" });
      const titleGroup = header.createDiv({ cls: "team-core-kanban-lane-title-group" });
      const collapseBtn = titleGroup.createEl("button", { cls: "clickable-icon team-core-kanban-collapse-btn" });
      collapseBtn.type = "button";
      setIcon(collapseBtn, lane.collapsed ? "chevron-right" : "chevron-down");
      collapseBtn.addEventListener("click", () => {
        lane.collapsed = !lane.collapsed;
        this.commitBoardChange(true);
      });
      if (single) collapseBtn.remove();
      if (isBoard) this.addLaneColorPicker(titleGroup, laneEl, lane, accent);
      else titleGroup.createSpan({ cls: "team-core-kanban-lane-dot" });
      titleGroup.createSpan({ cls: "team-core-kanban-lane-title", text: lane.title });
      const visibleCards = lane.cards
        .map((card, cardIdx) => ({ card, cardIdx }))
        .filter(({ card }) => this.matchesFilter(card));
      titleGroup.createSpan({ cls: "team-core-kanban-lane-count", text: String(visibleCards.length) });

      const headerActions = header.createDiv({ cls: "team-core-kanban-lane-actions" });
      const quickAddBtn = headerActions.createEl("button", { cls: "clickable-icon" });
      quickAddBtn.type = "button";
      setIcon(quickAddBtn, "plus");
      setTooltip(quickAddBtn, "在此列添加卡片");
      quickAddBtn.addEventListener("click", () => {
        if (!single) lane.collapsed = false;
        this.openCreateCardModal(laneIdx);
      });

      const menuBtn = headerActions.createEl("button", { cls: "clickable-icon" });
      menuBtn.type = "button";
      setIcon(menuBtn, "more-horizontal");
      setTooltip(menuBtn, "列操作");
      menuBtn.addEventListener("click", (event) => this.openLaneMenu(event, lane, laneIdx));

      if (collapsed) return;

      const cardsWrap = laneEl.createDiv({ cls: "team-core-kanban-cards" });
      cardsWrap.dataset.laneIdx = String(laneIdx);
      if (!Platform.isMobile) this.bindLaneDropZone(cardsWrap, laneIdx, lane.cards.length);

      for (const { card, cardIdx } of visibleCards) {
        this.renderCard(cardsWrap, card, laneIdx, cardIdx);
      }

      const footerAdd = laneEl.createEl("button", { cls: "team-core-kanban-add-card-btn" });
      footerAdd.type = "button";
      const plusIcon = footerAdd.createSpan({ cls: "team-core-kanban-tool-btn-icon" });
      setIcon(plusIcon, "plus");
      footerAdd.createSpan({ text: Platform.isMobile ? "新建卡片" : "添加卡片" });
      footerAdd.addEventListener("click", () => {
        this.openCreateCardModal(laneIdx);
      });

      if (isBoard && !single) {
        const resizer = laneEl.createDiv({ cls: "team-core-kanban-lane-resizer" });
        setTooltip(resizer, "拖动调整列宽（双击恢复自适应）", { placement: "top" });
        this.bindLaneResizer(resizer, laneEl, lane);
      }
    });
    if (isBoard && !single && this.board.lanes.length > 1) this.bindLaneSorting(track);
  }

  private bindLaneSorting(track: HTMLElement): void {
    const laneEls = Array.from(track.children).filter((el): el is HTMLElement =>
      el.classList.contains("team-core-kanban-lane")
    );
    const scroller = track.parentElement ?? track;

    laneEls.forEach((laneEl, fromIdx) => {
      const header = laneEl.querySelector<HTMLElement>(".team-core-kanban-lane-header");
      if (!header) return;
      header.addClass("is-lane-sortable");

      header.addEventListener("pointerdown", (startEvent: PointerEvent) => {
        if (startEvent.button !== 0) return;
        if ((startEvent.target as HTMLElement | null)?.closest("button, input, a, .team-core-kanban-lane-resizer")) {
          return;
        }

        const win = laneEl.ownerDocument.defaultView ?? window;
        const startX = startEvent.clientX;
        const startY = startEvent.clientY;
        let dragging = false;
        let currentIdx = fromIdx;
        let startRect: DOMRect | null = null;
        let placeholder: HTMLElement | null = null;
        const siblings = laneEls.filter((el) => el !== laneEl);

        const movePlaceholderWithFlip = (targetIdx: number): void => {
          if (!placeholder || targetIdx === currentIdx) return;
          const before = new Map<HTMLElement, number>();
          for (const sib of siblings) {
            before.set(sib, sib.getBoundingClientRect().left);
          }

          const refNode = siblings[targetIdx] ?? null;
          if (refNode) track.insertBefore(placeholder, refNode);
          else track.appendChild(placeholder);
          currentIdx = targetIdx;

          for (const sib of siblings) {
            const oldLeft = before.get(sib);
            if (oldLeft === undefined) continue;
            const deltaX = oldLeft - sib.getBoundingClientRect().left;
            if (Math.abs(deltaX) < 1) continue;
            sib.removeClass("is-lane-flip-animating");
            sib.setCssProps({ transform: `translate3d(${deltaX}px, 0, 0)` });
          }
          void track.offsetWidth;
          for (const sib of siblings) {
            if (!sib.style.transform) continue;
            sib.addClass("is-lane-flip-animating");
            sib.setCssProps({ transform: "" });
          }
        };

        const cleanup = (commit: boolean): void => {
          win.removeEventListener("pointermove", onPointerMove);
          win.removeEventListener("pointerup", onPointerUp);
          win.removeEventListener("pointercancel", onPointerCancel);
          win.removeEventListener("keydown", onKeyDown);
          if (!dragging) return;

          laneEl.removeClass("is-lane-floating");
          laneEl.setCssProps({ left: "", top: "", width: "", height: "", transform: "" });
          for (const sib of siblings) {
            sib.removeClass("is-lane-flip-animating");
            sib.setCssProps({ transform: "" });
          }
          if (placeholder) {
            if (placeholder.parentElement === track) {
              track.insertBefore(laneEl, placeholder);
            }
            placeholder.remove();
            placeholder = null;
          }
          track.removeClass("is-lane-sorting");

          if (commit && currentIdx !== fromIdx && moveKanbanLane(this.board, fromIdx, currentIdx)) {
            this.commitBoardChange();
          }
        };

        const onPointerMove = (moveEvent: PointerEvent): void => {
          const dx = moveEvent.clientX - startX;
          const dy = moveEvent.clientY - startY;
          if (!dragging) {
            if (Math.hypot(dx, dy) < 6) return;
            dragging = true;
            startRect = laneEl.getBoundingClientRect();
            placeholder = createDiv({ cls: "team-core-kanban-lane-placeholder" });
            placeholder.setCssProps({
              "--ph-width": `${startRect.width}px`,
              "--ph-height": `${startRect.height}px`
            });
            track.insertBefore(placeholder, laneEl);
            track.addClass("is-lane-sorting");

            laneEl.addClass("is-lane-floating");
            // Mount onto body during drag so ancestor transform/contain rules in Obsidian
            // never shift `position: fixed` away from viewport coordinates.
            laneEl.ownerDocument.body.appendChild(laneEl);
            laneEl.setCssProps({
              left: `${startRect.left}px`,
              top: `${startRect.top}px`,
              width: `${startRect.width}px`,
              height: `${startRect.height}px`
            });
          }

          moveEvent.preventDefault();
          if (!startRect) return;
          laneEl.setCssProps({ transform: `translate3d(${dx}px, ${dy * 0.25}px, 0) rotate(1deg)` });

          // Gentle edge auto-scroll when dragging near left/right edges.
          const scrollerRect = scroller.getBoundingClientRect();
          if (moveEvent.clientX < scrollerRect.left + 48) {
            scroller.scrollLeft -= 14;
          } else if (moveEvent.clientX > scrollerRect.right - 48) {
            scroller.scrollLeft += 14;
          }

          const centerX = startRect.left + dx + startRect.width / 2;
          let targetIdx = siblings.length;
          for (let i = 0; i < siblings.length; i += 1) {
            const rect = siblings[i].getBoundingClientRect();
            if (centerX < rect.left + rect.width / 2) {
              targetIdx = i;
              break;
            }
          }
          movePlaceholderWithFlip(targetIdx);
        };

        const onPointerUp = () => cleanup(true);
        const onPointerCancel = () => cleanup(false);
        const onKeyDown = (keyEvent: KeyboardEvent) => {
          if (keyEvent.key === "Escape") cleanup(false);
        };

        win.addEventListener("pointermove", onPointerMove);
        win.addEventListener("pointerup", onPointerUp);
        win.addEventListener("pointercancel", onPointerCancel);
        win.addEventListener("keydown", onKeyDown);
      });
    });
  }

  private addLaneColorPicker(group: HTMLElement, laneEl: HTMLElement, lane: KanbanLane, accent: string): void {
    const button = group.createEl("button", {
      cls: "clickable-icon team-core-kanban-color-button",
      attr: { type: "button", "aria-label": `设置列颜色：${lane.title}` }
    });
    button.createSpan({ cls: "team-core-kanban-lane-dot" });
    setTooltip(button, "设置列颜色");
    // Older Android WebViews render unsupported popovers inline, even when closed.
    const dialog = Platform.isMobile ? new Modal(this.app) : null;
    const picker = dialog ? dialog.contentEl : laneEl.createDiv({
      cls: "team-core-kanban-color-picker",
      attr: { popover: "auto", role: "group", "aria-label": "列颜色" }
    });
    const stripe = laneEl.createEl("button", { cls: "team-core-kanban-color-stripe", attr: { type: "button", "aria-label": `调整色带：${lane.title}` } });
    if (dialog) {
      dialog.setTitle("设置列颜色");
      button.onclick = stripe.onclick = () => dialog.open();
    } else {
      button.popoverTargetElement = picker;
      stripe.popoverTargetElement = picker;
    }
    setTooltip(stripe, "设置列颜色");
    const selectColor = (color?: string) => {
      if (dialog) dialog.close();
      else picker.hidePopover();
      if (lane.color === color) return;
      lane.color = color;
      this.commitBoardChange(true);
    };
    const swatches = picker.createDiv({ cls: "team-core-kanban-swatches" });
    for (const color of LANE_ACCENTS) {
      const swatch = swatches.createEl("button", {
        cls: "team-core-kanban-swatch",
        attr: { type: "button", "aria-label": color, "aria-pressed": String(color === accent.toLowerCase()) }
      });
      swatch.style.setProperty("--swatch-color", color);
      swatch.addEventListener("click", () => selectColor(color));
    }
    const actions = picker.createDiv({ cls: "team-core-kanban-color-actions" });
    const label = actions.createEl("label", { text: "自定义" });
    const input = label.createEl("input", { type: "color" });
    input.value = accent;
    input.addEventListener("input", () => laneEl.style.setProperty("--lane-accent", input.value));
    input.addEventListener("change", () => selectColor(input.value));
    const reset = actions.createEl("button", { text: "恢复默认", attr: { type: "button" } });
    reset.addEventListener("click", () => selectColor());
    if (dialog) {
      dialog.onClose = () => {
        input.value = accent;
        laneEl.style.setProperty("--lane-accent", accent);
      };
      return;
    }
    picker.addEventListener("beforetoggle", (event) => {
      if (event.newState === "closed") {
        input.value = accent;
        laneEl.style.setProperty("--lane-accent", accent);
        return;
      }
      const rect = button.getBoundingClientRect();
      picker.style.setProperty("--picker-x", `${rect.left}px`);
      picker.style.setProperty("--picker-y", `${rect.bottom + 6}px`);
    });
  }

  private bindLaneResizer(resizer: HTMLElement, laneEl: HTMLElement, lane: KanbanLane): void {
    resizer.addEventListener("dblclick", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (lane.width === undefined) return;
      lane.width = undefined;
      this.commitBoardChange(true);
    });

    resizer.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const startX = event.clientX;
      const startWidth = laneEl.getBoundingClientRect().width;
      let latestWidth = Math.round(startWidth);
      resizer.addClass("is-resizing");
      try { resizer.setPointerCapture(event.pointerId); } catch { /* ignore */ }

      const onMove = (moveEvent: PointerEvent) => {
        const delta = moveEvent.clientX - startX;
        latestWidth = Math.max(200, Math.min(960, Math.round(startWidth + delta)));
        laneEl.addClass("has-custom-width");
        laneEl.style.setProperty("--lane-width", `${latestWidth}px`);
      };

      const onEnd = (endEvent: PointerEvent) => {
        resizer.removeClass("is-resizing");
        resizer.removeEventListener("pointermove", onMove);
        resizer.removeEventListener("pointerup", onEnd);
        resizer.removeEventListener("pointercancel", onEnd);
        try {
          if (resizer.hasPointerCapture(endEvent.pointerId)) resizer.releasePointerCapture(endEvent.pointerId);
        } catch { /* ignore */ }
        if (endEvent.type !== "pointercancel" && Math.abs(latestWidth - startWidth) >= 2) {
          lane.width = latestWidth;
          this.commitBoardChange(true);
        } else this.renderBoard();
      };

      resizer.addEventListener("pointermove", onMove);
      resizer.addEventListener("pointerup", onEnd);
      resizer.addEventListener("pointercancel", onEnd);
    });
  }

  private openCreateCardModal(laneIdx: number): void {
    this.activeCardModals += 1;
    let saved = false;
    new KanbanCardEditorModal(this.app, {
      mode: "create",
      sourceFile: this.file,
      lanes: this.board.lanes,
      laneIdx,
      rawText: "",
      done: false,
      onSave: (nextText, nextDone, targetLaneIdx) => {
        saved = true;
        if (this.pendingExternalData !== null) {
          this.board = parseKanbanMarkdown(this.pendingExternalData);
          this.pendingExternalData = null;
        }
        const target = this.board.lanes[targetLaneIdx] ?? this.board.lanes[laneIdx];
        if (!target) return;
        target.cards.push(createKanbanCard(nextText, nextDone));
        this.commitBoardChange();
      },
      onClose: () => {
        this.activeCardModals = Math.max(0, this.activeCardModals - 1);
        if (!saved && this.activeCardModals === 0 && this.pendingExternalData !== null) {
          const deferred = this.pendingExternalData;
          this.pendingExternalData = null;
          this.setViewData(deferred, false);
        }
      }
    }).open();
  }

  private openEditCardModal(laneIdx: number, cardIdx: number): void {
    const card = this.board.lanes[laneIdx]?.cards[cardIdx];
    if (!card) return;
    const originalRaw = card.rawText;
    this.activeCardModals += 1;
    let saved = false;
    new KanbanCardEditorModal(this.app, {
      mode: "edit",
      sourceFile: this.file,
      lanes: this.board.lanes,
      laneIdx,
      rawText: card.rawText,
      done: card.done,
      onSave: (nextText, nextDone, targetLaneIdx) => {
        saved = true;
        if (this.pendingExternalData !== null) {
          this.board = parseKanbanMarkdown(this.pendingExternalData);
          this.pendingExternalData = null;
        }
        const updated = createKanbanCard(nextText, nextDone);
        const lane = this.board.lanes[laneIdx];
        const actualIdx = lane?.cards[cardIdx]?.rawText === originalRaw
          ? cardIdx
          : (lane?.cards.findIndex((c) => c.rawText === originalRaw) ?? -1);
        if (lane && actualIdx >= 0) {
          if (targetLaneIdx === laneIdx || !this.board.lanes[targetLaneIdx]) {
            lane.cards[actualIdx] = updated;
          } else {
            lane.cards.splice(actualIdx, 1);
            this.board.lanes[targetLaneIdx].cards.push(updated);
          }
        } else {
          const fallbackLane = this.board.lanes[targetLaneIdx] ?? this.board.lanes[0];
          fallbackLane?.cards.push(updated);
        }
        this.commitBoardChange();
      },
      onClose: () => {
        this.activeCardModals = Math.max(0, this.activeCardModals - 1);
        if (!saved && this.activeCardModals === 0 && this.pendingExternalData !== null) {
          const deferred = this.pendingExternalData;
          this.pendingExternalData = null;
          this.setViewData(deferred, false);
        }
      }
    }).open();
  }

  private startCardSort(start: PointerEvent, card: HTMLElement, fromLane: number, fromCard: number): void {
    if (start.button !== 0 || !start.isPrimary || this.cancelCardSort ||
      (start.target as Element).closest("a, button, input, .team-core-kanban-note-tracker, .team-core-kanban-tag")) return;
    const doc = card.ownerDocument;
    const win = doc.defaultView ?? window;
    const track = card.closest<HTMLElement>(".team-core-kanban-lanes");
    const scroller = track?.parentElement;
    const source = card.parentElement;
    if (!track || !scroller || !source || track.hasClass("is-lane-sorting")) return;

    const next = card.nextElementSibling;
    const lists = Array.from(track.querySelectorAll<HTMLElement>(".team-core-kanban-cards"));
    const controller = new AbortController();
    const options = { signal: controller.signal, capture: true };
    const animations = new Map<HTMLElement, Animation>();
    const slot = createDiv({ cls: "team-core-kanban-card-placeholder" });
    let frame = 0;
    let x = start.clientX;
    let y = start.clientY;

    const place = (list: HTMLElement): void => {
      // Measure layout positions, not the in-flight FLIP transforms.
      const localY = y - list.getBoundingClientRect().top + list.scrollTop;
      const cards = (parent: HTMLElement) => Array.from(parent.querySelectorAll<HTMLElement>(":scope > .team-core-kanban-card"));
      const siblings = cards(list);
      const before = siblings.find(el => localY < el.offsetTop + el.offsetHeight / 2) ?? null;
      const old = slot.parentElement;
      if (!old || (old === list && slot.nextElementSibling === before)) return;
      if (old !== list) siblings.push(...cards(old));
      const tops = siblings.map(el => el.getBoundingClientRect().top);
      for (const el of siblings) animations.get(el)?.cancel();
      list.insertBefore(slot, before);
      const deltas = siblings.map((el, i) => tops[i] - el.getBoundingClientRect().top);
      siblings.forEach((el, i) => {
        const delta = deltas[i];
        if (Math.abs(delta) < 1) return;
        animations.set(el, el.animate([{ transform: `translateY(${delta}px)` }, { transform: "translateY(0)" }],
          { duration: 200, easing: "cubic-bezier(0.2, 0, 0, 1)" }));
      });
    };

    const edgeSpeed = (p: number, low: number, high: number): number => {
      const edge = Math.min(44, (high - low) / 2);
      if (edge <= 0) return 0;
      const distance = Math.min(p - low, high - p);
      return distance >= edge ? 0 : Math.sign(p - (low + high) / 2) * Math.ceil(10 * (1 - Math.max(0, distance) / edge));
    };
    const update = (): void => {
      frame = 0;
      const bounds = scroller.getBoundingClientRect();
      const left = scroller.scrollLeft;
      const top = scroller.scrollTop;
      scroller.scrollLeft += edgeSpeed(x, bounds.left, bounds.right);
      const list = lists.find(el => {
        const r = el.parentElement!.getBoundingClientRect();
        return x >= r.left && x <= r.right && (this.board.viewMode === "board" || (y >= r.top && y <= r.bottom));
      });
      const previous = list?.scrollTop;
      if (list && list.scrollHeight > list.clientHeight) {
        const r = list.getBoundingClientRect();
        list.scrollTop += edgeSpeed(y, Math.max(r.top, bounds.top), Math.min(r.bottom, bounds.bottom));
      }
      if (previous === list?.scrollTop) scroller.scrollTop += edgeSpeed(y, bounds.top, bounds.bottom);
      if (list) place(list);
      if (left !== scroller.scrollLeft || top !== scroller.scrollTop || previous !== list?.scrollTop) {
        frame = win.requestAnimationFrame(update);
      }
    };

    const finish = (commit: boolean): void => {
      controller.abort();
      this.cancelCardSort = undefined;
      win.cancelAnimationFrame(frame);
      const destination = slot.parentElement;
      if (!destination) return;
      if (track.hasPointerCapture(start.pointerId)) track.releasePointerCapture(start.pointerId);
      for (const animation of animations.values()) animation.cancel();
      const toLane = Number(destination.dataset.laneIdx);
      const ref = slot.nextElementSibling as HTMLElement | null;
      // Filters hide some cards, so DOM child numbers are not Markdown indices.
      const changed = destination !== source || ref !== next;
      const offsets = lists.map(list => list.scrollTop);
      slot.remove();
      track.removeClass("is-card-sorting");
      card.removeClass("is-card-floating");
      card.setCssProps({ left: "", top: "", width: "", height: "", transform: "" });
      source.insertBefore(card, next);
      if (!commit || !changed) return;
      const gap = ref ? Number(ref.dataset.cardIdx) : this.board.lanes[toLane].cards.length;
      if (moveKanbanCard(this.board, fromLane, fromCard, toLane, gap)) {
        this.commitBoardChange();
        scroller.querySelectorAll<HTMLElement>(".team-core-kanban-cards").forEach((list, i) => { list.scrollTop = offsets[i]; });
      }
    };

    const cancel = () => finish(false);
    this.cancelCardSort = cancel;
    win.addEventListener("pointermove", event => {
      if (event.pointerId !== start.pointerId) return;
      x = event.clientX;
      y = event.clientY;
      const dx = x - start.clientX;
      const dy = y - start.clientY;
      if (!slot.parentElement) {
        if (Math.hypot(dx, dy) < 6) return;
        const r = card.getBoundingClientRect();
        slot.setCssProps({ "--ph-height": `${r.height}px` });
        track.addClass("is-card-sorting");
        source.insertBefore(slot, card);
        card.addClass("is-card-floating");
        doc.body.appendChild(card);
        card.setCssProps({ left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
        if (event.isTrusted) track.setPointerCapture(start.pointerId);
      }
      event.preventDefault();
      card.setCssProps({ transform: `translate3d(${dx}px, ${dy}px, 0)` });
      if (!frame) update();
    }, options);
    win.addEventListener("pointerup", event => {
      if (event.pointerId !== start.pointerId) return;
      if (frame) {
        win.cancelAnimationFrame(frame);
        update();
      }
      finish(true);
    }, options);
    win.addEventListener("pointercancel", event => { if (event.pointerId === start.pointerId) cancel(); }, options);
    win.addEventListener("blur", cancel, { signal: controller.signal });
    win.addEventListener("keydown", event => { if (event.key === "Escape") cancel(); }, options);
  }

  private renderCard(parent: HTMLElement, card: KanbanCard, laneIdx: number, cardIdx: number): void {
    const key = `${laneIdx}:${cardIdx}`;
    const cardEl = parent.createDiv({ cls: `team-core-kanban-card${card.done ? " is-done" : ""}` });
    cardEl.dataset.cardIdx = String(cardIdx);
    if (!Platform.isMobile) cardEl.addEventListener("pointerdown", event => this.startCardSort(event, cardEl, laneIdx, cardIdx));
    cardEl.addEventListener("dblclick", (event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("a, button, input, .team-core-kanban-note-tracker")) return;
      this.openEditCardModal(laneIdx, cardIdx);
    });

    cardEl.addEventListener("dragstart", (event) => {
      this.dragSource = { laneIdx, cardIdx };
      cardEl.addClass("is-dragging");
      event.dataTransfer?.setData("text/plain", key);
      if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
    });
    cardEl.addEventListener("dragend", () => {
      this.dragSource = null;
      cardEl.removeClass("is-dragging");
      this.clearDropIndicators();
    });
    cardEl.addEventListener("dragover", (event) => {
      if (!this.dragSource) return;
      event.preventDefault();
      event.stopPropagation();
      const rect = cardEl.getBoundingClientRect();
      const after = event.clientY > rect.top + rect.height / 2;
      this.clearDropIndicators();
      cardEl.addClass(after ? "drop-after" : "drop-before");
    });
    cardEl.addEventListener("drop", (event) => {
      if (!this.dragSource) return;
      event.preventDefault();
      event.stopPropagation();
      const rect = cardEl.getBoundingClientRect();
      const after = event.clientY > rect.top + rect.height / 2;
      const targetIdx = after ? cardIdx + 1 : cardIdx;
      const { laneIdx: fromLane, cardIdx: fromCard } = this.dragSource;
      this.dragSource = null;
      this.clearDropIndicators();
      if (moveKanbanCard(this.board, fromLane, fromCard, laneIdx, targetIdx)) {
        this.commitBoardChange();
      }
    });

    const mainRow = cardEl.createDiv({ cls: "team-core-kanban-card-main" });
    const checkbox = mainRow.createEl("input", { type: "checkbox", cls: "task-list-item-checkbox team-core-kanban-checkbox" });
    checkbox.checked = card.done;
    checkbox.addEventListener("change", () => {
      card.done = checkbox.checked;
      this.commitBoardChange();
    });

    const contentWrap = mainRow.createDiv({ cls: "team-core-kanban-card-content" });
    const mdHost = contentWrap.createDiv({ cls: "team-core-kanban-card-md markdown-rendered" });
    const sourcePath = this.file?.path ?? "";
    void MarkdownRenderer.render(this.app, card.bodyText, mdHost, sourcePath, this).then(() => {
      mdHost.querySelectorAll<HTMLAnchorElement>("a.internal-link").forEach((anchor) => {
        anchor.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          const href = anchor.getAttribute("data-href") ?? anchor.getAttribute("href") ?? "";
          if (href) {
            void this.app.workspace.openLinkText(href, sourcePath, event.ctrlKey || event.metaKey);
          }
        });
      });
    });

    if (card.tags.length || card.metaText) {
      const footer = contentWrap.createDiv({ cls: "team-core-kanban-card-footer" });
      if (card.tags.length) {
        const tagsWrap = footer.createDiv({ cls: "team-core-kanban-card-tags" });
        for (const tag of card.tags) {
          const chip = tagsWrap.createSpan({ cls: "team-core-kanban-tag", text: `#${tag}` });
          chip.addEventListener("click", (event) => {
            event.stopPropagation();
            this.activeTag = this.activeTag === tag ? "" : tag;
            this.renderBoard();
          });
        }
      }
      if (card.metaText) {
        const meta = footer.createSpan({ cls: "team-core-kanban-card-meta" });
        const clock = meta.createSpan({ cls: "team-core-kanban-card-meta-icon" });
        setIcon(clock, "clock");
        meta.createSpan({ text: card.metaText });
      }
    }

    this.renderLinkedNoteTracker(contentWrap, card, sourcePath);

    const actions = cardEl.createDiv({ cls: "team-core-kanban-card-actions" });
    const menu = Platform.isMobile ? new Menu() : null;
    const source = this.board.lanes[laneIdx];
    const action = (icon: string, title: string, run: () => void) => {
      if (!menu) { this.addCardAction(actions, icon, title, run); return; }
      menu.addItem(item => item.setTitle(title).setIcon(icon).onClick(() => {
        if (this.board.lanes[laneIdx]?.cards[cardIdx] === card) run();
      }));
    };
    action("pencil", "编辑卡片", () => {
      this.openEditCardModal(laneIdx, cardIdx);
    });
    if (menu) {
      const more = actions.createEl("button", { cls: "clickable-icon tc-card-more", attr: { "aria-label": "卡片操作" } });
      setIcon(more, "more-horizontal");
      more.onclick = event => menu.showAtMouseEvent(event);
      if (this.board.lanes.length > 1) action("move-right", "移动到列", () => {
        const picker = new Modal(this.app);
        picker.setTitle("移动到列");
        this.board.lanes.forEach((lane, i) => {
          if (lane === source) return;
          const row = picker.contentEl.createEl("button", { cls: "tc-move-target" });
          row.style.setProperty("--lane-accent", lane.color ?? LANE_ACCENTS[i % LANE_ACCENTS.length]);
          row.createSpan({ cls: "team-core-kanban-lane-dot" });
          row.createSpan({ text: lane.title });
          row.onclick = () => {
            picker.close();
            if (moveMobileCard(this.board, source, card, lane)) this.commitBoardChange();
            else new Notice("看板已更新，请重新选择卡片");
          };
        });
        picker.open();
      });
      for (const direction of [-1, 1]) {
        let index = cardIdx + direction;
        while (source.cards[index] && !this.matchesFilter(source.cards[index])) index += direction;
        const neighbor = source.cards[index];
        if (neighbor) action(direction < 0 ? "arrow-up" : "arrow-down", direction < 0 ? "上移" : "下移", () => {
          if (moveMobileCard(this.board, source, card, source, neighbor)) this.commitBoardChange();
        });
      }
    }
    action("link", "关联已有文章", () => {
      new NoteSuggestModal(this.app, (picked) => {
        this.linkNoteToCard(laneIdx, cardIdx, picked);
      }).open();
    });
    action("file-plus", "转为独立笔记", () => {
      void this.promoteCardToNote(laneIdx, cardIdx);
    });
    action("trash-2", "删除卡片", () => {
      this.board.lanes[laneIdx].cards.splice(cardIdx, 1);
      this.commitBoardChange();
    });
  }

  private refreshBookProgress(changed?: string): void {
    this.bodyEl?.querySelectorAll<HTMLElement>(".team-core-kanban-note-tracker").forEach(tracker => {
      const path = tracker.dataset.note;
      if (path && (!changed || changed === path)) this.bookProgress(tracker, path);
    });
  }

  private setProgress(tracker: HTMLElement, percent: number | undefined, label: string): void {
    const existing = tracker.querySelector<HTMLElement>(".team-core-kanban-progress-bar");
    if (percent === undefined) { existing?.remove(); return; }
    const bar = existing ?? tracker.createDiv({ cls: "team-core-kanban-progress-bar" });
    bar.setAttrs({ role: "progressbar", "aria-label": label, "aria-valuenow": String(percent) });
    const fill = bar.querySelector<HTMLElement>(".team-core-kanban-progress-fill") ?? bar.createDiv({ cls: "team-core-kanban-progress-fill" });
    fill.style.width = `${percent}%`;
    fill.toggleClass("is-complete", percent === 100);
  }

  private bookProgress(tracker: HTMLElement, path: string): void {
    const cache = this.app.metadataCache;
    const file = this.app.vault.getFileByPath(path);
    const card = file && parseBookCard(path, cache.getFileCache(file)?.frontmatter, (target, source) => cache.getFirstLinkpathDest(target, source)?.path);
    const stats = tracker.querySelector<HTMLElement>(".team-core-kanban-note-tracker-stats");
    if (!stats || (!card && !tracker.hasClass("is-book"))) return;
    tracker.toggleClass("is-book", !!card);
    const progress = linkedBookProgress(card ?? undefined, this.callbacks.reading);
    stats.toggleClass("tc-kanban-reading", !!progress);
    stats.setText(progress?.label ?? (card ? "书籍卡" : ""));
    this.setProgress(tracker, progress?.percent, "阅读进度");
  }

  private renderLinkedNoteTracker(container: HTMLElement, card: KanbanCard, sourcePath: string): void {
    const targets = extractMarkdownWikiLinks(this.app, card.rawText, sourcePath);
    if (!targets.length) return;

    const listWrap = container.createDiv({ cls: "team-core-kanban-note-trackers" });
    for (const target of targets) {
      const tracker = listWrap.createDiv({ cls: "team-core-kanban-note-tracker" });
      tracker.dataset.note = target.path;
      const topRow = tracker.createDiv({ cls: "team-core-kanban-note-tracker-row" });
      const iconSpan = topRow.createSpan({ cls: "team-core-kanban-note-tracker-icon" });
      setIcon(iconSpan, "file-text");
      topRow.createSpan({ cls: "team-core-kanban-note-tracker-title", text: target.basename });
      const statsSpan = topRow.createSpan({ cls: "team-core-kanban-note-tracker-stats", text: "…" });
      this.bookProgress(tracker, target.path);

      tracker.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        void this.app.workspace.openLinkText(target.path, sourcePath, event.ctrlKey || event.metaKey);
      });
      setTooltip(tracker, `${target.path}（点击打开追踪文章）`, { placement: "bottom" });

      void this.app.vault.cachedRead(target).then((content) => {
        if (this.app.metadataCache.getFileCache(target)?.frontmatter?.type === "book") return;
        const { totalTasks, doneTasks, chars } = countNoteStats(content);
        const timeText = formatShortMtime(target.stat.mtime);
        if (totalTasks > 0) {
          const pct = Math.round((doneTasks / totalTasks) * 100);
          statsSpan.setText(`${doneTasks}/${totalTasks} (${pct}%) · ${timeText}`);
          this.setProgress(tracker, pct, "任务进度");
        } else {
          statsSpan.setText(`${chars > 0 ? `${chars} 字` : "空白草稿"} · ${timeText}`);
        }
      });
    }
  }

  private linkNoteToCard(laneIdx: number, cardIdx: number, file: TFile): void {
    const card = this.board.lanes[laneIdx]?.cards[cardIdx];
    if (!card) return;
    const linkTarget = file.path.replace(/\.md$/i, "");
    const wikiLink = `[[${linkTarget}|${file.basename}]]`;
    const nextRaw = card.rawText.includes(linkTarget) || card.rawText.includes(`[[${file.basename}]]`)
      ? card.rawText
      : `${wikiLink} ${card.rawText}`.trim();
    this.board.lanes[laneIdx].cards[cardIdx] = createKanbanCard(nextRaw, card.done);
    this.commitBoardChange();
  }

  private addCardAction(parent: HTMLElement, icon: string, tooltip: string, onClick: () => void): void {
    const btn = parent.createEl("button", { cls: "clickable-icon team-core-kanban-card-action-btn" });
    btn.type = "button";
    setIcon(btn, icon);
    setTooltip(btn, tooltip, { placement: "top" });
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      onClick();
    });
  }

  private renderTableMode(container: HTMLElement): void {
    const wrap = container.createDiv({ cls: "team-core-kanban-table-wrap" });
    const table = wrap.createEl("table", { cls: "team-core-kanban-table" });
    const thead = table.createEl("thead");
    const headRow = thead.createEl("tr");
    for (const title of ["状态", "内容", "所属列", "标签", "时间 / 来源", "操作"]) {
      headRow.createEl("th", { text: title });
    }
    const tbody = table.createEl("tbody");

    this.board.lanes.forEach((lane, laneIdx) => {
      lane.cards.forEach((card, cardIdx) => {
        if (!this.matchesFilter(card)) return;
        const tr = tbody.createEl("tr", { cls: card.done ? "is-done" : "" });

        const tdDone = tr.createEl("td");
        const cb = tdDone.createEl("input", { type: "checkbox", cls: "task-list-item-checkbox" });
        cb.checked = card.done;
        cb.addEventListener("change", () => {
          card.done = cb.checked;
          this.commitBoardChange();
        });

        const tdBody = tr.createEl("td", { cls: "team-core-kanban-table-body" });
        void MarkdownRenderer.render(this.app, card.bodyText, tdBody, this.file?.path ?? "", this);

        const tdLane = tr.createEl("td");
        const select = tdLane.createEl("select", { cls: "dropdown" });
        this.board.lanes.forEach((candidate, targetLaneIdx) => {
          select.createEl("option", { value: String(targetLaneIdx), text: candidate.title });
        });
        select.value = String(laneIdx);
        select.addEventListener("change", () => {
          const targetLaneIdx = Number(select.value);
          if (targetLaneIdx !== laneIdx && moveKanbanCard(this.board, laneIdx, cardIdx, targetLaneIdx, this.board.lanes[targetLaneIdx].cards.length)) {
            this.commitBoardChange();
          }
        });

        const tdTags = tr.createEl("td");
        for (const tag of card.tags) {
          tdTags.createSpan({ cls: "team-core-kanban-tag", text: `#${tag}` });
        }

        tr.createEl("td", { cls: "team-core-kanban-table-meta", text: card.metaText || "—" });

        const tdActions = tr.createEl("td", { cls: "team-core-kanban-table-actions" });
        this.addCardAction(tdActions, "file-plus", "转为独立笔记", () => void this.promoteCardToNote(laneIdx, cardIdx));
        this.addCardAction(tdActions, "trash-2", "删除卡片", () => {
          this.board.lanes[laneIdx].cards.splice(cardIdx, 1);
          this.commitBoardChange();
        });
      });
    });
  }

  private bindLaneDropZone(el: HTMLElement, laneIdx: number, endCardIdx: number): void {
    el.addEventListener("dragover", (event) => {
      if (!this.dragSource) return;
      event.preventDefault();
      el.addClass("is-drop-target");
    });
    el.addEventListener("dragleave", () => {
      el.removeClass("is-drop-target");
    });
    el.addEventListener("drop", (event) => {
      if (!this.dragSource) return;
      event.preventDefault();
      el.removeClass("is-drop-target");
      const { laneIdx: fromLane, cardIdx: fromCard } = this.dragSource;
      this.dragSource = null;
      this.clearDropIndicators();
      if (moveKanbanCard(this.board, fromLane, fromCard, laneIdx, endCardIdx)) {
        this.commitBoardChange();
      }
    });
  }

  private clearDropIndicators(): void {
    this.bodyEl?.querySelectorAll(".drop-before, .drop-after, .is-drop-target").forEach((node) => {
      node.classList.remove("drop-before", "drop-after", "is-drop-target");
    });
  }

  private openLaneMenu(event: MouseEvent, lane: KanbanLane, laneIdx: number): void {
    const menu = new Menu();
    menu.addItem((mi) => mi.setTitle("重命名列").setIcon("pencil").onClick(() => {
      new TextPromptModal(this.app, "重命名看板列", "输入新名称", lane.title, (nextTitle) => {
        lane.title = nextTitle;
        this.commitBoardChange();
      }).open();
    }));
    if (laneIdx > 0) {
      menu.addItem((mi) => mi.setTitle("向左移动").setIcon("arrow-left").onClick(() => {
        if (moveKanbanLane(this.board, laneIdx, laneIdx - 1)) this.commitBoardChange();
      }));
    }
    if (laneIdx < this.board.lanes.length - 1) {
      menu.addItem((mi) => mi.setTitle("向右移动").setIcon("arrow-right").onClick(() => {
        if (moveKanbanLane(this.board, laneIdx, laneIdx + 1)) this.commitBoardChange();
      }));
    }
    if (lane.width !== undefined) {
      menu.addItem((mi) => mi.setTitle("恢复自适应列宽").setIcon("maximize-2").onClick(() => {
        lane.width = undefined;
        this.commitBoardChange(true);
      }));
    }
    menu.addSeparator();
    menu.addItem((mi) => mi.setTitle("删除此列").setIcon("trash-2").onClick(() => {
      if (deleteKanbanLane(this.board, laneIdx)) this.commitBoardChange();
    }));
    menu.showAtMouseEvent(event);
  }

  private async promoteCardToNote(laneIdx: number, cardIdx: number): Promise<void> {
    const card = this.board.lanes[laneIdx]?.cards[cardIdx];
    if (!card) return;
    const firstLine = card.bodyText.split("\n")[0].replace(/^>+\s*(\[![^\]]+\]\s*)?/, "").trim();
    const defaultTitle = firstLine.slice(0, 28).replace(/[\\/:*?"<>|]/g, "").trim() || `灵感笔记-${Date.now()}`;
    const baseFolder = this.file && isPrivatePath(this.file.path) ? PRIVATE_FOLDER : (this.file?.parent?.path ?? PRIVATE_FOLDER);

    new TextPromptModal(this.app, "从卡片新建独立笔记", "输入笔记标题", defaultTitle, (rawTitle) => {
      void (async () => {
        const safeTitle = rawTitle.replace(/[\\/:*?"<>|]/g, "").trim();
        if (!safeTitle) return;
        const targetPath = normalizeVaultPath(`${baseFolder ? `${baseFolder}/` : ""}${safeTitle}.md`);
        if (baseFolder && !(await this.app.vault.adapter.exists(baseFolder))) {
          await this.app.vault.createFolder(baseFolder).catch(() => undefined);
        }
        const existing = this.app.vault.getAbstractFileByPath(targetPath);
        if (!existing) {
          const tagsLine = card.tags.length ? `\n\n${card.tags.map((t) => `#${t}`).join(" ")}` : "";
          await this.app.vault.create(targetPath, this.callbacks.noteText(targetPath,`# ${safeTitle}\n\n${card.bodyText}${tagsLine}\n`));
        }
        const suffix = [
          card.tags.map((t) => `#${t}`).join(" "),
          card.metaText ? `· ${card.metaText}` : ""
        ].filter(Boolean).join(" ");
        const linkPath = targetPath.replace(/\.md$/i, "");
        const nextRaw = suffix ? `[[${linkPath}|${safeTitle}]] ${suffix}` : `[[${linkPath}|${safeTitle}]]`;
        this.board.lanes[laneIdx].cards[cardIdx] = createKanbanCard(nextRaw, card.done);
        this.commitBoardChange();
        new Notice(`已创建笔记：${targetPath}`);
        void this.app.workspace.openLinkText(targetPath, this.file?.path ?? "", true);
      })();
    }).open();
  }
}
