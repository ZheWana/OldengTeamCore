import { Notice, setIcon } from "obsidian";
import { OUTLINE_ROOT_ID, composeHeadingEditorText, findOutlineNode } from "../../outline-mindmap-parser";
import type { OutlineEditor } from "./editor";

export class OutlineHud {
  constructor(private readonly editor: OutlineEditor) {}

  buildShell(): void {
    const toolbar = this.editor.view.contentEl.createDiv({ cls: "team-core-om-toolbar" });
    this.editor.toolbarEl = toolbar;

    const leftGroup = toolbar.createDiv({ cls: "team-core-om-toolbar-group" });
    this.addToolbarButton(leftGroup, "plus", "同级 (Enter)", "在当前节点下方新建同级标题 (Enter)", () => this.editor.addSiblingNode());
    this.addToolbarButton(leftGroup, "corner-down-right", "子级 (Tab)", "在当前标题下新建子标题 (Tab)", () => this.editor.addChildNode());
    this.addToolbarButton(leftGroup, "file-text", "编辑 (Space)", "用原生编辑器编辑当前节点标题与正文 (Space / Shift+Enter)", () => this.editor.handleSpaceOnSelected());
    this.addToolbarButton(leftGroup, "image-plus", "贴图", "可直接按 Ctrl+V 粘贴剪贴板截图，或点此选择本地图片", () => this.editor.pickLocalImageFile());
    this.addToolbarButton(leftGroup, "undo-2", "", "撤销 (Ctrl+Z)", () => this.editor.undo());
    this.addToolbarButton(leftGroup, "trash-2", "", "删除选中节点 (Delete)", () => this.editor.deleteSelectedNode());

    const centerGroup = toolbar.createDiv({ cls: "team-core-om-toolbar-group team-core-om-toolbar-stats" });
    this.editor.statsEl = centerGroup.createSpan({ cls: "team-core-om-stats-pill", text: "0 标题 · 0 图片" });

    const rightGroup = toolbar.createDiv({ cls: "team-core-om-toolbar-group" });
    this.addToolbarButton(rightGroup, "zoom-out", "", "缩小", () => this.editor.layout.zoomBy(0.85));
    this.editor.zoomLabelEl = rightGroup.createSpan({ cls: "team-core-om-zoom-label", text: "100%" });
    this.addToolbarButton(rightGroup, "zoom-in", "", "放大", () => this.editor.layout.zoomBy(1.18));
    this.addToolbarButton(rightGroup, "maximize-2", "适应", "适应画布", () => this.editor.layout.fitToView());
    this.editor.exportButton = this.addToolbarButton(rightGroup, "download", "导出", "导出大纲导图为高清 SVG", () => this.exportOutlineSvg());
    this.editor.exportButton.disabled = true;

    const switchBtn = rightGroup.createEl("button", { cls: "team-core-om-switch-btn mod-cta" });
    switchBtn.type = "button";
    const switchIcon = switchBtn.createSpan({ cls: "team-core-om-btn-icon" });
    setIcon(switchIcon, "file-edit");
    switchBtn.createSpan({ text: "切回 Markdown 撰文" });
    switchBtn.addEventListener("click", () => {
      if (this.editor.view.file) void this.editor.callbacks.onSwitchToMarkdown(this.editor.view.leaf, this.editor.view.file);
    });

    const viewport = this.editor.view.contentEl.createDiv({ cls: "team-core-om-viewport" });
    viewport.setAttr("tabindex", "0");
    this.editor.viewportEl = viewport;

    const world = viewport.createDiv({ cls: "team-core-om-world" });
    this.editor.worldEl = world;

    const svgNs = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNs, "svg");
    svg.setAttribute("class", "team-core-om-edges");
    world.appendChild(svg);
    this.editor.edgesSvgEl = svg;

    this.editor.nodesLayerEl = world.createDiv({ cls: "team-core-om-nodes" });

    this.editor.hudEl = viewport.createDiv({ cls: "team-core-om-hud" });
    this.editor.hudEl.addEventListener("pointerdown", (event) => event.stopPropagation());
    this.editor.hudEl.addEventListener("wheel", (event) => event.stopPropagation());

