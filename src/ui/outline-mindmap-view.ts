import { Modal, Notice, Scope, TextFileView, TFile, WorkspaceLeaf, setIcon, type App } from "obsidian";
import {
  OUTLINE_ROOT_ID,
  applyHeadingEditorText,
  cloneOutlineDocument,
  composeHeadingEditorText,
  countOutlineStats,
  createOutlineNodeId,
  findOutlineNode,
  indentOutlineNode,
  insertOutlineChild,
  insertOutlineSiblingAfter,
  isOutlineDescendant,
  moveOutlineNode,
  moveOutlineNodeByOffset,
  outdentOutlineNode,
  parseOutlineMarkdown,
  removeOutlineNode,
  serializeOutlineMarkdown,
  type OutlineDocument,
  type OutlineNode
} from "../outline-mindmap-parser";
import {
  isNativeSuggestOpen,
  mountNativeMarkdownEditor,
  type MountedNativeEditor
} from "./native-editor";
import { isCurrentFileLoad } from "./outline-load-guard";

export const OUTLINE_MINDMAP_VIEW_TYPE = "team-core-outline-mindmap";

export interface OutlineMindmapCallbacks {
  savePastedImages(images: readonly File[], sourceFile: TFile): Promise<string[]>;
  onSwitchToMarkdown(leaf: WorkspaceLeaf, file: TFile): Promise<void>;
}

interface LayoutBox {
  id: string;
  node: OutlineNode | null; // null represents root
  depth: number;
  x: number;
  y: number;
  width: number;
  height: number;
  parentId: string | null;
}

type DropPosition = "before" | "after" | "inside";

class OutlineImageLightboxModal extends Modal {
  constructor(
    app: App,
    private readonly titleText: string,
    private readonly src: string,
    private readonly onClosed?: () => void
  ) {
    super(app);
  }

  onOpen(): void {
    const { modalEl, contentEl } = this;
    modalEl.addClass("team-core-om-lightbox-modal");
    contentEl.empty();
    contentEl.createEl("h3", { text: this.titleText, cls: "team-core-om-lightbox-title" });
    const img = contentEl.createEl("img", { cls: "team-core-om-lightbox-img" });
    img.src = this.src;
    img.alt = this.titleText;
  }

  onClose(): void {
    this.contentEl.empty();
    this.onClosed?.();
  }
}

class OutlineNodeNoteModal extends Modal {
  private nativeEditor: MountedNativeEditor | null = null;
  private fallbackTextarea: HTMLTextAreaElement | null = null;

  constructor(
    app: App,
    private readonly options: {
      heading: string;
      initialNote: string;
      sourceFile: TFile | null;
      onSave: (nextNote: string) => void;
    }
  ) {
    super(app);
  }

  private getCurrentValue(): string {
    if (this.nativeEditor) {
      return this.nativeEditor.getValue().trim();
    }
    return (this.fallbackTextarea?.value ?? "").trim();
  }

  onOpen(): void {
    const { modalEl, contentEl } = this;
    modalEl.addClass("team-core-om-note-modal");
    contentEl.empty();

    const header = contentEl.createDiv({ cls: "team-core-om-note-modal-header" });
    header.createEl("h3", { text: `节点备注 · ${this.options.heading}` });

    const submit = () => {
      const next = this.getCurrentValue();
      this.close();
      this.options.onSave(next);
    };

    const editorHost = contentEl.createDiv({
      cls: "team-core-om-note-editor markdown-source-view mod-cm6 is-live-preview"
    });
    const mounted = mountNativeMarkdownEditor(this.app, editorHost, {
      initialValue: this.options.initialNote,
      sourceFile: this.options.sourceFile
    });

    if (mounted) {
      this.nativeEditor = mounted;

      editorHost.addEventListener("keydown", (event) => {
        if (isNativeSuggestOpen()) return;
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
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
        cls: "team-core-om-note-textarea",
        placeholder: "输入该节点的备注或正文内容（支持完整 Markdown）…"
      });
      textarea.value = this.options.initialNote;
      this.fallbackTextarea = textarea;
      textarea.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
          event.preventDefault();
          submit();
        }
      });
      window.setTimeout(() => textarea.focus(), 15);
    }

    const footer = contentEl.createDiv({ cls: "team-core-om-note-modal-footer" });
    footer.createSpan({
      cls: "team-core-om-note-modal-hint",
      text: "原生 Obsidian 编辑器 · Enter 换行 · Ctrl+Enter 保存"
    });
    const actions = footer.createDiv({ cls: "team-core-om-note-modal-actions" });
    const cancelBtn = actions.createEl("button", { text: "取消" });
    cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => this.close());
    const saveBtn = actions.createEl("button", { text: "保存备注", cls: "mod-cta" });
    saveBtn.type = "button";
    saveBtn.addEventListener("click", submit);
  }

  onClose(): void {
    if (this.nativeEditor) {
      this.nativeEditor.destroy();
      this.nativeEditor = null;
    }
    this.contentEl.empty();
  }
}

export class OutlineMindmapView extends TextFileView {
  private doc: OutlineDocument = parseOutlineMarkdown("");
  private selectedId: string = OUTLINE_ROOT_ID;
  private editingId: string | null = null;
  private editingDraft: string | null = null;
  private editingCursor: { line: number; ch: number } | null = null;
  private activeInlineEditor: MountedNativeEditor | null = null;
  private activeInlineFallback: HTMLTextAreaElement | null = null;
  private collapsedIds = new Set<string>();
  private undoStack: OutlineDocument[] = [];
  private redoStack: OutlineDocument[] = [];
  private isWritingSelf = false;
  private hasFittedOnce = false;
  private exportLoadId = 0;

  // Viewport transform
  private tx = 48;
  private ty = 120;
  private scale = 1;

  // DOM references
  private toolbarEl: HTMLElement | null = null;
  private viewportEl: HTMLElement | null = null;
  private worldEl: HTMLElement | null = null;
  private edgesSvgEl: SVGSVGElement | null = null;
  private nodesLayerEl: HTMLElement | null = null;
  private zoomLabelEl: HTMLElement | null = null;
  private exportButton: HTMLButtonElement | null = null;
  private statsEl: HTMLElement | null = null;
  private hudEl: HTMLElement | null = null;
  private hudCollapsed = false;
  private imeSinkEl: HTMLTextAreaElement | null = null;
  private boxes = new Map<string, LayoutBox>();
  private nodeElements = new Map<string, HTMLElement>();

  // Pan state
  private isPanning = false;
  private panStartX = 0;
  private panStartY = 0;
  private panOrigTx = 0;
  private panOrigTy = 0;

  // Drag-and-drop state
  private dragCandidateId: string | null = null;
  private dragStartX = 0;
  private dragStartY = 0;
  private activeDragId: string | null = null;
  private dragGhostEl: HTMLElement | null = null;
  private dropTargetId: string | null = null;
  private dropPosition: DropPosition | null = null;

  private readonly onWindowPaste = (event: ClipboardEvent) => {
    if (this.app.workspace.getActiveViewOfType(OutlineMindmapView) !== this) return;
    if (this.editingId || this.isEditableFocused()) return;
    const files = Array.from(event.clipboardData?.files ?? []).filter((file) => file.type.toLowerCase().startsWith("image/"));
    if (!files.length) return;
    event.preventDefault();
    event.stopPropagation();
    void this.handlePastedImages(files);
  };

  private readonly onWindowPointerMove = (event: PointerEvent) => {
    if (this.isPanning) {
      this.tx = this.panOrigTx + (event.clientX - this.panStartX);
      this.ty = this.panOrigTy + (event.clientY - this.panStartY);
      this.applyTransform();
      return;
    }
    if (this.dragCandidateId) {
      const dx = event.clientX - this.dragStartX;
      const dy = event.clientY - this.dragStartY;
      if (!this.activeDragId && Math.hypot(dx, dy) >= 6) {
        this.beginDrag(this.dragCandidateId, event.clientX, event.clientY);
      }
      if (this.activeDragId) {
        this.updateDrag(event.clientX, event.clientY);
      }
    }
  };

