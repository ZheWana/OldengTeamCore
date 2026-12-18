import { OUTLINE_ROOT_ID, findOutlineNode, isOutlineDescendant, moveOutlineNode } from "../../outline-mindmap-parser";
import type { OutlineEditor } from "./editor";

type DropPosition = "before" | "after" | "inside";

export class OutlineDrag {
  constructor(private readonly editor: OutlineEditor) {}

  // Pan state
  isPanning = false;
  panStartX = 0;
  panStartY = 0;
  panOrigTx = 0;
  panOrigTy = 0;

  // Drag-and-drop state
  dragCandidateId: string | null = null;
  dragStartX = 0;
  dragStartY = 0;
  private activeDragId: string | null = null;
  private dragGhostEl: HTMLElement | null = null;
  private dropTargetId: string | null = null;
  private dropPosition: DropPosition | null = null;

  readonly onWindowPointerMove = (event: PointerEvent) => {
    if (this.isPanning) {
      this.editor.tx = this.panOrigTx + (event.clientX - this.panStartX);
      this.editor.ty = this.panOrigTy + (event.clientY - this.panStartY);
      this.editor.layout.applyTransform();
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

  readonly onWindowPointerUp = () => {
    if (this.isPanning) {
      this.isPanning = false;
      this.editor.viewportEl?.removeClass("is-panning");
    }
    if (this.activeDragId) {
      this.finishDrag();
    }
    this.dragCandidateId = null;
  };

  // --- Drag & drop ---

  private beginDrag(nodeId: string, clientX: number, clientY: number): void {
    const loc = findOutlineNode(this.editor.doc, nodeId);
    if (!loc) return;
    this.activeDragId = nodeId;
    this.editor.nodeElements.get(nodeId)?.addClass("is-dragging");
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

    const draggedLoc = findOutlineNode(this.editor.doc, this.activeDragId);
    if (!draggedLoc) return;

    for (const [id, el] of this.editor.nodeElements) {
      if (id === this.activeDragId) continue;
      const rect = el.getBoundingClientRect();
      if (clientX < rect.left - 8 || clientX > rect.right + 8 || clientY < rect.top - 6 || clientY > rect.bottom + 6) {
        continue;
      }
      if (id !== OUTLINE_ROOT_ID && isOutlineDescendant(draggedLoc.node, id)) continue;

      const targetBox = this.editor.boxes.get(id);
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
      this.editor.pushUndo();
      if (moveOutlineNode(this.editor.doc, draggedId, targetId, pos)) {
        if (pos === "inside") this.editor.collapsedIds.delete(targetId);
        this.editor.selectedId = draggedId;
        this.editor.commitChange();
      } else {
        this.editor.undoStack.pop();
      }
    }
  }

  private clearDropIndicators(): void {
    for (const el of this.editor.nodeElements.values()) {
      el.removeClass("is-drop-before", "is-drop-after", "is-drop-inside");
    }
  }

  clearDragVisuals(): void {
    this.clearDropIndicators();
    if (this.activeDragId) this.editor.nodeElements.get(this.activeDragId)?.removeClass("is-dragging");
    this.dragGhostEl?.remove();
    this.dragGhostEl = null;
    this.activeDragId = null;
    this.dropTargetId = null;
    this.dropPosition = null;
  }
}
