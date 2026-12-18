import { TextFileView, TFile, WorkspaceLeaf } from "obsidian";
import { OUTLINE_ROOT_ID, findOutlineNode, parseOutlineMarkdown, serializeOutlineMarkdown } from "../outline-mindmap-parser";
import { isCurrentFileLoad } from "./outline-load-guard";
import { OutlineEditor, type OutlineMindmapCallbacks } from "./outline-mindmap/editor";

export const OUTLINE_MINDMAP_VIEW_TYPE = "team-core-outline-mindmap";
export type { OutlineMindmapCallbacks };

export class OutlineMindmapView extends TextFileView {
  private readonly editor: OutlineEditor;

  constructor(leaf: WorkspaceLeaf, callbacks: OutlineMindmapCallbacks) {
    super(leaf);
    this.editor = new OutlineEditor(this, callbacks, () => this.requestSave());
  }

  private readonly onWindowPaste = (event: ClipboardEvent) => {
    if (this.app.workspace.getActiveViewOfType(OutlineMindmapView) !== this) return;
    if (this.editor.editingId || this.editor.isEditableFocused()) return;
    const files = Array.from(event.clipboardData?.files ?? []).filter((file) => file.type.toLowerCase().startsWith("image/"));
    if (!files.length) return;
    event.preventDefault();
    event.stopPropagation();
    void this.editor.handlePastedImages(files);
  };

  getViewType(): string { return OUTLINE_MINDMAP_VIEW_TYPE; }

  getDisplayText(): string {
    return this.file ? `${this.file.basename} · 大纲导图` : "大纲导图撰文";
  }

  getIcon(): string { return "network"; }

  getViewData(): string {
    return serializeOutlineMarkdown(this.editor.doc);
  }

  setViewData(data: string, clear: boolean): void {
    if (this.editor.isWritingSelf && !clear) return;
    this.editor.doc = parseOutlineMarkdown(data);
    if (clear) {
      this.editor.selectedId = OUTLINE_ROOT_ID;
      this.editor.editingId = null;
      this.editor.collapsedIds.clear();
      this.editor.undoStack = [];
      this.editor.redoStack = [];
      this.editor.hasFittedOnce = false;
    } else if (this.editor.selectedId !== OUTLINE_ROOT_ID && !findOutlineNode(this.editor.doc, this.editor.selectedId)) {
      this.editor.selectedId = OUTLINE_ROOT_ID;
    }
    this.editor.layout.renderAll();
    if (!this.editor.hasFittedOnce) {
      this.editor.hasFittedOnce = true;
      window.requestAnimationFrame(() => {
        this.editor.layout.fitToView();
        this.editor.focusCanvas();
      });
    }
  }

  clear(): void {
    this.disableExport();
    this.editor.doc = parseOutlineMarkdown("");
    this.editor.selectedId = OUTLINE_ROOT_ID;
    this.editor.editingId = null;
    this.editor.collapsedIds.clear();
    this.editor.undoStack = [];
    this.editor.redoStack = [];
    this.editor.layout.renderAll();
    this.editor.layout.ensureSelectedVisible();
  }

  async onLoadFile(file: TFile): Promise<void> {
    this.disableExport();
    const loadId = this.editor.exportLoadId;
    // Do not delegate this read to TextFileView.  Obsidian 1.15.1's base
    // implementation calls setViewData after its await without checking that
    // the view still owns the file it started reading.  A fast file switch or
    // close can therefore paint the old result into the new/empty view.
    const data = (file as TFile & { saving?: boolean }).saving
      ? await this.app.vault.cachedRead(file)
      : await this.app.vault.read(file);
    if (!isCurrentFileLoad(this.file, file, this.editor.exportLoadId, loadId)) return;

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
    if (this.editor.exportButton && isCurrentFileLoad(this.file, file, this.editor.exportLoadId, loadId)) {
      this.editor.exportButton.disabled = false;
    }
  }

  async onUnloadFile(file: TFile): Promise<void> {
    this.disableExport();
    await super.onUnloadFile(file);
  }

  private disableExport(): void {
    this.editor.exportLoadId += 1;
    if (this.editor.exportButton) this.editor.exportButton.disabled = true;
  }

  async onOpen(): Promise<void> {
    await super.onOpen();
    this.contentEl.empty();
    this.contentEl.addClass("team-core-om-view");

    this.editor.setupScope();
    this.editor.hud.buildShell();
    window.addEventListener("paste", this.onWindowPaste, true);
    window.addEventListener("pointermove", this.editor.dnd.onWindowPointerMove);
    window.addEventListener("pointerup", this.editor.dnd.onWindowPointerUp);
  }

  async onClose(): Promise<void> {
    this.disableExport();
    this.editor.exportButton = null;
    this.editor.teardownInlineEditor();
    window.removeEventListener("paste", this.onWindowPaste, true);
    window.removeEventListener("pointermove", this.editor.dnd.onWindowPointerMove);
    window.removeEventListener("pointerup", this.editor.dnd.onWindowPointerUp);
    this.editor.dnd.clearDragVisuals();
    await super.onClose();
  }
}
