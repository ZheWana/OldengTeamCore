import { Component, FuzzySuggestModal, MarkdownRenderer, Menu, Modal, Notice, Scope, TFile, TextFileView, WorkspaceLeaf, setIcon, setTooltip, type App, type Editor, type FuzzyMatch } from "obsidian";
import { PRIVATE_FOLDER } from "../constants";
import {
  archiveCompletedCards,
  createKanbanCard,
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

interface NativeMarkdownEditorInstance extends Component {
  editor?: Editor;
  set(value: string): void;
  get(): string;
  cm?: { focus(): void };
}

type NativeMarkdownEditorCtor = new (
  app: App,
  containerEl: HTMLElement,
  owner: Record<string, unknown>
) => NativeMarkdownEditorInstance;

function resolveNativeMarkdownEditorCtor(app: App): NativeMarkdownEditorCtor | null {
  try {
    const registry = (app as unknown as {
      embedRegistry?: {
        embedByExtension?: {
          md?: (ctx: { app: App; containerEl: HTMLElement; state: Record<string, unknown> }, file: TFile | null, subpath: string) => {
            load(): void;
            unload(): void;
            editable?: boolean;
            showEditor?(): void;
            editMode?: object;
          };
        };
      };
    }).embedRegistry;
    const factory = registry?.embedByExtension?.md;
    if (typeof factory !== "function") return null;
    const md = factory({ app, containerEl: createDiv(), state: {} }, null, "");
    md.load();
    md.editable = true;
    md.showEditor?.();
    const editMode = md.editMode;
    const proto1 = editMode ? (Object.getPrototypeOf(editMode) as object | null) : null;
    const proto2 = proto1 ? (Object.getPrototypeOf(proto1) as { constructor?: unknown } | null) : null;
    const ctor = typeof proto2?.constructor === "function" ? (proto2.constructor as NativeMarkdownEditorCtor) : null;
    md.unload();
    return ctor;
  } catch {
    return null;
  }
}

function isNativeSuggestOpen(): boolean {
  const el = document.querySelector<HTMLElement>(".suggestion-container");
  if (!el) return false;
  return el.offsetParent !== null && el.getBoundingClientRect().height > 0;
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
  private nativeEditor: NativeMarkdownEditorInstance | null = null;
  private fallbackTextarea: HTMLTextAreaElement | null = null;
  private prevActiveEditor: unknown = null;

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
    }
  ) {
    super(app);
    this.initialText = options.rawText.replace(/<br\s*\/?>/gi, "\n");
    this.done = options.done;
    this.selectedLaneIdx = options.laneIdx;
  }

  private getCurrentValue(): string {
    if (this.nativeEditor) {
      return (this.nativeEditor.editor?.getValue() ?? this.nativeEditor.get() ?? "").trim();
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
    const NativeEditorCtor = resolveNativeMarkdownEditorCtor(this.app);

    if (NativeEditorCtor) {
      let instance: NativeMarkdownEditorInstance | null = null;
      const controller: Record<string, unknown> = {
        app: this.app,
        showSearch: () => {},
        toggleMode: () => {},
        onMarkdownScroll: () => {},
        getMode: () => "source",
        scroll: 0,
        editMode: null,
        get editor() { return instance?.editor; },
        get file() { return sourceFile; },
        get path() { return sourceFile?.path ?? ""; }
      };
      const sourceFile = this.options.sourceFile;
      instance = new NativeEditorCtor(this.app, editorHost, controller);
      controller.editMode = instance;
      instance.load();
      instance.set(this.initialText);
      this.nativeEditor = instance;

      const workspaceWithActive = this.app.workspace as unknown as { activeEditor?: unknown };
      this.prevActiveEditor = workspaceWithActive.activeEditor;
      workspaceWithActive.activeEditor = controller;

      editorHost.addEventListener("keydown", (event) => {
        if (isNativeSuggestOpen()) return;
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          submit();
        }
      }, true);

      window.setTimeout(() => {
        const ed = instance?.editor;
        if (ed) {
          ed.focus();
          const lastLine = Math.max(0, ed.lineCount() - 1);
          ed.setCursor({ line: lastLine, ch: ed.getLine(lastLine).length });
        } else {
          instance?.cm?.focus();
        }
      }, 20);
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
    const workspaceWithActive = this.app.workspace as unknown as { activeEditor?: unknown };
    if (this.nativeEditor) {
      workspaceWithActive.activeEditor = this.prevActiveEditor;
      this.nativeEditor.unload();
      this.nativeEditor = null;
    }
    this.fallbackTextarea = null;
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
  private activeTag = "";
  private dragSource: { laneIdx: number; cardIdx: number } | null = null;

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
      this.openCreateCardModal(0);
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
      this.openCreateCardModal(0);
    }, true);
    this.buildShell();
  }

  getViewData(): string {
    return serializeKanbanMarkdown(this.board);
  }

  setViewData(data: string, clear: boolean): void {
    if (clear) {
      this.activeTag = "";
    }
    this.board = parseKanbanMarkdown(data);
    this.updateModeActionIcon();
    this.renderBoard();
  }

  clear(): void {
    this.board = parseKanbanMarkdown("");
  }

  private commitBoardChange(): void {
    this.data = serializeKanbanMarkdown(this.board);
    this.requestSave();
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

    this.tagBarEl = left.createDiv({ cls: "team-core-kanban-tag-bar" });

    const right = toolbar.createDiv({ cls: "team-core-kanban-toolbar-right" });
    this.addToolbarButton(right, "inbox", "拉取灵感", () => {
      void this.callbacks.onPullInbox();
    });
    this.addToolbarButton(right, "plus", "新建列", () => {
      new TextPromptModal(this.app, "新建看板列", "输入列名称，例如：待办", "", (title) => {
        this.board.lanes.push({ id: `lane-${Date.now()}`, title, collapsed: false, cards: [] });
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
    btn.createSpan({ text: label });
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
    if (!this.bodyEl) return;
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

  private renderLanesMode(container: HTMLElement): void {
    const track = container.createDiv({ cls: "team-core-kanban-lanes" });
    this.board.lanes.forEach((lane, laneIdx) => {
      const accent = LANE_ACCENTS[laneIdx % LANE_ACCENTS.length];
      const laneEl = track.createDiv({ cls: `team-core-kanban-lane${lane.collapsed ? " is-collapsed" : ""}${lane.width && !lane.collapsed ? " has-custom-width" : ""}` });
      laneEl.style.setProperty("--lane-accent", accent);
      if (lane.width && !lane.collapsed && this.board.viewMode === "board") {
        laneEl.style.setProperty("--lane-width", `${lane.width}px`);
      }

      const header = laneEl.createDiv({ cls: "team-core-kanban-lane-header" });
      const titleGroup = header.createDiv({ cls: "team-core-kanban-lane-title-group" });
      const collapseBtn = titleGroup.createEl("button", { cls: "clickable-icon team-core-kanban-collapse-btn" });
      collapseBtn.type = "button";
      setIcon(collapseBtn, lane.collapsed ? "chevron-right" : "chevron-down");
      collapseBtn.addEventListener("click", () => {
        lane.collapsed = !lane.collapsed;
        this.commitBoardChange();
      });
      titleGroup.createSpan({ cls: "team-core-kanban-lane-dot" });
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
        lane.collapsed = false;
        this.openCreateCardModal(laneIdx);
      });

      const menuBtn = headerActions.createEl("button", { cls: "clickable-icon" });
      menuBtn.type = "button";
      setIcon(menuBtn, "more-horizontal");
      setTooltip(menuBtn, "列操作");
      menuBtn.addEventListener("click", (event) => this.openLaneMenu(event, lane, laneIdx));

      if (lane.collapsed) return;

      const cardsWrap = laneEl.createDiv({ cls: "team-core-kanban-cards" });
      this.bindLaneDropZone(cardsWrap, laneIdx, lane.cards.length);

      for (const { card, cardIdx } of visibleCards) {
        this.renderCard(cardsWrap, card, laneIdx, cardIdx);
      }

      const footerAdd = laneEl.createEl("button", { cls: "team-core-kanban-add-card-btn" });
      footerAdd.type = "button";
      const plusIcon = footerAdd.createSpan({ cls: "team-core-kanban-tool-btn-icon" });
      setIcon(plusIcon, "plus");
      footerAdd.createSpan({ text: "添加卡片" });
      footerAdd.addEventListener("click", () => {
        this.openCreateCardModal(laneIdx);
      });

      if (this.board.viewMode === "board") {
        const resizer = laneEl.createDiv({ cls: "team-core-kanban-lane-resizer" });
        setTooltip(resizer, "拖动调整列宽（双击恢复自适应）", { placement: "top" });
        this.bindLaneResizer(resizer, laneEl, lane);
      }
    });
  }

  private bindLaneResizer(resizer: HTMLElement, laneEl: HTMLElement, lane: KanbanLane): void {
    resizer.addEventListener("dblclick", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (lane.width === undefined) return;
      lane.width = undefined;
      this.commitBoardChange();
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
        if (Math.abs(latestWidth - startWidth) >= 2) {
          lane.width = latestWidth;
          this.commitBoardChange();
        }
      };

      resizer.addEventListener("pointermove", onMove);
      resizer.addEventListener("pointerup", onEnd);
      resizer.addEventListener("pointercancel", onEnd);
    });
  }

  private openCreateCardModal(laneIdx: number): void {
    new KanbanCardEditorModal(this.app, {
      mode: "create",
      sourceFile: this.file,
      lanes: this.board.lanes,
      laneIdx,
      rawText: "",
      done: false,
      onSave: (nextText, nextDone, targetLaneIdx) => {
        const target = this.board.lanes[targetLaneIdx] ?? this.board.lanes[laneIdx];
        if (!target) return;
        target.cards.push(createKanbanCard(nextText, nextDone));
        this.commitBoardChange();
      }
    }).open();
  }

  private openEditCardModal(laneIdx: number, cardIdx: number): void {
    const card = this.board.lanes[laneIdx]?.cards[cardIdx];
    if (!card) return;
    new KanbanCardEditorModal(this.app, {
      mode: "edit",
      sourceFile: this.file,
      lanes: this.board.lanes,
      laneIdx,
      rawText: card.rawText,
      done: card.done,
      onSave: (nextText, nextDone, targetLaneIdx) => {
        const updated = createKanbanCard(nextText, nextDone);
        if (targetLaneIdx === laneIdx || !this.board.lanes[targetLaneIdx]) {
          this.board.lanes[laneIdx].cards[cardIdx] = updated;
        } else {
          this.board.lanes[laneIdx].cards.splice(cardIdx, 1);
          this.board.lanes[targetLaneIdx].cards.push(updated);
        }
        this.commitBoardChange();
      }
    }).open();
  }

  private renderCard(parent: HTMLElement, card: KanbanCard, laneIdx: number, cardIdx: number): void {
    const key = `${laneIdx}:${cardIdx}`;
    const cardEl = parent.createDiv({ cls: `team-core-kanban-card${card.done ? " is-done" : ""}` });
    cardEl.draggable = true;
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
    this.addCardAction(actions, "pencil", "编辑卡片", () => {
      this.openEditCardModal(laneIdx, cardIdx);
    });
    this.addCardAction(actions, "link", "关联已有文章", () => {
      new NoteSuggestModal(this.app, (picked) => {
        this.linkNoteToCard(laneIdx, cardIdx, picked);
      }).open();
    });
    this.addCardAction(actions, "file-plus", "转为独立笔记", () => {
      void this.promoteCardToNote(laneIdx, cardIdx);
    });
    this.addCardAction(actions, "trash-2", "删除卡片", () => {
      this.board.lanes[laneIdx].cards.splice(cardIdx, 1);
      this.commitBoardChange();
    });
  }

  private renderLinkedNoteTracker(container: HTMLElement, card: KanbanCard, sourcePath: string): void {
    const targets = extractMarkdownWikiLinks(this.app, card.rawText, sourcePath);
    if (!targets.length) return;

    const listWrap = container.createDiv({ cls: "team-core-kanban-note-trackers" });
    for (const target of targets) {
      const tracker = listWrap.createDiv({ cls: "team-core-kanban-note-tracker" });
      const topRow = tracker.createDiv({ cls: "team-core-kanban-note-tracker-row" });
      const iconSpan = topRow.createSpan({ cls: "team-core-kanban-note-tracker-icon" });
      setIcon(iconSpan, "file-text");
      topRow.createSpan({ cls: "team-core-kanban-note-tracker-title", text: target.basename });
      const statsSpan = topRow.createSpan({ cls: "team-core-kanban-note-tracker-stats", text: "…" });

      tracker.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        void this.app.workspace.openLinkText(target.path, sourcePath, event.ctrlKey || event.metaKey);
      });
      setTooltip(tracker, `${target.path}（点击打开追踪文章）`, { placement: "bottom" });

      void this.app.vault.cachedRead(target).then((content) => {
        const { totalTasks, doneTasks, chars } = countNoteStats(content);
        const timeText = formatShortMtime(target.stat.mtime);
        if (totalTasks > 0) {
          const pct = Math.round((doneTasks / totalTasks) * 100);
          statsSpan.setText(`${doneTasks}/${totalTasks} (${pct}%) · ${timeText}`);
          const bar = tracker.createDiv({ cls: "team-core-kanban-progress-bar" });
          const fill = bar.createDiv({ cls: "team-core-kanban-progress-fill" });
          fill.style.width = `${pct}%`;
          if (pct === 100) fill.addClass("is-complete");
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
        this.commitBoardChange();
      }));
    }
    menu.addSeparator();
    menu.addItem((mi) => mi.setTitle("删除此列").setIcon("trash-2").onClick(() => {
      this.board.lanes.splice(laneIdx, 1);
      this.commitBoardChange();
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
          await this.app.vault.create(targetPath, `# ${safeTitle}\n\n${card.bodyText}${tagsLine}\n`);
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