  private readonly onWindowPointerUp = () => {
    if (this.isPanning) {
      this.isPanning = false;
      this.viewportEl?.removeClass("is-panning");
    }
    if (this.activeDragId) {
      this.finishDrag();
    }
    this.dragCandidateId = null;
  };

  constructor(leaf: WorkspaceLeaf, private readonly callbacks: OutlineMindmapCallbacks) {
    super(leaf);
  }

  getViewType(): string { return OUTLINE_MINDMAP_VIEW_TYPE; }

  getDisplayText(): string {
    return this.file ? `${this.file.basename} · 大纲导图` : "大纲导图撰文";
  }

  getIcon(): string { return "network"; }

  getViewData(): string {
    return serializeOutlineMarkdown(this.doc);
  }

  setViewData(data: string, clear: boolean): void {
    if (this.isWritingSelf && !clear) return;
    this.doc = parseOutlineMarkdown(data);
    if (clear) {
      this.selectedId = OUTLINE_ROOT_ID;
      this.editingId = null;
      this.collapsedIds.clear();
      this.undoStack = [];
      this.redoStack = [];
      this.hasFittedOnce = false;
    } else if (this.selectedId !== OUTLINE_ROOT_ID && !findOutlineNode(this.doc, this.selectedId)) {
      this.selectedId = OUTLINE_ROOT_ID;
    }
    this.renderAll();
    if (!this.hasFittedOnce) {
      this.hasFittedOnce = true;
      window.requestAnimationFrame(() => {
        this.fitToView();
        this.focusCanvas();
      });
    }
  }

  clear(): void {
    this.disableExport();
    this.doc = parseOutlineMarkdown("");
    this.selectedId = OUTLINE_ROOT_ID;
    this.editingId = null;
    this.collapsedIds.clear();
    this.undoStack = [];
    this.redoStack = [];
    this.renderAll();
    this.ensureSelectedVisible();
  }

  async onLoadFile(file: TFile): Promise<void> {
    this.disableExport();
    const loadId = this.exportLoadId;
    // Do not delegate this read to TextFileView.  Obsidian 1.15.1's base
    // implementation calls setViewData after its await without checking that
    // the view still owns the file it started reading.  A fast file switch or
    // close can therefore paint the old result into the new/empty view.
    const data = (file as TFile & { saving?: boolean }).saving
      ? await this.app.vault.cachedRead(file)
      : await this.app.vault.read(file);
    if (!isCurrentFileLoad(this.file, file, this.exportLoadId, loadId)) return;

    // Keep TextFileView's save bookkeeping in sync with the guarded read.
    // These fields are private implementation details in Obsidian's runtime;
    // the public API has no equivalent for initializing a loaded snapshot.
    const textView = this as unknown as {
      data: string;
      lastSavedData: string | null;
      dirty: boolean;
    };
    textView.data = data;
    textView.lastSavedData = data;
    textView.dirty = false;
    this.setViewData(data, true);
    if (this.exportButton && isCurrentFileLoad(this.file, file, this.exportLoadId, loadId)) {
      this.exportButton.disabled = false;
    }
  }

  async onUnloadFile(file: TFile): Promise<void> {
    this.disableExport();
    await super.onUnloadFile(file);
  }

  private disableExport(): void {
    this.exportLoadId += 1;
    if (this.exportButton) this.exportButton.disabled = true;
  }

  async onOpen(): Promise<void> {
    await super.onOpen();
    this.contentEl.empty();
    this.contentEl.addClass("team-core-om-view");

    this.setupScope();
    this.buildShell();
    window.addEventListener("paste", this.onWindowPaste, true);
    window.addEventListener("pointermove", this.onWindowPointerMove);
    window.addEventListener("pointerup", this.onWindowPointerUp);
  }

  async onClose(): Promise<void> {
    this.disableExport();
    this.exportButton = null;
    this.teardownInlineEditor();
    window.removeEventListener("paste", this.onWindowPaste, true);
    window.removeEventListener("pointermove", this.onWindowPointerMove);
    window.removeEventListener("pointerup", this.onWindowPointerUp);
    this.clearDragVisuals();
    await super.onClose();
  }

  private focusCanvas(): void {
    if (this.editingId) return;
    if (this.imeSinkEl) {
      this.positionImeSink();
      this.imeSinkEl.value = "";
      this.imeSinkEl.focus({ preventScroll: true });
    } else {
      this.viewportEl?.focus({ preventScroll: true });
    }
  }

  private positionImeSink(): void {
    const sink = this.imeSinkEl;
    if (!sink) return;
    const box = this.boxes.get(this.selectedId);
    if (!box) return;
    const left = Math.max(8, Math.round(box.x * this.scale + this.tx + 24));
    const top = Math.max(8, Math.round(box.y * this.scale + this.ty + 10));
    sink.style.left = `${left}px`;
    sink.style.top = `${top}px`;
  }

  private isEditableFocused(): boolean {
    const active = document.activeElement;
    if (!active || active === this.imeSinkEl) return false;
    const tag = active.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return true;
    return active.instanceOf(HTMLElement) && active.isContentEditable;
  }

