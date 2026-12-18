import { Notice, Scope, TextFileView, TFile, WorkspaceLeaf } from "obsidian";
import { OUTLINE_ROOT_ID, applyHeadingEditorText, cloneOutlineDocument, composeHeadingEditorText, createOutlineNodeId, findOutlineNode, indentOutlineNode, insertOutlineChild, insertOutlineSiblingAfter, moveOutlineNodeByOffset, outdentOutlineNode, parseOutlineMarkdown, removeOutlineNode, type OutlineDocument, type OutlineNode } from "../../outline-mindmap-parser";
import { type MountedNativeEditor } from "../native-editor";
import { OutlineLayout, type LayoutBox } from "./layout";
import { OutlineDrag } from "./dnd";
import { OutlineHud } from "./hud";
import { OutlineImageLightboxModal, OutlineNodeNoteModal } from "./modals";

export interface OutlineMindmapCallbacks {
  savePastedImages(images: readonly File[], sourceFile: TFile): Promise<string[]>;
  onSwitchToMarkdown(leaf: WorkspaceLeaf, file: TFile): Promise<void>;
}

/** One editing session per leaf; all UI controllers share its document and selection. */
export class OutlineEditor {
  readonly dnd = new OutlineDrag(this);
  readonly hud = new OutlineHud(this);
  readonly layout = new OutlineLayout(this);

  constructor(
    readonly view: TextFileView,
    readonly callbacks: OutlineMindmapCallbacks,
    private readonly requestSave: () => void
  ) {}

  doc: OutlineDocument = parseOutlineMarkdown("");
  selectedId: string = OUTLINE_ROOT_ID;
  editingId: string | null = null;
  editingDraft: string | null = null;
  editingCursor: { line: number; ch: number } | null = null;
  activeInlineEditor: MountedNativeEditor | null = null;
  activeInlineFallback: HTMLTextAreaElement | null = null;
  collapsedIds = new Set<string>();
  undoStack: OutlineDocument[] = [];
  redoStack: OutlineDocument[] = [];
  isWritingSelf = false;
  hasFittedOnce = false;
  exportLoadId = 0;

  // Viewport transform
  tx = 48;
  ty = 120;
  scale = 1;

  // DOM references
  toolbarEl: HTMLElement | null = null;
  viewportEl: HTMLElement | null = null;
  worldEl: HTMLElement | null = null;
  edgesSvgEl: SVGSVGElement | null = null;
  nodesLayerEl: HTMLElement | null = null;
  zoomLabelEl: HTMLElement | null = null;
  exportButton: HTMLButtonElement | null = null;
  statsEl: HTMLElement | null = null;
  hudEl: HTMLElement | null = null;
  hudCollapsed = false;
  imeSinkEl: HTMLTextAreaElement | null = null;
  boxes = new Map<string, LayoutBox>();
  nodeElements = new Map<string, HTMLElement>();

  focusCanvas(): void {
    if (this.editingId) return;
    if (this.imeSinkEl) {
      this.positionImeSink();
      this.imeSinkEl.value = "";
      this.imeSinkEl.focus({ preventScroll: true });
    } else {
      this.viewportEl?.focus({ preventScroll: true });
    }
  }

  positionImeSink(): void {
    const sink = this.imeSinkEl;
    if (!sink) return;
    const box = this.boxes.get(this.selectedId);
    if (!box) return;
    const left = Math.max(8, Math.round(box.x * this.scale + this.tx + 24));
    const top = Math.max(8, Math.round(box.y * this.scale + this.ty + 10));
    sink.style.left = `${left}px`;
    sink.style.top = `${top}px`;
  }

  isEditableFocused(): boolean {
    const active = document.activeElement;
    if (!active || active === this.imeSinkEl) return false;
    const tag = active.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return true;
    return active.instanceOf(HTMLElement) && active.isContentEditable;
  }