    // Hidden IME sink positioned over the selected node so CJK IME captures
    // even the very first keystroke when direct-typing on a selected heading.
    const imeSink = viewport.createEl("textarea", {
      cls: "team-core-om-ime-sink",
      attr: { tabindex: "0", "aria-hidden": "true", autocomplete: "off", spellcheck: "false" }
    });
    this.editor.imeSinkEl = imeSink;
    let imeComposing = false;
    const commitTypedPrefix = (text: string) => {
      imeSink.value = "";
      if (!text || this.editor.editingId || this.editor.selectedId === OUTLINE_ROOT_ID) return;
      const loc = findOutlineNode(this.editor.doc, this.editor.selectedId);
      if (!loc || loc.node.kind !== "heading") return;
      const existingComposed = composeHeadingEditorText(loc.node);
      const firstBreak = existingComposed.indexOf("\n");
      const bodyTail = firstBreak >= 0 ? existingComposed.slice(firstBreak) : "";
      this.editor.editingId = loc.node.id;
      this.editor.editingDraft = `${text}${bodyTail}`;
      this.editor.editingCursor = { line: 0, ch: text.length };
      this.editor.layout.renderAll();
      this.editor.layout.ensureSelectedVisible();
    };
    imeSink.addEventListener("compositionstart", () => {
      if (this.editor.editingId || this.editor.selectedId === OUTLINE_ROOT_ID) return;
      const loc = findOutlineNode(this.editor.doc, this.editor.selectedId);
      if (!loc || loc.node.kind !== "heading") return;
      imeComposing = true;
      this.editor.positionImeSink();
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
      if (this.editor.editingId) this.editor.finishInlineEdit(true);
      this.editor.focusCanvas();
      this.editor.dnd.isPanning = true;
      this.editor.dnd.panStartX = event.clientX;
      this.editor.dnd.panStartY = event.clientY;
      this.editor.dnd.panOrigTx = this.editor.tx;
      this.editor.dnd.panOrigTy = this.editor.ty;
      viewport.addClass("is-panning");
    });

    viewport.addEventListener("wheel", (event) => {
      event.preventDefault();
      const rect = viewport.getBoundingClientRect();
      const cx = event.clientX - rect.left;
      const cy = event.clientY - rect.top;
      const factor = event.deltaY < 0 ? 1.12 : 0.89;
      this.editor.layout.zoomAt(factor, cx, cy);
    }, { passive: false });
  }

  private exportOutlineSvg(): void {
    if (!this.editor.view.file || !this.editor.exportButton || this.editor.exportButton.disabled) return;
    const boxes = this.editor.layout.layoutTree();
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
        const p = this.editor.boxes.get(box.parentId);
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
        ? this.editor.view.file.basename
        : (isImg ? `🖼 ${box.node!.title}` : `H${Math.max(1, Math.min(6, this.editor.doc.baseHeadingLevel + box.depth - 1))}  ${box.node!.title}`);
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
    link.download = `${this.editor.view.file.basename}-导图.svg`;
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

  renderHud(): void {
    const hud = this.editor.hudEl;
    if (!hud) return;
    hud.empty();

    if (this.editor.hudCollapsed) {
      hud.addClass("is-collapsed");
      const expandBtn = hud.createEl("button", { cls: "team-core-om-hud-toggle", attr: { title: "展开操作指引" } });
      expandBtn.type = "button";
      const iconSpan = expandBtn.createSpan({ cls: "team-core-om-btn-icon" });
      setIcon(iconSpan, "keyboard");
      expandBtn.createSpan({ text: "按键指引" });
      expandBtn.addEventListener("click", () => {
        this.editor.hudCollapsed = false;
        this.renderHud();
      });
      return;
    }

    hud.removeClass("is-collapsed");
    let stateLabel = "导航模式";
    let stateKind: "editing" | "root" | "heading" | "image" = "root";
    const moves: Array<{ key: string; desc: string }> = [];

    if (this.editor.editingId) {
      stateLabel = "编辑模式 · 标题与正文";
      stateKind = "editing";
      moves.push(
        { key: "Enter", desc: "保存并退出" },
        { key: "Shift + Enter", desc: "换行写正文" },
        { key: "Tab", desc: "建子级（标题行）" },
        { key: "Ctrl + V", desc: "贴图并同步下级" }
      );
    } else if (this.editor.selectedId === OUTLINE_ROOT_ID) {
      stateLabel = "根节点 · 导航";
      stateKind = "root";
      moves.push(
        { key: "Tab / Enter", desc: "新建一级标题" },
        { key: "Shift + Enter", desc: "编辑开头导语" },
        { key: "Ctrl + V", desc: "贴图到根下" },
        { key: "Ctrl + E", desc: "切回 Markdown" }
      );
    } else {
      const loc = findOutlineNode(this.editor.doc, this.editor.selectedId);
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
      this.editor.hudCollapsed = true;
      this.renderHud();
    });

    const list = hud.createDiv({ cls: "team-core-om-hud-list" });
    for (const move of moves) {
      const row = list.createDiv({ cls: "team-core-om-hud-row" });
      row.createEl("kbd", { cls: "team-core-om-hud-key", text: move.key });
      row.createSpan({ cls: "team-core-om-hud-desc", text: move.desc });
    }
  }
}