  private setupScope(): void {
    this.scope = new Scope(this.app.scope);
    this.scope.register([], "Enter", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.addSiblingNode();
      return false;
    });
    this.scope.register(["Shift"], "Enter", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.startEditingBodyOfSelected();
      return false;
    });
    this.scope.register([], "Tab", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.addChildNode();
      return false;
    });
    this.scope.register([], "F2", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.startEditingSelected();
      return false;
    });
    this.scope.register([], "Delete", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.deleteSelectedNode();
      return false;
    });
    this.scope.register([], "Backspace", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.deleteSelectedNode();
      return false;
    });
    this.scope.register(["Mod"], "z", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.undo();
      return false;
    });
    this.scope.register(["Mod", "Shift"], "z", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.redo();
      return false;
    });
    this.scope.register(["Mod"], "y", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.redo();
      return false;
    });
    this.scope.register(["Mod"], "e", (evt) => {
      evt.preventDefault();
      if (this.editingId) this.finishInlineEdit(true);
      if (this.file) void this.callbacks.onSwitchToMarkdown(this.leaf, this.file);
      return false;
    });
    this.scope.register(["Alt"], "ArrowUp", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.moveSelectedByOffset(-1);
      return false;
    });
    this.scope.register(["Alt"], "ArrowDown", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.moveSelectedByOffset(1);
      return false;
    });
    this.scope.register(["Alt"], "ArrowRight", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.indentSelected();
      return false;
    });
    this.scope.register(["Alt"], "ArrowLeft", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.outdentSelected();
      return false;
    });
    this.scope.register([], " ", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.handleSpaceOnSelected();
      return false;
    });
    this.scope.register([], "/", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.toggleCollapseSelected();
      return false;
    });
    this.scope.register(["Mod"], "/", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.toggleCollapseSelected();
      return false;
    });
    this.scope.register([], "0", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.fitToView();
      return false;
    });
    this.scope.register(["Mod"], "0", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.fitToView();
      return false;
    });
    this.scope.register([], "=", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.zoomBy(1.15);
      return false;
    });
    this.scope.register([], "-", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.zoomBy(0.87);
      return false;
    });
    this.scope.register([], "ArrowUp", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.moveSelection("up");
      return false;
    });
    this.scope.register([], "ArrowDown", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.moveSelection("down");
      return false;
    });
    this.scope.register([], "ArrowLeft", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.moveSelection("left");
      return false;
    });
    this.scope.register([], "ArrowRight", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.moveSelection("right");
      return false;
    });
  }

  private buildShell(): void {
    const toolbar = this.contentEl.createDiv({ cls: "team-core-om-toolbar" });
    this.toolbarEl = toolbar;

    const leftGroup = toolbar.createDiv({ cls: "team-core-om-toolbar-group" });
    this.addToolbarButton(leftGroup, "plus", "同级 (Enter)", "在当前节点下方新建同级标题 (Enter)", () => this.addSiblingNode());
    this.addToolbarButton(leftGroup, "corner-down-right", "子级 (Tab)", "在当前标题下新建子标题 (Tab)", () => this.addChildNode());
    this.addToolbarButton(leftGroup, "file-text", "编辑 (Space)", "用原生编辑器编辑当前节点标题与正文 (Space / Shift+Enter)", () => this.handleSpaceOnSelected());
    this.addToolbarButton(leftGroup, "image-plus", "贴图", "可直接按 Ctrl+V 粘贴剪贴板截图，或点此选择本地图片", () => this.pickLocalImageFile());
    this.addToolbarButton(leftGroup, "undo-2", "", "撤销 (Ctrl+Z)", () => this.undo());
    this.addToolbarButton(leftGroup, "trash-2", "", "删除选中节点 (Delete)", () => this.deleteSelectedNode());

    const centerGroup = toolbar.createDiv({ cls: "team-core-om-toolbar-group team-core-om-toolbar-stats" });
    this.statsEl = centerGroup.createSpan({ cls: "team-core-om-stats-pill", text: "0 标题 · 0 图片" });

    const rightGroup = toolbar.createDiv({ cls: "team-core-om-toolbar-group" });
    this.addToolbarButton(rightGroup, "zoom-out", "", "缩小", () => this.zoomBy(0.85));
    this.zoomLabelEl = rightGroup.createSpan({ cls: "team-core-om-zoom-label", text: "100%" });
    this.addToolbarButton(rightGroup, "zoom-in", "", "放大", () => this.zoomBy(1.18));
    this.addToolbarButton(rightGroup, "maximize-2", "适应", "适应画布", () => this.fitToView());
    this.exportButton = this.addToolbarButton(rightGroup, "download", "导出", "导出大纲导图为高清 SVG", () => this.exportOutlineSvg());
    this.exportButton.disabled = true;

    const switchBtn = rightGroup.createEl("button", { cls: "team-core-om-switch-btn mod-cta" });
    switchBtn.type = "button";
    const switchIcon = switchBtn.createSpan({ cls: "team-core-om-btn-icon" });
    setIcon(switchIcon, "file-edit");
    switchBtn.createSpan({ text: "切回 Markdown 撰文" });
    switchBtn.addEventListener("click", () => {
      if (this.file) void this.callbacks.onSwitchToMarkdown(this.leaf, this.file);
    });

    const viewport = this.contentEl.createDiv({ cls: "team-core-om-viewport" });
    viewport.setAttr("tabindex", "0");
    this.viewportEl = viewport;

    const world = viewport.createDiv({ cls: "team-core-om-world" });
    this.worldEl = world;

    const svgNs = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNs, "svg");
    svg.setAttribute("class", "team-core-om-edges");
    world.appendChild(svg);
    this.edgesSvgEl = svg;

    this.nodesLayerEl = world.createDiv({ cls: "team-core-om-nodes" });

    this.hudEl = viewport.createDiv({ cls: "team-core-om-hud" });
    this.hudEl.addEventListener("pointerdown", (event) => event.stopPropagation());
    this.hudEl.addEventListener("wheel", (event) => event.stopPropagation());

    // Hidden IME sink positioned over the selected node so CJK IME captures
    // even the very first keystroke when direct-typing on a selected heading.
    const imeSink = viewport.createEl("textarea", {
      cls: "team-core-om-ime-sink",
      attr: { tabindex: "0", "aria-hidden": "true", autocomplete: "off", spellcheck: "false" }
    });
    this.imeSinkEl = imeSink;
    let imeComposing = false;
    const commitTypedPrefix = (text: string) => {
      imeSink.value = "";
      if (!text || this.editingId || this.selectedId === OUTLINE_ROOT_ID) return;
      const loc = findOutlineNode(this.doc, this.selectedId);
      if (!loc || loc.node.kind !== "heading") return;
      const existingComposed = composeHeadingEditorText(loc.node);
      const firstBreak = existingComposed.indexOf("\n");
      const bodyTail = firstBreak >= 0 ? existingComposed.slice(firstBreak) : "";
      this.editingId = loc.node.id;
      this.editingDraft = `${text}${bodyTail}`;
      this.editingCursor = { line: 0, ch: text.length };
      this.renderAll();
      this.ensureSelectedVisible();
    };
    imeSink.addEventListener("compositionstart", () => {
      if (this.editingId || this.selectedId === OUTLINE_ROOT_ID) return;
      const loc = findOutlineNode(this.doc, this.selectedId);
      if (!loc || loc.node.kind !== "heading") return;
      imeComposing = true;
      this.positionImeSink();
    });
    imeSink.addEventListener("compositionend", (event) => {
      if (!imeComposing) return;
      imeComposing = false;
      const committed = (event.data || imeSink.value || "").replace(/\r?\n/g, "");
      commitTypedPrefix(committed);
    });
    imeSink.addEventListener("input", () => {
      if (imeComposing) return;
      const typed = imeSink.value.replace(/\r?\n/g, "");
      if (!typed) return;
      if (typed.length === 1 && [" ", "/", "=", "-", "0"].includes(typed)) {
        imeSink.value = "";
        return;
      }
      commitTypedPrefix(typed);
    });

    viewport.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 && event.button !== 1) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.closest(".team-core-om-node") || target.closest(".team-core-om-hud"))) return;
      if (this.editingId) this.finishInlineEdit(true);
      this.focusCanvas();
      this.isPanning = true;
      this.panStartX = event.clientX;
      this.panStartY = event.clientY;
      this.panOrigTx = this.tx;
      this.panOrigTy = this.ty;
      viewport.addClass("is-panning");
    });

    viewport.addEventListener("wheel", (event) => {
      event.preventDefault();
      const rect = viewport.getBoundingClientRect();
      const cx = event.clientX - rect.left;
      const cy = event.clientY - rect.top;
      const factor = event.deltaY < 0 ? 1.12 : 0.89;
      this.zoomAt(factor, cx, cy);
    }, { passive: false });
  }

  private exportOutlineSvg(): void {
    if (!this.file || !this.exportButton || this.exportButton.disabled) return;
    const boxes = this.layoutTree();
    if (!boxes.length) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const box of boxes) {
      minX = Math.min(minX, box.x);
      minY = Math.min(minY, box.y);
      maxX = Math.max(maxX, box.x + box.width);
      maxY = Math.max(maxY, box.y + box.height);
    }
    const pad = 40;
    const width = Math.ceil(maxX - minX + pad * 2);
    const height = Math.ceil(maxY - minY + pad * 2);
    const ox = -minX + pad;
    const oy = -minY + pad;
    const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

    const edges: string[] = [];
    const nodes: string[] = [];
    for (const box of boxes) {
      if (box.parentId) {
        const p = this.boxes.get(box.parentId);
        if (p) {
          const x1 = p.x + p.width + ox;
          const y1 = p.y + p.height / 2 + oy;
          const x2 = box.x + ox;
          const y2 = box.y + box.height / 2 + oy;
          const mx = (x1 + x2) / 2;
          const isImg = box.node?.kind === "image";
          edges.push(
            `<path d="M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}" fill="none" stroke="${isImg ? "#7c6af7" : "#6b7280"}" stroke-width="2"${isImg ? ' stroke-dasharray="4 3"' : ""} />`
          );
        }
      }
      const x = box.x + ox;
      const y = box.y + oy;
      const isRoot = box.node === null;
      const isImg = box.node?.kind === "image";
      const fill = isRoot ? "#2d2648" : isImg ? "#202430" : "#25262b";
      const stroke = isRoot ? "#7c6af7" : "#4b5563";
      const rawLabel = isRoot
        ? this.file.basename
        : (isImg ? `🖼 ${box.node!.title}` : `H${Math.max(1, Math.min(6, this.doc.baseHeadingLevel + box.depth - 1))}  ${box.node!.title}`);
      const label = rawLabel.length > 26 ? `${rawLabel.slice(0, 25)}…` : rawLabel;
      nodes.push(
        `<rect x="${x}" y="${y}" width="${box.width}" height="${box.height}" rx="8" fill="${fill}" stroke="${stroke}" stroke-width="1.5" />`
        + `<text x="${x + 12}" y="${y + box.height / 2 + 5}" fill="#e5e7eb" font-family="system-ui, -apple-system, sans-serif" font-size="13" font-weight="${isRoot ? "700" : "500"}">${esc(label)}</text>`
      );
    }

    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
      `<rect width="100%" height="100%" fill="#18191d" />`,
      ...edges,
      ...nodes,
      `</svg>`
    ].join("\n");

    const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = createEl("a");
    link.href = url;
    link.download = `${this.file.basename}-导图.svg`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    new Notice("已导出高清 SVG 大纲图");
  }

  private addToolbarButton(parent: HTMLElement, icon: string, label: string, tooltip: string, onClick: () => void): HTMLButtonElement {
    const btn = parent.createEl("button", { cls: "team-core-om-tool-btn", attr: { "aria-label": tooltip, title: tooltip } });
    btn.type = "button";
    const iconSpan = btn.createSpan({ cls: "team-core-om-btn-icon" });
    setIcon(iconSpan, icon);
    if (label) btn.createSpan({ text: label });
    btn.addEventListener("click", onClick);
    return btn;
  }

  private applyTransform(): void {
    if (!this.worldEl) return;
    this.worldEl.style.transform = `translate(${Math.round(this.tx)}px, ${Math.round(this.ty)}px) scale(${this.scale.toFixed(4)})`;
    if (this.zoomLabelEl) this.zoomLabelEl.setText(`${Math.round(this.scale * 100)}%`);
    this.positionImeSink();
  }

  private zoomBy(factor: number): void {
    const rect = this.viewportEl?.getBoundingClientRect();
    if (!rect) return;
    this.zoomAt(factor, rect.width / 2, rect.height / 2);
  }

  private zoomAt(factor: number, cx: number, cy: number): void {
    const nextScale = Math.max(0.3, Math.min(2.2, this.scale * factor));
    const ratio = nextScale / this.scale;
    this.tx = cx - (cx - this.tx) * ratio;
    this.ty = cy - (cy - this.ty) * ratio;
    this.scale = nextScale;
    this.applyTransform();
  }

  private fitToView(): void {
    const rect = this.viewportEl?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0 || this.boxes.size === 0) {
      this.tx = 48;
      this.ty = 80;
      this.scale = 1;
      this.applyTransform();
      return;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const box of this.boxes.values()) {
      minX = Math.min(minX, box.x);
      minY = Math.min(minY, box.y);
      maxX = Math.max(maxX, box.x + box.width);
      maxY = Math.max(maxY, box.y + box.height);
    }
    const pad = 48;
    const contentW = Math.max(1, maxX - minX);
    const contentH = Math.max(1, maxY - minY);
    const fitScale = Math.min(1.05, Math.max(0.35, Math.min((rect.width - pad * 2) / contentW, (rect.height - pad * 2) / contentH)));
    this.scale = fitScale;
    this.tx = Math.max(pad, (rect.width - contentW * fitScale) / 2) - minX * fitScale;
    this.ty = Math.max(pad, (rect.height - contentH * fitScale) / 2) - minY * fitScale;
    this.applyTransform();
  }

  private ensureSelectedVisible(): void {
    const rect = this.viewportEl?.getBoundingClientRect();
    const box = this.boxes.get(this.selectedId);
    if (!rect || !box || rect.width === 0 || rect.height === 0) return;
    const pad = 44;
    const left = box.x * this.scale + this.tx;
    const right = (box.x + box.width) * this.scale + this.tx;
    const top = box.y * this.scale + this.ty;
    const bottom = (box.y + box.height) * this.scale + this.ty;
    let changed = false;
    if (left < pad) { this.tx += pad - left; changed = true; }
    else if (right > rect.width - pad) { this.tx -= right - (rect.width - pad); changed = true; }
    if (top < pad) { this.ty += pad - top; changed = true; }
    else if (bottom > rect.height - pad) { this.ty -= bottom - (rect.height - pad); changed = true; }
    if (changed) this.applyTransform();
  }

  private moveSelectedByOffset(delta: -1 | 1): void {
    if (this.selectedId === OUTLINE_ROOT_ID) return;
    this.pushUndo();
    if (moveOutlineNodeByOffset(this.doc, this.selectedId, delta)) {
      this.commitChange();
      this.ensureSelectedVisible();
    } else {
      this.undoStack.pop();
    }
  }

  private indentSelected(): void {
    if (this.selectedId === OUTLINE_ROOT_ID) return;
    this.pushUndo();
    if (indentOutlineNode(this.doc, this.selectedId)) {
      const loc = findOutlineNode(this.doc, this.selectedId);
      if (loc?.parent) this.collapsedIds.delete(loc.parent.id);
      this.commitChange();
      this.ensureSelectedVisible();
    } else {
      this.undoStack.pop();
    }
  }

  private outdentSelected(): void {
    if (this.selectedId === OUTLINE_ROOT_ID) return;
    this.pushUndo();
    if (outdentOutlineNode(this.doc, this.selectedId)) {
      this.commitChange();
      this.ensureSelectedVisible();
    } else {
      this.undoStack.pop();
    }
  }

  private handleSpaceOnSelected(): void {
    if (this.selectedId === OUTLINE_ROOT_ID) {
      this.openNoteModalFor(OUTLINE_ROOT_ID);
      return;
    }
    const loc = findOutlineNode(this.doc, this.selectedId);
    if (!loc) return;
    if (loc.node.kind === "image") {
      const src = this.resolveImageSrc(loc.node.imageTarget);
      if (src) {
        new OutlineImageLightboxModal(this.app, loc.node.title, src, () => {
          this.viewportEl?.focus({ preventScroll: true });
        }).open();
      }
      return;
    }
    this.startEditingSelected();
  }

  private toggleCollapseSelected(): void {
    if (this.selectedId === OUTLINE_ROOT_ID) return;
    const loc = findOutlineNode(this.doc, this.selectedId);
    if (!loc || loc.node.kind !== "heading" || loc.node.children.length === 0) return;
    this.toggleCollapseAnchored(loc.node.id);
  }

  private toggleCollapseAnchored(nodeId: string): void {
    const prevBox = this.boxes.get(nodeId);
    const prevScreenX = prevBox ? prevBox.x * this.scale + this.tx : null;
    const prevScreenY = prevBox ? prevBox.y * this.scale + this.ty : null;
    if (this.collapsedIds.has(nodeId)) this.collapsedIds.delete(nodeId);
    else this.collapsedIds.add(nodeId);
    this.renderAll();
    const nextBox = this.boxes.get(nodeId);
    if (nextBox && prevScreenX !== null && prevScreenY !== null) {
      this.tx = prevScreenX - nextBox.x * this.scale;
      this.ty = prevScreenY - nextBox.y * this.scale;
      this.applyTransform();
    }
  }

  private pushUndo(): void {
    this.undoStack.push(cloneOutlineDocument(this.doc));
    if (this.undoStack.length > 50) this.undoStack.shift();
    this.redoStack = [];
  }

  private commitChange(): void {
    this.renderAll();
    this.ensureSelectedVisible();
    this.isWritingSelf = true;
    try {
      this.requestSave();
    } finally {
      window.setTimeout(() => { this.isWritingSelf = false; }, 120);
    }
  }

  private undo(): void {
    const prev = this.undoStack.pop();
    if (!prev) {
      new Notice("没有可撤销的操作");
      return;
    }
    this.redoStack.push(cloneOutlineDocument(this.doc));
    this.doc = prev;
    if (this.selectedId !== OUTLINE_ROOT_ID && !findOutlineNode(this.doc, this.selectedId)) {
      this.selectedId = OUTLINE_ROOT_ID;
    }
    this.commitChange();
  }

  private redo(): void {
    const next = this.redoStack.pop();
    if (!next) {
      new Notice("没有可重做的操作");
      return;
    }
    this.undoStack.push(cloneOutlineDocument(this.doc));
    this.doc = next;
    this.commitChange();
  }

  private addSiblingNode(): void {
    if (this.editingId) this.finishInlineEdit(true);
    this.pushUndo();
    const newNode: OutlineNode = {
      id: createOutlineNodeId(),
      kind: "heading",
      title: "新标题",
      note: "",
      children: []
    };
    if (this.selectedId === OUTLINE_ROOT_ID) {
      insertOutlineChild(this.doc, OUTLINE_ROOT_ID, newNode);
    } else {
      insertOutlineSiblingAfter(this.doc, this.selectedId, newNode);
    }
    this.selectedId = newNode.id;
    this.editingId = newNode.id;
    this.editingDraft = null;
    this.editingCursor = null;
    this.commitChange();
  }

  private addChildNode(): void {
    if (this.editingId) this.finishInlineEdit(true);
    this.pushUndo();
    this.collapsedIds.delete(this.selectedId);
    const newNode: OutlineNode = {
      id: createOutlineNodeId(),
      kind: "heading",
      title: "子标题",
      note: "",
      children: []
    };
    insertOutlineChild(this.doc, this.selectedId, newNode);
    this.selectedId = newNode.id;
    this.editingId = newNode.id;
    this.editingDraft = null;
    this.editingCursor = null;
    this.commitChange();
  }

  private startEditingSelected(): void {
    if (this.selectedId === OUTLINE_ROOT_ID) {
      this.openNoteModalFor(OUTLINE_ROOT_ID);
      return;
    }
    const loc = findOutlineNode(this.doc, this.selectedId);
    if (!loc) return;
    if (loc.node.kind === "image") {
      this.openNoteModalFor(loc.node.id);
      return;
    }
    this.editingId = loc.node.id;
    this.editingDraft = null;
    this.editingCursor = null;
    this.renderAll();
    this.ensureSelectedVisible();
  }

  private startEditingBodyOfSelected(): void {
    if (this.selectedId === OUTLINE_ROOT_ID) {
      this.openNoteModalFor(OUTLINE_ROOT_ID);
      return;
    }
    const loc = findOutlineNode(this.doc, this.selectedId);
    if (!loc) return;
    if (loc.node.kind === "image") {
      this.openNoteModalFor(loc.node.id);
      return;
    }
    this.editingId = loc.node.id;
    const composed = composeHeadingEditorText(loc.node);
    if (composed.includes("\n")) {
      this.editingDraft = null;
      this.editingCursor = null;
    } else {
      this.editingDraft = `${loc.node.title}\n\n`;
      this.editingCursor = { line: 2, ch: 0 };
    }
    this.renderAll();
    this.ensureSelectedVisible();
  }

  private getInlineEditorValue(): string {
    if (this.activeInlineEditor) {
      return this.activeInlineEditor.getValue();
    }
    return this.activeInlineFallback?.value ?? "";
  }

  private teardownInlineEditor(): void {
    if (this.activeInlineEditor) {
      this.activeInlineEditor.destroy();
      this.activeInlineEditor = null;
    }
    this.activeInlineFallback = null;
  }

  private async handleInlinePasteImages(headingId: string, files: readonly File[]): Promise<void> {
    if (!this.file || !files.length) return;
    const loc = findOutlineNode(this.doc, headingId);
    if (!loc || loc.node.kind !== "heading") return;
    try {
      const savedPaths = await this.callbacks.savePastedImages(files, this.file);
      if (!savedPaths.length) return;
      const imageLines = savedPaths.map((p) => `![[${p}]]`).join("\n");
      const ed = this.activeInlineEditor?.editor;
      let nextDraft: string;
      let nextCursor: { line: number; ch: number } | null = null;

      if (ed) {
        const cur = ed.getCursor();
        const currentLineText = ed.getLine(cur.line);
        const beforeText = currentLineText.slice(0, cur.ch);
        const afterText = currentLineText.slice(cur.ch);
        // Ensure pasted image embeds land on their own standalone Markdown lines
        // while preserving the exact position between surrounding paragraphs.
        const prefix = cur.line === 0 || beforeText.trim().length > 0 ? "\n" : "";
        const suffix = afterText.trim().length > 0 ? "\n" : "\n";
        ed.replaceSelection(`${prefix}${imageLines}${suffix}`);
        nextDraft = ed.getValue();
        nextCursor = ed.getCursor();
      } else if (this.activeInlineFallback) {
        const ta = this.activeInlineFallback;
        const start = ta.selectionStart ?? ta.value.length;
        const end = ta.selectionEnd ?? start;
        const before = ta.value.slice(0, start);
        const after = ta.value.slice(end);
        const prefix = !before.endsWith("\n") ? "\n" : "";
        const suffix = !after.startsWith("\n") ? "\n" : "";
        ta.value = `${before}${prefix}${imageLines}${suffix}${after}`;
        nextDraft = ta.value;
      } else {
        return;
      }

      this.pushUndo();
      this.collapsedIds.delete(headingId);
      applyHeadingEditorText(loc.node, nextDraft);
      this.editingId = headingId;
      this.editingDraft = nextDraft;
      this.editingCursor = nextCursor;
      this.commitChange();
    } catch (error) {
      new Notice(`贴图失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private finishInlineEdit(save: boolean): void {
    const id = this.editingId;
    if (!id) return;
    const raw = this.getInlineEditorValue();
    this.editingId = null;
    this.editingDraft = null;
    this.editingCursor = null;
    this.teardownInlineEditor();

    const loc = findOutlineNode(this.doc, id);
    if (save && loc && loc.node.kind === "heading") {
      const beforeSnapshot = cloneOutlineDocument(this.doc);
      if (applyHeadingEditorText(loc.node, raw)) {
        this.undoStack.push(beforeSnapshot);
        if (this.undoStack.length > 50) this.undoStack.shift();
        this.redoStack = [];
        if (loc.node.children.some((c) => c.kind === "image")) {
          this.collapsedIds.delete(id);
        }
        this.commitChange();
        this.focusCanvas();
        return;
      }
    }
    this.renderAll();
    this.focusCanvas();
  }

  private deleteSelectedNode(): void {
    if (this.selectedId === OUTLINE_ROOT_ID) {
      new Notice("根节点不可删除");
      return;
    }
    const loc = findOutlineNode(this.doc, this.selectedId);
    if (!loc) return;
    const nextSelectId = loc.siblings[loc.index - 1]?.id
      ?? loc.siblings[loc.index + 1]?.id
      ?? loc.parent?.id
      ?? OUTLINE_ROOT_ID;
    this.pushUndo();
    removeOutlineNode(this.doc, this.selectedId);
    this.selectedId = nextSelectId;
    this.editingId = null;
    this.commitChange();
  }

  private openNoteModalFor(id: string): void {
    if (id === OUTLINE_ROOT_ID) {
      new OutlineNodeNoteModal(this.app, {
        heading: `${this.file?.basename ?? "文档"}（开头导语）`,
        initialNote: this.doc.preambleBody,
        sourceFile: this.file,
        onSave: (nextNote) => {
          if (nextNote === this.doc.preambleBody) return;
          this.pushUndo();
          this.doc.preambleBody = nextNote;
          this.commitChange();
        }
      }).open();
      return;
    }
    const loc = findOutlineNode(this.doc, id);
    if (!loc) return;
    if (loc.node.kind === "heading") {
      if (this.editingId && this.editingId !== id) this.finishInlineEdit(true);
      this.selectedId = id;
      this.editingId = id;
      this.editingDraft = null;
      this.editingCursor = null;
      this.renderAll();
      return;
    }
    new OutlineNodeNoteModal(this.app, {
      heading: loc.node.title || "图片说明",
      initialNote: loc.node.note,
      sourceFile: this.file,
      onSave: (nextNote) => {
        if (nextNote === loc.node.note) return;
        this.pushUndo();
        loc.node.note = nextNote;
        this.commitChange();
      }
    }).open();
  }

  private pickLocalImageFile(): void {
    const input = createEl("input");
    input.type = "file";
    input.accept = "image/*";
    input.multiple = true;
    input.addEventListener("change", () => {
      const files = Array.from(input.files ?? []);
      if (files.length) void this.handlePastedImages(files);
    });
    input.click();
  }

  private async handlePastedImages(files: readonly File[]): Promise<void> {
    if (!this.file) return;
    try {
      const savedPaths = await this.callbacks.savePastedImages(files, this.file);
      if (!savedPaths.length) return;
      this.pushUndo();
      let anchorId = this.selectedId;
      this.collapsedIds.delete(anchorId);
      const anchorLoc = anchorId === OUTLINE_ROOT_ID ? null : findOutlineNode(this.doc, anchorId);
      for (const path of savedPaths) {
        const name = path.split("/").pop() ?? path;
        const imgNode: OutlineNode = {
          id: createOutlineNodeId(),
          kind: "image",
          title: name,
          imageRaw: `![[${path}]]`,
          imageTarget: path,
          note: "",
          children: []
        };
        if (anchorLoc?.node.kind === "image") {
          insertOutlineSiblingAfter(this.doc, anchorId, imgNode);
        } else {
          insertOutlineChild(this.doc, anchorId, imgNode);
        }
        anchorId = imgNode.id;
      }
      this.selectedId = anchorId;
      this.commitChange();
      new Notice(`已插入 ${savedPaths.length} 张图片节点`);
    } catch (error) {
      new Notice(`插入图片失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private moveSelection(dir: "up" | "down" | "left" | "right"): void {
    if (this.selectedId === OUTLINE_ROOT_ID) {
      if (dir === "right" && this.doc.children.length > 0) {
        this.selectedId = this.doc.children[0].id;
        this.renderAll();
      }
      return;
    }
    const loc = findOutlineNode(this.doc, this.selectedId);
    if (!loc) return;
    if (dir === "up" && loc.index > 0) {
      this.selectedId = loc.siblings[loc.index - 1].id;
    } else if (dir === "down" && loc.index < loc.siblings.length - 1) {
      this.selectedId = loc.siblings[loc.index + 1].id;
    } else if (dir === "left") {
      this.selectedId = loc.parent?.id ?? OUTLINE_ROOT_ID;
    } else if (dir === "right" && loc.node.children.length > 0) {
      this.collapsedIds.delete(loc.node.id);
      this.selectedId = loc.node.children[0].id;
    }
    this.renderAll();
    this.ensureSelectedVisible();
  }

  private resolveImageSrc(target: string | undefined): string | null {
    if (!target) return null;
    if (/^https?:\/\//i.test(target)) return target;
    const sourcePath = this.file?.path ?? "";
    const resolved = this.app.metadataCache.getFirstLinkpathDest(target, sourcePath)
      ?? this.app.vault.getAbstractFileByPath(target);
    if (resolved instanceof TFile) {
      return this.app.vault.getResourcePath(resolved);
    }
    return null;
  }

  private measureNodeSize(node: OutlineNode | null): { width: number; height: number } {
    if (!node) {
      const hasNote = Boolean(this.doc.preambleBody.trim());
      return { width: 220, height: hasNote ? 66 : 48 };
    }
    if (node.kind === "image") {
      const hasNote = Boolean(node.note.trim());
      return { width: 210, height: hasNote ? 168 : 136 };
    }
    if (node.id === this.editingId) {
      return { width: 440, height: 172 };
    }
    const hasNote = Boolean(node.note.trim());
    const textLen = node.title.length;
    const width = Math.max(180, Math.min(280, 110 + textLen * 11));
    return { width, height: hasNote ? 74 : 44 };
  }

  private layoutTree(): LayoutBox[] {
    const H_GAP = 64;
    const V_GAP = 16;
    const result: LayoutBox[] = [];
    this.boxes.clear();

    const subtreeHeight = (node: OutlineNode | null): number => {
      const own = this.measureNodeSize(node).height;
      const children = node ? (this.collapsedIds.has(node.id) ? [] : node.children) : this.doc.children;
      if (!children.length) return own;
      let total = 0;
      for (let i = 0; i < children.length; i += 1) {
        total += subtreeHeight(children[i]);
        if (i > 0) total += V_GAP;
      }
      return Math.max(own, total);
    };

    const place = (node: OutlineNode | null, parentId: string | null, depth: number, x: number, topY: number): number => {
      const id = node ? node.id : OUTLINE_ROOT_ID;
      const size = this.measureNodeSize(node);
      const children = node ? (this.collapsedIds.has(node.id) ? [] : node.children) : this.doc.children;
      const span = subtreeHeight(node);
      const y = topY + (span - size.height) / 2;

      const box: LayoutBox = { id, node, depth, x, y, width: size.width, height: size.height, parentId };
      result.push(box);
      this.boxes.set(id, box);

      if (children.length > 0) {
        let childrenTotal = 0;
        const childSpans = children.map((child) => subtreeHeight(child));
        for (let i = 0; i < childSpans.length; i += 1) {
          childrenTotal += childSpans[i];
          if (i > 0) childrenTotal += V_GAP;
        }
        let cursorY = topY + (span - childrenTotal) / 2;
        const childX = x + size.width + H_GAP;
        for (let i = 0; i < children.length; i += 1) {
          place(children[i], id, depth + 1, childX, cursorY);
          cursorY += childSpans[i] + V_GAP;
        }
      }
      return span;
    };

    place(null, null, 0, 0, 0);
    return result;
  }

  private renderAll(): void {
    if (!this.nodesLayerEl || !this.edgesSvgEl) return;
    this.teardownInlineEditor();
    const stats = countOutlineStats(this.doc);
    if (this.statsEl) this.statsEl.setText(`${stats.headings} 标题 · ${stats.images} 图片`);

    const boxes = this.layoutTree();
    this.nodesLayerEl.empty();
    this.nodeElements.clear();

    // Render SVG Bezier connectors
    const svgNs = "http://www.w3.org/2000/svg";
    while (this.edgesSvgEl.firstChild) this.edgesSvgEl.removeChild(this.edgesSvgEl.firstChild);

    let maxX = 400;
    let maxY = 400;
    for (const box of boxes) {
      maxX = Math.max(maxX, box.x + box.width + 120);
      maxY = Math.max(maxY, box.y + box.height + 120);
      if (!box.parentId) continue;
      const parentBox = this.boxes.get(box.parentId);
      if (!parentBox) continue;
      const x1 = parentBox.x + parentBox.width;
      const y1 = parentBox.y + parentBox.height / 2;
      const x2 = box.x;
      const y2 = box.y + box.height / 2;
      const midX = (x1 + x2) / 2;
      const path = document.createElementNS(svgNs, "path");
      path.setAttribute("d", `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`);
      path.setAttribute("class", box.node?.kind === "image" ? "team-core-om-edge is-image-edge" : "team-core-om-edge");
      this.edgesSvgEl.appendChild(path);
    }
    this.edgesSvgEl.setAttribute("width", String(maxX));
    this.edgesSvgEl.setAttribute("height", String(maxY));

    // Render HTML node cards
    for (const box of boxes) {
      const card = this.renderNodeCard(box);
      this.nodesLayerEl.appendChild(card);
      this.nodeElements.set(box.id, card);
    }
    this.applyTransform();
    this.renderHud();
  }

  private renderHud(): void {
    const hud = this.hudEl;
    if (!hud) return;
    hud.empty();

    if (this.hudCollapsed) {
      hud.addClass("is-collapsed");
      const expandBtn = hud.createEl("button", { cls: "team-core-om-hud-toggle", attr: { title: "展开操作指引" } });
      expandBtn.type = "button";
      const iconSpan = expandBtn.createSpan({ cls: "team-core-om-btn-icon" });
      setIcon(iconSpan, "keyboard");
      expandBtn.createSpan({ text: "按键指引" });
      expandBtn.addEventListener("click", () => {
        this.hudCollapsed = false;
        this.renderHud();
      });
      return;
    }

    hud.removeClass("is-collapsed");
    let stateLabel = "导航模式";
    let stateKind: "editing" | "root" | "heading" | "image" = "root";
    const moves: Array<{ key: string; desc: string }> = [];

    if (this.editingId) {
      stateLabel = "编辑模式 · 标题与正文";
      stateKind = "editing";
      moves.push(
        { key: "Enter", desc: "保存并退出" },
        { key: "Shift + Enter", desc: "换行写正文" },
        { key: "Tab", desc: "建子级（标题行）" },
        { key: "Ctrl + V", desc: "贴图并同步下级" }
      );
    } else if (this.selectedId === OUTLINE_ROOT_ID) {
      stateLabel = "根节点 · 导航";
      stateKind = "root";
      moves.push(
        { key: "Tab / Enter", desc: "新建一级标题" },
        { key: "Shift + Enter", desc: "编辑开头导语" },
        { key: "Ctrl + V", desc: "贴图到根下" },
        { key: "Ctrl + E", desc: "切回 Markdown" }
      );
    } else {
      const loc = findOutlineNode(this.doc, this.selectedId);
      if (loc?.node.kind === "image") {
        stateLabel = "图片节点 · 导航";
        stateKind = "image";
        moves.push(
          { key: "Space / 双击", desc: "放大预览大图" },
          { key: "Shift + Enter", desc: "编辑图片说明" },
          { key: "Alt + ↑ / ↓", desc: "调整图片顺序" },
          { key: "Alt + ← / →", desc: "移动所属章节" },
          { key: "Ctrl + V", desc: "在后面继续贴图" }
        );
      } else {
        stateLabel = "标题节点 · 导航";
        stateKind = "heading";
        moves.push(
          { key: "Enter / Tab", desc: "建同级 / 建子级" },
          { key: "Space / 直接打字", desc: "编辑标题与正文" },
          { key: "Shift + Enter", desc: "直跳正文区开写" },
          { key: "Ctrl + V", desc: "贴图到当前下级" },
          { key: "Alt + 方向键", desc: "调顺序 / 升降级" }
        );
        if (loc && loc.node.children.length > 0) {
          moves.push({ key: "/", desc: "折叠 / 展开子级" });
        }
        moves.push({ key: "Ctrl + E", desc: "切回 Markdown" });
      }
    }

    const header = hud.createDiv({ cls: "team-core-om-hud-header" });
    const badge = header.createDiv({ cls: `team-core-om-hud-state is-${stateKind}` });
    badge.createSpan({ cls: "team-core-om-hud-dot" });
    badge.createSpan({ text: stateLabel });

    const collapseBtn = header.createEl("button", { cls: "team-core-om-hud-min-btn", text: "−", attr: { title: "收起指引" } });
    collapseBtn.type = "button";
    collapseBtn.addEventListener("click", () => {
      this.hudCollapsed = true;
      this.renderHud();
    });

    const list = hud.createDiv({ cls: "team-core-om-hud-list" });
    for (const move of moves) {
      const row = list.createDiv({ cls: "team-core-om-hud-row" });
      row.createEl("kbd", { cls: "team-core-om-hud-key", text: move.key });
      row.createSpan({ cls: "team-core-om-hud-desc", text: move.desc });
    }
  }

  private renderNodeCard(box: LayoutBox): HTMLElement {
    const isRoot = box.node === null;
    const isSelected = box.id === this.selectedId;
    const isEditing = box.id === this.editingId;
    const cls = [
      "team-core-om-node",
      isRoot ? "is-root" : (box.node?.kind === "image" ? "is-image" : "is-heading"),
      isSelected ? "is-selected" : "",
      isEditing ? "is-editing" : ""
    ].filter(Boolean).join(" ");

    const el = createDiv({ cls });
    el.dataset.nodeId = box.id;
    el.style.left = `${box.x}px`;
    el.style.top = `${box.y}px`;
    el.style.width = `${box.width}px`;
    el.style.minHeight = `${box.height}px`;

    el.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      if (isEditing) {
        event.stopPropagation();
        return;
      }
      if (this.editingId && this.editingId !== box.id) {
        this.finishInlineEdit(true);
      }
      const target = event.target as HTMLElement | null;
      if (target && (target.closest("button") || target.closest("input"))) return;
      event.stopPropagation();
      if (this.selectedId !== box.id) {
        this.selectedId = box.id;
        this.renderSelectionOnly();
      }
      this.focusCanvas();
      if (!isRoot) {
        this.dragCandidateId = box.id;
        this.dragStartX = event.clientX;
        this.dragStartY = event.clientY;
      }
    });

    if (isRoot) {
      const row = el.createDiv({ cls: "team-core-om-node-row" });
      const titleSpan = row.createSpan({ cls: "team-core-om-root-title", text: this.file?.basename ?? "未命名笔记" });
      titleSpan.addEventListener("dblclick", (event) => {
        event.stopPropagation();
        this.openNoteModalFor(OUTLINE_ROOT_ID);
      });
      this.appendNoteButton(row, OUTLINE_ROOT_ID, Boolean(this.doc.preambleBody.trim()), "编辑开头导语/备注 (E)");
      if (this.doc.preambleBody.trim()) {
        el.createDiv({ cls: "team-core-om-note-preview", text: this.doc.preambleBody.trim().replace(/\s+/g, " ") });
      }
      return el;
    }

    const node = box.node!;
    if (node.kind === "image") {
      const thumbWrap = el.createDiv({ cls: "team-core-om-image-wrap" });
      const src = this.resolveImageSrc(node.imageTarget);
      if (src) {
        const img = thumbWrap.createEl("img", { cls: "team-core-om-thumb" });
        img.src = src;
        img.alt = node.title;
        img.draggable = false;
        thumbWrap.addEventListener("dblclick", (event) => {
          event.stopPropagation();
          new OutlineImageLightboxModal(this.app, node.title, src).open();
        });
      } else {
        thumbWrap.createDiv({ cls: "team-core-om-thumb-missing", text: `图片未缓存：${node.title}` });
      }

      const footer = el.createDiv({ cls: "team-core-om-node-row team-core-om-image-footer" });
      footer.createSpan({ cls: "team-core-om-image-name", text: node.title });
      const actions = footer.createDiv({ cls: "team-core-om-node-actions" });
      if (src) {
        const zoomBtn = actions.createEl("button", { cls: "team-core-om-mini-btn", attr: { title: "放大预览" } });
        zoomBtn.type = "button";
        setIcon(zoomBtn, "zoom-in");
        zoomBtn.addEventListener("click", (event) => {
          event.stopPropagation();
          new OutlineImageLightboxModal(this.app, node.title, src).open();
        });
      }
      this.appendNoteButton(actions, node.id, Boolean(node.note.trim()), "编辑图片说明/备注 (E)");
      if (node.note.trim()) {
        el.createDiv({ cls: "team-core-om-note-preview", text: node.note.trim().replace(/\s+/g, " ") });
      }
      return el;
    }

    // Heading node
    const level = Math.max(1, Math.min(6, this.doc.baseHeadingLevel + box.depth - 1));
    if (isEditing) {
      const headerRow = el.createDiv({ cls: "team-core-om-edit-header" });
      headerRow.createSpan({ cls: "team-core-om-level-pill", text: `H${level}` });
      headerRow.createSpan({ cls: "team-core-om-edit-hint", text: "第 1 行标题 · 后续行正文" });
      const doneBtn = headerRow.createEl("button", { cls: "team-core-om-edit-done-btn mod-cta", text: "完成" });
      doneBtn.type = "button";
      doneBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        this.finishInlineEdit(true);
      });

      const editorHost = el.createDiv({
        cls: "team-core-om-inline-editor markdown-source-view mod-cm6 is-live-preview"
      });
      editorHost.addEventListener("wheel", (event) => {
        if (editorHost.scrollHeight > editorHost.clientHeight) {
          event.stopPropagation();
        }
      });
      const initialText = this.editingDraft ?? composeHeadingEditorText(node);
      const hasBodyContent = initialText.includes("\n");
      const restoreCursor = this.editingCursor;
      const mounted = mountNativeMarkdownEditor(this.app, editorHost, {
        initialValue: initialText,
        sourceFile: this.file
      });

      editorHost.addEventListener("paste", (event) => {
        const files = Array.from(event.clipboardData?.files ?? []).filter((file) => file.type.toLowerCase().startsWith("image/"));
        if (!files.length) return;
        event.preventDefault();
        event.stopPropagation();
        void this.handleInlinePasteImages(node.id, files);
      }, true);

      editorHost.addEventListener("keydown", (event) => {
        event.stopPropagation();
        if (isNativeSuggestOpen()) return;
        if (event.key === "Escape") {
          event.preventDefault();
          this.finishInlineEdit(true);
          return;
        }
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
          event.preventDefault();
          this.finishInlineEdit(true);
          return;
        }
        if (event.key === "Enter" && event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey && !event.isComposing) {
          const ed = this.activeInlineEditor?.editor;
          if (ed) {
            event.preventDefault();
            ed.replaceSelection("\n");
            const cur = ed.getCursor();
            ed.setCursor(cur);
            ed.scrollIntoView({ from: cur, to: cur }, true);
            this.activeInlineEditor?.focus();
          }
          return;
        }
        if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey && !event.isComposing) {
          event.preventDefault();
          this.finishInlineEdit(true);
          return;
        }
        if (event.key === "Tab" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.isComposing) {
          const ed = this.activeInlineEditor?.editor;
          const onFirstLine = ed ? ed.getCursor().line === 0 : true;
          if (onFirstLine) {
            event.preventDefault();
            this.finishInlineEdit(true);
            this.addChildNode();
          }
        }
      }, true);

      if (mounted) {
        this.activeInlineEditor = mounted;

        window.requestAnimationFrame(() => {
          const ed = mounted.editor;
          if (ed) {
            if (restoreCursor) {
              const clampedLine = Math.min(restoreCursor.line, Math.max(0, ed.lineCount() - 1));
              const clampedCh = Math.min(restoreCursor.ch, ed.getLine(clampedLine).length);
              ed.setCursor({ line: clampedLine, ch: clampedCh });
            } else if (!hasBodyContent) {
              ed.setSelection({ line: 0, ch: 0 }, { line: 0, ch: ed.getLine(0).length });
            } else {
              const lastLine = Math.max(0, ed.lineCount() - 1);
              ed.setCursor({ line: lastLine, ch: ed.getLine(lastLine).length });
            }
            const cur = ed.getCursor();
            ed.scrollIntoView({ from: cur, to: cur }, true);
          }
          mounted.focus();
        });
      } else {
        const ta = editorHost.createEl("textarea", { cls: "team-core-om-inline-textarea" });
        ta.value = initialText;
        this.activeInlineFallback = ta;
        window.setTimeout(() => {
          ta.focus();
          if (!node.note) ta.select();
        }, 15);
      }

      if (node.children.length > 0) {
        const collapsed = this.collapsedIds.has(node.id);
        const toggleBtn = el.createEl("button", {
          cls: collapsed ? "team-core-om-collapse-btn is-collapsed" : "team-core-om-collapse-btn",
          text: collapsed ? `+${node.children.length}` : "−",
          attr: { title: collapsed ? "展开子节点" : "折叠子节点" }
        });
        toggleBtn.type = "button";
        toggleBtn.addEventListener("click", (event) => {
          event.stopPropagation();
          this.toggleCollapseAnchored(node.id);
        });
      }
      return el;
    }

    const row = el.createDiv({ cls: "team-core-om-node-row" });
    row.createSpan({ cls: "team-core-om-level-pill", text: `H${level}` });

    const titleEl = row.createSpan({ cls: "team-core-om-heading-title", text: node.title || "未命名标题" });
    titleEl.addEventListener("dblclick", (event) => {
      event.stopPropagation();
      this.selectedId = node.id;
      this.editingId = node.id;
      this.editingDraft = null;
      this.editingCursor = null;
      this.renderAll();
    });

    const actions = row.createDiv({ cls: "team-core-om-node-actions" });
    this.appendNoteButton(actions, node.id, Boolean(node.note.trim()), "编辑标题与正文 (E / 双击)");

    if (node.children.length > 0) {
      const collapsed = this.collapsedIds.has(node.id);
      const toggleBtn = el.createEl("button", {
        cls: collapsed ? "team-core-om-collapse-btn is-collapsed" : "team-core-om-collapse-btn",
        text: collapsed ? `+${node.children.length}` : "−",
        attr: { title: collapsed ? "展开子节点" : "折叠子节点" }
      });
      toggleBtn.type = "button";
      toggleBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        this.toggleCollapseAnchored(node.id);
      });
    }

    if (node.note.trim()) {
      const preview = el.createDiv({ cls: "team-core-om-note-preview", text: node.note.trim().replace(/\s+/g, " ") });
      preview.addEventListener("dblclick", (event) => {
        event.stopPropagation();
        this.selectedId = node.id;
        this.editingId = node.id;
        this.editingDraft = null;
        this.editingCursor = null;
        this.renderAll();
      });
    }

    return el;
  }

  private appendNoteButton(parent: HTMLElement, id: string, hasNote: boolean, title: string): void {
    const btn = parent.createEl("button", {
      cls: hasNote ? "team-core-om-mini-btn has-note" : "team-core-om-mini-btn",
      attr: { title }
    });
    btn.type = "button";
    setIcon(btn, "file-text");
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      this.selectedId = id;
      this.openNoteModalFor(id);
    });
  }

  private renderSelectionOnly(): void {
    for (const [id, el] of this.nodeElements) {
      if (id === this.selectedId) el.addClass("is-selected");
      else el.removeClass("is-selected");
    }
    this.positionImeSink();
    this.renderHud();
  }

  // --- Drag & drop ---

  private beginDrag(nodeId: string, clientX: number, clientY: number): void {
    const loc = findOutlineNode(this.doc, nodeId);
    if (!loc) return;
    this.activeDragId = nodeId;
    this.nodeElements.get(nodeId)?.addClass("is-dragging");
    const ghost = document.body.createDiv({ cls: "team-core-om-drag-ghost" });
    ghost.setText(loc.node.kind === "image" ? `🖼 ${loc.node.title}` : loc.node.title || "标题");
    ghost.style.left = `${clientX + 12}px`;
    ghost.style.top = `${clientY + 12}px`;
    this.dragGhostEl = ghost;
  }

  private updateDrag(clientX: number, clientY: number): void {
    if (this.dragGhostEl) {
      this.dragGhostEl.style.left = `${clientX + 12}px`;
      this.dragGhostEl.style.top = `${clientY + 12}px`;
    }
    this.clearDropIndicators();
    this.dropTargetId = null;
    this.dropPosition = null;
    if (!this.activeDragId) return;

    const draggedLoc = findOutlineNode(this.doc, this.activeDragId);
    if (!draggedLoc) return;

    for (const [id, el] of this.nodeElements) {
      if (id === this.activeDragId) continue;
      const rect = el.getBoundingClientRect();
      if (clientX < rect.left - 8 || clientX > rect.right + 8 || clientY < rect.top - 6 || clientY > rect.bottom + 6) {
        continue;
      }
      if (id !== OUTLINE_ROOT_ID && isOutlineDescendant(draggedLoc.node, id)) continue;

      const targetBox = this.boxes.get(id);
      if (!targetBox) continue;

      let pos: DropPosition;
      if (id === OUTLINE_ROOT_ID) {
        pos = "inside";
      } else if (targetBox.node?.kind === "image") {
        pos = clientY < rect.top + rect.height / 2 ? "before" : "after";
      } else {
        const relY = (clientY - rect.top) / Math.max(1, rect.height);
        if (relY < 0.28) pos = "before";
        else if (relY > 0.72) pos = "after";
        else pos = "inside";
      }
      this.dropTargetId = id;
      this.dropPosition = pos;
      el.addClass(`is-drop-${pos}`);
      break;
    }
  }

  private finishDrag(): void {
    const draggedId = this.activeDragId;
    const targetId = this.dropTargetId;
    const pos = this.dropPosition;
    this.clearDragVisuals();

    if (draggedId && targetId && pos) {
      this.pushUndo();
      if (moveOutlineNode(this.doc, draggedId, targetId, pos)) {
        if (pos === "inside") this.collapsedIds.delete(targetId);
        this.selectedId = draggedId;
        this.commitChange();
      } else {
        this.undoStack.pop();
      }
    }
  }

  private clearDropIndicators(): void {
    for (const el of this.nodeElements.values()) {
      el.removeClass("is-drop-before", "is-drop-after", "is-drop-inside");
    }
  }

  private clearDragVisuals(): void {
    this.clearDropIndicators();
    if (this.activeDragId) this.nodeElements.get(this.activeDragId)?.removeClass("is-dragging");
    this.dragGhostEl?.remove();
    this.dragGhostEl = null;
    this.activeDragId = null;
    this.dropTargetId = null;
    this.dropPosition = null;
  }
}
