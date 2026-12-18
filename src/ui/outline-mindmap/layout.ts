import { setIcon } from "obsidian";
import { OUTLINE_ROOT_ID, composeHeadingEditorText, countOutlineStats, type OutlineNode } from "../../outline-mindmap-parser";
import { isNativeSuggestOpen, mountNativeMarkdownEditor } from "../native-editor";
import type { OutlineEditor } from "./editor";
import { OutlineImageLightboxModal } from "./modals";

export interface LayoutBox {
  id: string;
  node: OutlineNode | null; // null represents root
  depth: number;
  x: number;
  y: number;
  width: number;
  height: number;
  parentId: string | null;
}

export class OutlineLayout {
  constructor(private readonly editor: OutlineEditor) {}

  applyTransform(): void {
    if (!this.editor.worldEl) return;
    this.editor.worldEl.style.transform = `translate(${Math.round(this.editor.tx)}px, ${Math.round(this.editor.ty)}px) scale(${this.editor.scale.toFixed(4)})`;
    if (this.editor.zoomLabelEl) this.editor.zoomLabelEl.setText(`${Math.round(this.editor.scale * 100)}%`);
    this.editor.positionImeSink();
  }

  zoomBy(factor: number): void {
    const rect = this.editor.viewportEl?.getBoundingClientRect();
    if (!rect) return;
    this.zoomAt(factor, rect.width / 2, rect.height / 2);
  }

  zoomAt(factor: number, cx: number, cy: number): void {
    const nextScale = Math.max(0.3, Math.min(2.2, this.editor.scale * factor));
    const ratio = nextScale / this.editor.scale;
    this.editor.tx = cx - (cx - this.editor.tx) * ratio;
    this.editor.ty = cy - (cy - this.editor.ty) * ratio;
    this.editor.scale = nextScale;
    this.applyTransform();
  }