  setupScope(): void {
    this.view.scope = new Scope(this.view.app.scope);
    this.view.scope.register([], "Enter", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.addSiblingNode();
      return false;
    });
    this.view.scope.register(["Shift"], "Enter", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.startEditingBodyOfSelected();
      return false;
    });
    this.view.scope.register([], "Tab", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.addChildNode();
      return false;
    });
    this.view.scope.register([], "F2", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.startEditingSelected();
      return false;
    });
    this.view.scope.register([], "Delete", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.deleteSelectedNode();
      return false;
    });
    this.view.scope.register([], "Backspace", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.deleteSelectedNode();
      return false;
    });
    this.view.scope.register(["Mod"], "z", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.undo();
      return false;
    });
    this.view.scope.register(["Mod", "Shift"], "z", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.redo();
      return false;
    });
    this.view.scope.register(["Mod"], "y", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.redo();
      return false;
    });
    this.view.scope.register(["Mod"], "e", (evt) => {
      evt.preventDefault();
      if (this.editingId) this.finishInlineEdit(true);
      if (this.view.file) void this.callbacks.onSwitchToMarkdown(this.view.leaf, this.view.file);
      return false;
    });
    this.view.scope.register(["Alt"], "ArrowUp", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.moveSelectedByOffset(-1);
      return false;
    });
    this.view.scope.register(["Alt"], "ArrowDown", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.moveSelectedByOffset(1);
      return false;
    });
    this.view.scope.register(["Alt"], "ArrowRight", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.indentSelected();
      return false;
    });
    this.view.scope.register(["Alt"], "ArrowLeft", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.outdentSelected();
      return false;
    });
    this.view.scope.register([], " ", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.handleSpaceOnSelected();
      return false;
    });
    this.view.scope.register([], "/", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.toggleCollapseSelected();
      return false;
    });
    this.view.scope.register(["Mod"], "/", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.toggleCollapseSelected();
      return false;
    });
    this.view.scope.register([], "0", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.layout.fitToView();
      return false;
    });
    this.view.scope.register(["Mod"], "0", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.layout.fitToView();
      return false;
    });
    this.view.scope.register([], "=", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.layout.zoomBy(1.15);
      return false;
    });
    this.view.scope.register([], "-", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.layout.zoomBy(0.87);
      return false;
    });
    this.view.scope.register([], "ArrowUp", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.moveSelection("up");
      return false;
    });
    this.view.scope.register([], "ArrowDown", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.moveSelection("down");
      return false;
    });
    this.view.scope.register([], "ArrowLeft", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.moveSelection("left");
      return false;
    });
    this.view.scope.register([], "ArrowRight", (evt) => {
      if (this.editingId || this.isEditableFocused()) return;
      evt.preventDefault();
      this.moveSelection("right");
      return false;
    });
  }

  private moveSelectedByOffset(delta: -1 | 1): void {
    if (this.selectedId === OUTLINE_ROOT_ID) return;
    this.pushUndo();
    if (moveOutlineNodeByOffset(this.doc, this.selectedId, delta)) {
      this.commitChange();
      this.layout.ensureSelectedVisible();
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
      this.layout.ensureSelectedVisible();
    } else {
      this.undoStack.pop();
    }
  }

  private outdentSelected(): void {
    if (this.selectedId === OUTLINE_ROOT_ID) return;
    this.pushUndo();
    if (outdentOutlineNode(this.doc, this.selectedId)) {
      this.commitChange();
      this.layout.ensureSelectedVisible();
    } else {
      this.undoStack.pop();
    }
  }

  handleSpaceOnSelected(): void {
    if (this.selectedId === OUTLINE_ROOT_ID) {
      this.openNoteModalFor(OUTLINE_ROOT_ID);
      return;
    }
    const loc = findOutlineNode(this.doc, this.selectedId);
    if (!loc) return;
    if (loc.node.kind === "image") {
      const src = this.resolveImageSrc(loc.node.imageTarget);
      if (src) {
        new OutlineImageLightboxModal(this.view.app, loc.node.title, src, () => {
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

  toggleCollapseAnchored(nodeId: string): void {
    const prevBox = this.boxes.get(nodeId);
    const prevScreenX = prevBox ? prevBox.x * this.scale + this.tx : null;
    const prevScreenY = prevBox ? prevBox.y * this.scale + this.ty : null;
    if (this.collapsedIds.has(nodeId)) this.collapsedIds.delete(nodeId);
    else this.collapsedIds.add(nodeId);
    this.layout.renderAll();
    const nextBox = this.boxes.get(nodeId);
    if (nextBox && prevScreenX !== null && prevScreenY !== null) {
      this.tx = prevScreenX - nextBox.x * this.scale;
      this.ty = prevScreenY - nextBox.y * this.scale;
      this.layout.applyTransform();
    }
  }

  pushUndo(): void {
    this.undoStack.push(cloneOutlineDocument(this.doc));
    if (this.undoStack.length > 50) this.undoStack.shift();
    this.redoStack = [];
  }

  commitChange(): void {
    this.layout.renderAll();
    this.layout.ensureSelectedVisible();
    this.isWritingSelf = true;
    try {
      this.requestSave();
    } finally {
      window.setTimeout(() => { this.isWritingSelf = false; }, 120);
    }
  }

  undo(): void {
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

  addSiblingNode(): void {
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

  addChildNode(): void {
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
    this.layout.renderAll();
    this.layout.ensureSelectedVisible();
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
    this.layout.renderAll();
    this.layout.ensureSelectedVisible();
  }

  private getInlineEditorValue(): string {
    if (this.activeInlineEditor) {
      return this.activeInlineEditor.getValue();
    }
    return this.activeInlineFallback?.value ?? "";
  }

  teardownInlineEditor(): void {
    if (this.activeInlineEditor) {
      this.activeInlineEditor.destroy();
      this.activeInlineEditor = null;
    }
    this.activeInlineFallback = null;
  }

  async handleInlinePasteImages(headingId: string, files: readonly File[]): Promise<void> {
    if (!this.view.file || !files.length) return;
    const loc = findOutlineNode(this.doc, headingId);
    if (!loc || loc.node.kind !== "heading") return;
    try {
      const savedPaths = await this.callbacks.savePastedImages(files, this.view.file);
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

  finishInlineEdit(save: boolean): void {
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
    this.layout.renderAll();
    this.focusCanvas();
  }

  deleteSelectedNode(): void {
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

  openNoteModalFor(id: string): void {
    if (id === OUTLINE_ROOT_ID) {
      new OutlineNodeNoteModal(this.view.app, {
        heading: `${this.view.file?.basename ?? "文档"}（开头导语）`,
        initialNote: this.doc.preambleBody,
        sourceFile: this.view.file,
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
      this.layout.renderAll();
      return;
    }
    new OutlineNodeNoteModal(this.view.app, {
      heading: loc.node.title || "图片说明",
      initialNote: loc.node.note,
      sourceFile: this.view.file,
      onSave: (nextNote) => {
        if (nextNote === loc.node.note) return;
        this.pushUndo();
        loc.node.note = nextNote;
        this.commitChange();
      }
    }).open();
  }

  pickLocalImageFile(): void {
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

  async handlePastedImages(files: readonly File[]): Promise<void> {
    if (!this.view.file) return;
    try {
      const savedPaths = await this.callbacks.savePastedImages(files, this.view.file);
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
        this.layout.renderAll();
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
    this.layout.renderAll();
    this.layout.ensureSelectedVisible();
  }

  resolveImageSrc(target: string | undefined): string | null {
    if (!target) return null;
    if (/^https?:\/\//i.test(target)) return target;
    const sourcePath = this.view.file?.path ?? "";
    const resolved = this.view.app.metadataCache.getFirstLinkpathDest(target, sourcePath)
      ?? this.view.app.vault.getAbstractFileByPath(target);
    if (resolved instanceof TFile) {
      return this.view.app.vault.getResourcePath(resolved);
    }
    return null;
  }
}