  fitToView(): void {
    const rect = this.editor.viewportEl?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0 || this.editor.boxes.size === 0) {
      this.editor.tx = 48;
      this.editor.ty = 80;
      this.editor.scale = 1;
      this.applyTransform();
      return;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const box of this.editor.boxes.values()) {
      minX = Math.min(minX, box.x);
      minY = Math.min(minY, box.y);
      maxX = Math.max(maxX, box.x + box.width);
      maxY = Math.max(maxY, box.y + box.height);
    }
    const pad = 48;
    const contentW = Math.max(1, maxX - minX);
    const contentH = Math.max(1, maxY - minY);
    const fitScale = Math.min(1.05, Math.max(0.35, Math.min((rect.width - pad * 2) / contentW, (rect.height - pad * 2) / contentH)));
    this.editor.scale = fitScale;
    this.editor.tx = Math.max(pad, (rect.width - contentW * fitScale) / 2) - minX * fitScale;
    this.editor.ty = Math.max(pad, (rect.height - contentH * fitScale) / 2) - minY * fitScale;
    this.applyTransform();
  }

  ensureSelectedVisible(): void {
    const rect = this.editor.viewportEl?.getBoundingClientRect();
    const box = this.editor.boxes.get(this.editor.selectedId);
    if (!rect || !box || rect.width === 0 || rect.height === 0) return;
    const pad = 44;
    const left = box.x * this.editor.scale + this.editor.tx;
    const right = (box.x + box.width) * this.editor.scale + this.editor.tx;
    const top = box.y * this.editor.scale + this.editor.ty;
    const bottom = (box.y + box.height) * this.editor.scale + this.editor.ty;
    let changed = false;
    if (left < pad) { this.editor.tx += pad - left; changed = true; }
    else if (right > rect.width - pad) { this.editor.tx -= right - (rect.width - pad); changed = true; }
    if (top < pad) { this.editor.ty += pad - top; changed = true; }
    else if (bottom > rect.height - pad) { this.editor.ty -= bottom - (rect.height - pad); changed = true; }
    if (changed) this.applyTransform();
  }

  private measureNodeSize(node: OutlineNode | null): { width: number; height: number } {
    if (!node) {
      const hasNote = Boolean(this.editor.doc.preambleBody.trim());
      return { width: 220, height: hasNote ? 66 : 48 };
    }
    if (node.kind === "image") {
      const hasNote = Boolean(node.note.trim());
      return { width: 210, height: hasNote ? 168 : 136 };
    }
    if (node.id === this.editor.editingId) {
      return { width: 440, height: 172 };
    }
    const hasNote = Boolean(node.note.trim());
    const textLen = node.title.length;
    const width = Math.max(180, Math.min(280, 110 + textLen * 11));
    return { width, height: hasNote ? 74 : 44 };
  }

  layoutTree(): LayoutBox[] {
    const H_GAP = 64;
    const V_GAP = 16;
    const result: LayoutBox[] = [];
    this.editor.boxes.clear();

    const subtreeHeight = (node: OutlineNode | null): number => {
      const own = this.measureNodeSize(node).height;
      const children = node ? (this.editor.collapsedIds.has(node.id) ? [] : node.children) : this.editor.doc.children;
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
      const children = node ? (this.editor.collapsedIds.has(node.id) ? [] : node.children) : this.editor.doc.children;
      const span = subtreeHeight(node);
      const y = topY + (span - size.height) / 2;

      const box: LayoutBox = { id, node, depth, x, y, width: size.width, height: size.height, parentId };
      result.push(box);
      this.editor.boxes.set(id, box);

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

  renderAll(): void {
    if (!this.editor.nodesLayerEl || !this.editor.edgesSvgEl) return;
    this.editor.teardownInlineEditor();
    const stats = countOutlineStats(this.editor.doc);
    if (this.editor.statsEl) this.editor.statsEl.setText(`${stats.headings} 标题 · ${stats.images} 图片`);

    const boxes = this.layoutTree();
    this.editor.nodesLayerEl.empty();
    this.editor.nodeElements.clear();

    // Render SVG Bezier connectors
    const svgNs = "http://www.w3.org/2000/svg";
    while (this.editor.edgesSvgEl.firstChild) this.editor.edgesSvgEl.removeChild(this.editor.edgesSvgEl.firstChild);

    let maxX = 400;
    let maxY = 400;
    for (const box of boxes) {
      maxX = Math.max(maxX, box.x + box.width + 120);
      maxY = Math.max(maxY, box.y + box.height + 120);
      if (!box.parentId) continue;
      const parentBox = this.editor.boxes.get(box.parentId);
      if (!parentBox) continue;
      const x1 = parentBox.x + parentBox.width;
      const y1 = parentBox.y + parentBox.height / 2;
      const x2 = box.x;
      const y2 = box.y + box.height / 2;
      const midX = (x1 + x2) / 2;
      const path = document.createElementNS(svgNs, "path");
      path.setAttribute("d", `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`);
      path.setAttribute("class", box.node?.kind === "image" ? "team-core-om-edge is-image-edge" : "team-core-om-edge");
      this.editor.edgesSvgEl.appendChild(path);
    }
    this.editor.edgesSvgEl.setAttribute("width", String(maxX));
    this.editor.edgesSvgEl.setAttribute("height", String(maxY));

    // Render HTML node cards
    for (const box of boxes) {
      const card = this.renderNodeCard(box);
      this.editor.nodesLayerEl.appendChild(card);
      this.editor.nodeElements.set(box.id, card);
    }
    this.applyTransform();
    this.editor.hud.renderHud();
  }

  private renderNodeCard(box: LayoutBox): HTMLElement {
    const isRoot = box.node === null;
    const isSelected = box.id === this.editor.selectedId;
    const isEditing = box.id === this.editor.editingId;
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
      if (this.editor.editingId && this.editor.editingId !== box.id) {
        this.editor.finishInlineEdit(true);
      }
      const target = event.target as HTMLElement | null;
      if (target && (target.closest("button") || target.closest("input"))) return;
      event.stopPropagation();
      if (this.editor.selectedId !== box.id) {
        this.editor.selectedId = box.id;
        this.renderSelectionOnly();
      }
      this.editor.focusCanvas();
      if (!isRoot) {
        this.editor.dnd.dragCandidateId = box.id;
        this.editor.dnd.dragStartX = event.clientX;
        this.editor.dnd.dragStartY = event.clientY;
      }
    });

    if (isRoot) {
      const row = el.createDiv({ cls: "team-core-om-node-row" });
      const titleSpan = row.createSpan({ cls: "team-core-om-root-title", text: this.editor.view.file?.basename ?? "未命名笔记" });
      titleSpan.addEventListener("dblclick", (event) => {
        event.stopPropagation();
        this.editor.openNoteModalFor(OUTLINE_ROOT_ID);
      });
      this.appendNoteButton(row, OUTLINE_ROOT_ID, Boolean(this.editor.doc.preambleBody.trim()), "编辑开头导语/备注 (E)");
      if (this.editor.doc.preambleBody.trim()) {
        el.createDiv({ cls: "team-core-om-note-preview", text: this.editor.doc.preambleBody.trim().replace(/\s+/g, " ") });
      }
      return el;
    }

    const node = box.node!;
    if (node.kind === "image") {
      const thumbWrap = el.createDiv({ cls: "team-core-om-image-wrap" });
      const src = this.editor.resolveImageSrc(node.imageTarget);
      if (src) {
        const img = thumbWrap.createEl("img", { cls: "team-core-om-thumb" });
        img.src = src;
        img.alt = node.title;
        img.draggable = false;
        thumbWrap.addEventListener("dblclick", (event) => {
          event.stopPropagation();
          new OutlineImageLightboxModal(this.editor.view.app, node.title, src).open();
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
          new OutlineImageLightboxModal(this.editor.view.app, node.title, src).open();
        });
      }
      this.appendNoteButton(actions, node.id, Boolean(node.note.trim()), "编辑图片说明/备注 (E)");
      if (node.note.trim()) {
        el.createDiv({ cls: "team-core-om-note-preview", text: node.note.trim().replace(/\s+/g, " ") });
      }
      return el;
    }

    // Heading node
    const level = Math.max(1, Math.min(6, this.editor.doc.baseHeadingLevel + box.depth - 1));
    if (isEditing) {
      const headerRow = el.createDiv({ cls: "team-core-om-edit-header" });
      headerRow.createSpan({ cls: "team-core-om-level-pill", text: `H${level}` });
      headerRow.createSpan({ cls: "team-core-om-edit-hint", text: "第 1 行标题 · 后续行正文" });
      const doneBtn = headerRow.createEl("button", { cls: "team-core-om-edit-done-btn mod-cta", text: "完成" });
      doneBtn.type = "button";
      doneBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        this.editor.finishInlineEdit(true);
      });

      const editorHost = el.createDiv({
        cls: "team-core-om-inline-editor markdown-source-view mod-cm6 is-live-preview"
      });
      editorHost.addEventListener("wheel", (event) => {
        if (editorHost.scrollHeight > editorHost.clientHeight) {
          event.stopPropagation();
        }
      });
      const initialText = this.editor.editingDraft ?? composeHeadingEditorText(node);
      const hasBodyContent = initialText.includes("\n");
      const restoreCursor = this.editor.editingCursor;
      const mounted = mountNativeMarkdownEditor(this.editor.view.app, editorHost, {
        initialValue: initialText,
        sourceFile: this.editor.view.file
      });

      editorHost.addEventListener("paste", (event) => {
        const files = Array.from(event.clipboardData?.files ?? []).filter((file) => file.type.toLowerCase().startsWith("image/"));
        if (!files.length) return;
        event.preventDefault();
        event.stopPropagation();
        void this.editor.handleInlinePasteImages(node.id, files);
      }, true);

      editorHost.addEventListener("keydown", (event) => {
        event.stopPropagation();
        if (isNativeSuggestOpen()) return;
        if (event.key === "Escape") {
          event.preventDefault();
          this.editor.finishInlineEdit(true);
          return;
        }
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
          event.preventDefault();
          this.editor.finishInlineEdit(true);
          return;
        }
        if (event.key === "Enter" && event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey && !event.isComposing) {
          const ed = this.editor.activeInlineEditor?.editor;
          if (ed) {
            event.preventDefault();
            ed.replaceSelection("\n");
            const cur = ed.getCursor();
            ed.setCursor(cur);
            ed.scrollIntoView({ from: cur, to: cur }, true);
            this.editor.activeInlineEditor?.focus();
          }
          return;
        }
        if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey && !event.isComposing) {
          event.preventDefault();
          this.editor.finishInlineEdit(true);
          return;
        }
        if (event.key === "Tab" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.isComposing) {
          const ed = this.editor.activeInlineEditor?.editor;
          const onFirstLine = ed ? ed.getCursor().line === 0 : true;
          if (onFirstLine) {
            event.preventDefault();
            this.editor.finishInlineEdit(true);
            this.editor.addChildNode();
          }
        }
      }, true);

      if (mounted) {
        this.editor.activeInlineEditor = mounted;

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
        this.editor.activeInlineFallback = ta;
        window.setTimeout(() => {
          ta.focus();
          if (!node.note) ta.select();
        }, 15);
      }

      if (node.children.length > 0) {
        const collapsed = this.editor.collapsedIds.has(node.id);
        const toggleBtn = el.createEl("button", {
          cls: collapsed ? "team-core-om-collapse-btn is-collapsed" : "team-core-om-collapse-btn",
          text: collapsed ? `+${node.children.length}` : "−",
          attr: { title: collapsed ? "展开子节点" : "折叠子节点" }
        });
        toggleBtn.type = "button";
        toggleBtn.addEventListener("click", (event) => {
          event.stopPropagation();
          this.editor.toggleCollapseAnchored(node.id);
        });
      }
      return el;
    }

    const row = el.createDiv({ cls: "team-core-om-node-row" });
    row.createSpan({ cls: "team-core-om-level-pill", text: `H${level}` });

    const titleEl = row.createSpan({ cls: "team-core-om-heading-title", text: node.title || "未命名标题" });
    titleEl.addEventListener("dblclick", (event) => {
      event.stopPropagation();
      this.editor.selectedId = node.id;
      this.editor.editingId = node.id;
      this.editor.editingDraft = null;
      this.editor.editingCursor = null;
      this.renderAll();
    });

    const actions = row.createDiv({ cls: "team-core-om-node-actions" });
    this.appendNoteButton(actions, node.id, Boolean(node.note.trim()), "编辑标题与正文 (E / 双击)");

    if (node.children.length > 0) {
      const collapsed = this.editor.collapsedIds.has(node.id);
      const toggleBtn = el.createEl("button", {
        cls: collapsed ? "team-core-om-collapse-btn is-collapsed" : "team-core-om-collapse-btn",
        text: collapsed ? `+${node.children.length}` : "−",
        attr: { title: collapsed ? "展开子节点" : "折叠子节点" }
      });
      toggleBtn.type = "button";
      toggleBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        this.editor.toggleCollapseAnchored(node.id);
      });
    }

    if (node.note.trim()) {
      const preview = el.createDiv({ cls: "team-core-om-note-preview", text: node.note.trim().replace(/\s+/g, " ") });
      preview.addEventListener("dblclick", (event) => {
        event.stopPropagation();
        this.editor.selectedId = node.id;
        this.editor.editingId = node.id;
        this.editor.editingDraft = null;
        this.editor.editingCursor = null;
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
      this.editor.selectedId = id;
      this.editor.openNoteModalFor(id);
    });
  }

  private renderSelectionOnly(): void {
    for (const [id, el] of this.editor.nodeElements) {
      if (id === this.editor.selectedId) el.addClass("is-selected");
      else el.removeClass("is-selected");
    }
    this.editor.positionImeSink();
    this.editor.hud.renderHud();
  }
}
