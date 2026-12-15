import { ItemView, Menu, Scope, TFile, WorkspaceLeaf, setIcon, setTooltip } from "obsidian";
import { AGENTS_GUIDE_PATH, PRIVATE_FOLDER } from "../constants";
import { isAssetPath, isPrivatePath } from "../vault";
import { MINDMAP_ICON, MINDMAP_VIEW_TYPE } from "./shared";

export { MINDMAP_VIEW_TYPE };

// addIcon has a 100-unit viewBox; draw in Lucide's 24-unit coordinate system.
export const MINDMAP_SVG = `<g transform="scale(${100 / 24})" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
  <path d="M7 12h10M8 12c5 0 2-8 7-8h2M8 12c5 0 2 8 7 8h2"/>
  <rect x="2" y="9.5" width="5" height="5" rx="1.5"/>
  <circle cx="19.5" cy="4" r="2.5"/><circle cx="19.5" cy="12" r="2.5"/><circle cx="19.5" cy="20" r="2.5"/>
</g>`;

const SVG_NS = "http://www.w3.org/2000/svg";
const BRANCH_COLORS = [
  "#f59e0b",
  "#8b5cf6",
  "#10b981",
  "#ef4444",
  "#0ea5e9",
  "#ec4899",
  "#14b8a6",
  "#f97316"
] as const;

const ROW_GAP = 36;
const LEVEL_GAP = 92;
const ROOT_X = 64;
const ROOT_Y_OFFSET = 56;
const MIN_SCALE = 0.2;
const MAX_SCALE = 2.6;
const DRAG_THRESHOLD_PX = 4;
const HIDDEN_ROOT_FILES = new Set([AGENTS_GUIDE_PATH.toLowerCase(), "claude.md"]);

interface MindmapNode {
  id: string;
  name: string;
  file: TFile | null;
  children: MindmapNode[];
  fileCount: number;
}

interface LayoutNode {
  node: MindmapNode;
  depth: number;
  branch: number;
  parent: LayoutNode | null;
  children: LayoutNode[];
  x: number;
  y: number;
  width: number;
  matched: boolean;
  onMatchPath: boolean;
}

function measureLabelWidth(text: string, isRoot: boolean, badgeText: string): number {
  const charUnits = [...text].reduce((sum, ch) => sum + ((ch.codePointAt(0) ?? 0) > 0xff ? 14 : 8.2), 0);
  const badgeUnits = badgeText ? badgeText.length * 7.5 + 26 : 0;
  const base = isRoot ? 56 : 36;
  return Math.max(isRoot ? 120 : 84, Math.ceil(base + charUnits * (isRoot ? 1.12 : 1) + badgeUnits));
}

function truncateLabel(text: string, maxChars = 34): string {
  const chars = [...text];
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

export class TeamCoreMindmapView extends ItemView {
  private svgEl: SVGSVGElement | null = null;
  private layerEl: SVGGElement | null = null;
  private searchInputEl: HTMLInputElement | null = null;
  private matchBadgeEl: HTMLElement | null = null;
  private focusChipEl: HTMLElement | null = null;
  private privateToggleEl: HTMLButtonElement | null = null;

  private rootNode: MindmapNode | null = null;
  private openState = new Map<string, boolean>();
  private focusFolderId = "";
  private includePrivate = false;
  private searchQuery = "";

  private scale = 1;
  private panX = 40;
  private panY = 40;
  private dragging = false;
  private movedDuringDrag = false;
  private dragStartClientX = 0;
  private dragStartClientY = 0;
  private dragStartPanX = 0;
  private dragStartPanY = 0;
  private activePointerId: number | null = null;

  private lastBounds = { minX: 0, minY: 0, maxX: 800, maxY: 600 };
  private layoutNodes: LayoutNode[] = [];
  private selectedNodePath: string | null = null;
  private refreshTimer: number | null = null;
  private resizeObserver: ResizeObserver | null = null;

  constructor(leaf: WorkspaceLeaf) {
    super(leaf);
  }

  getViewType(): string { return MINDMAP_VIEW_TYPE; }
  getDisplayText(): string { return "知识库导图"; }
  getIcon(): string { return MINDMAP_ICON; }

  onOpen(): Promise<void> {
    this.setupScope();
    this.buildShell();
    this.registerVaultListeners();
    this.rebuildTree(true);
    return Promise.resolve();
  }

  private setupScope(): void {
    this.scope = new Scope(this.app.scope);
    const isInputFocused = () => {
      const el = document.activeElement;
      return Boolean(el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA"));
    };
    this.scope.register([], "ArrowUp", (evt) => {
      if (isInputFocused()) return;
      evt.preventDefault();
      this.moveSelection("up");
      return false;
    });
    this.scope.register([], "ArrowDown", (evt) => {
      if (isInputFocused()) return;
      evt.preventDefault();
      this.moveSelection("down");
      return false;
    });
    this.scope.register([], "ArrowLeft", (evt) => {
      if (isInputFocused()) return;
      evt.preventDefault();
      this.moveSelection("left");
      return false;
    });
    this.scope.register([], "ArrowRight", (evt) => {
      if (isInputFocused()) return;
      evt.preventDefault();
      this.moveSelection("right");
      return false;
    });
    this.scope.register([], "Enter", (evt) => {
      if (isInputFocused()) return;
      evt.preventDefault();
      this.activateSelected(false);
      return false;
    });
    this.scope.register([], " ", (evt) => {
      if (isInputFocused()) return;
      evt.preventDefault();
      this.activateSelected(true);
      return false;
    });
    this.scope.register([], "0", (evt) => {
      if (isInputFocused()) return;
      evt.preventDefault();
      this.fitToView();
      return false;
    });
  }

  private moveSelection(dir: "up" | "down" | "left" | "right"): void {
    if (!this.layoutNodes.length) return;
    let current = this.layoutNodes.find((n) => n.node.id === this.selectedNodePath) ?? this.layoutNodes[0];
    if (!this.selectedNodePath) {
      this.selectedNodePath = current.node.id;
      this.draw();
      return;
    }
    if (dir === "left" && current.parent) {
      current = current.parent;
    } else if (dir === "right") {
      if (!current.node.file && !this.isNodeOpen(current.node, current.depth)) {
        this.openState.set(current.node.id, true);
        this.draw();
      }
      const firstChild = this.layoutNodes.find((n) => n.parent?.node.id === current.node.id);
      if (firstChild) current = firstChild;
    } else if (dir === "up" || dir === "down") {
      const siblings = this.layoutNodes.filter((n) => (n.parent?.node.id ?? null) === (current.parent?.node.id ?? null));
      const idx = siblings.findIndex((n) => n.node.id === current.node.id);
      const nextIdx = dir === "up" ? idx - 1 : idx + 1;
      if (nextIdx >= 0 && nextIdx < siblings.length) current = siblings[nextIdx];
    }
    this.selectedNodePath = current.node.id;
    this.draw();
  }

  private activateSelected(toggleOnly: boolean): void {
    const current = this.layoutNodes.find((n) => n.node.id === this.selectedNodePath);
    if (!current) return;
    if (current.node.file) {
      if (!toggleOnly) void this.app.workspace.getLeaf(false).openFile(current.node.file);
      return;
    }
    if (current.depth === 0) return;
    this.openState.set(current.node.id, !this.isNodeOpen(current.node, current.depth));
    this.draw();
  }

  onClose(): Promise<void> {
    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    return Promise.resolve();
  }

  private buildShell(): void {
    const container = this.contentEl;
    container.empty();
    container.addClass("team-core-mindmap-view");

    const toolbar = container.createDiv({ cls: "team-core-mindmap-toolbar" });
    const leftGroup = toolbar.createDiv({ cls: "team-core-mindmap-toolbar-group" });
    const searchWrap = leftGroup.createDiv({ cls: "team-core-mindmap-search-wrap" });
    const searchIcon = searchWrap.createSpan({ cls: "team-core-mindmap-search-icon" });
    setIcon(searchIcon, "search");
    const searchInput = searchWrap.createEl("input", {
      type: "search",
      placeholder: "搜索文件夹或笔记…",
      cls: "team-core-mindmap-search"
    });
    this.searchInputEl = searchInput;
    this.matchBadgeEl = searchWrap.createSpan({ cls: "team-core-mindmap-match-badge is-hidden" });

    searchInput.addEventListener("input", () => {
      this.searchQuery = searchInput.value.trim();
      this.draw();
    });
    searchInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && this.searchQuery) {
        event.preventDefault();
        this.focusFirstMatch();
      } else if (event.key === "Escape") {
        searchInput.value = "";
        this.searchQuery = "";
        this.draw();
      }
    });

    this.focusChipEl = leftGroup.createDiv({ cls: "team-core-mindmap-focus-chip is-hidden" });

    const rightGroup = toolbar.createDiv({ cls: "team-core-mindmap-toolbar-group" });
    this.addToolbarButton(rightGroup, "maximize-2", "适应屏幕", () => this.fitToView());
    this.addToolbarButton(rightGroup, "unfold-vertical", "全部展开", () => this.setAllFoldersOpen(true));
    this.addToolbarButton(rightGroup, "fold-vertical", "全部折叠", () => this.setAllFoldersOpen(false));
    this.privateToggleEl = this.addToolbarButton(rightGroup, "lock", `显示${PRIVATE_FOLDER}`, () => {
      this.includePrivate = !this.includePrivate;
      this.updatePrivateToggleState();
      this.rebuildTree(false);
    });
    this.updatePrivateToggleState();
    this.addToolbarButton(rightGroup, "refresh-cw", "刷新导图", () => this.rebuildTree(false));

    const canvasWrap = container.createDiv({ cls: "team-core-mindmap-canvas-wrap" });
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.classList.add("team-core-mindmap-svg");
    const layer = document.createElementNS(SVG_NS, "g");
    layer.classList.add("team-core-mindmap-layer");
    svg.appendChild(layer);
    canvasWrap.appendChild(svg);

    this.svgEl = svg;
    this.layerEl = layer;

    this.bindCanvasInteractions(svg);
    this.resizeObserver = new ResizeObserver(() => {
      if (!this.layoutNodes.length) return;
      this.applyTransform();
    });
    this.resizeObserver.observe(canvasWrap);
  }

  private addToolbarButton(parent: HTMLElement, icon: string, tooltip: string, onClick: () => void): HTMLButtonElement {
    const button = parent.createEl("button", { cls: "clickable-icon team-core-mindmap-btn" });
    button.type = "button";
    setIcon(button, icon);
    setTooltip(button, tooltip, { placement: "bottom" });
    button.setAttr("aria-label", tooltip);
    button.addEventListener("click", onClick);
    return button;
  }

  private updatePrivateToggleState(): void {
    if (!this.privateToggleEl) return;
    this.privateToggleEl.toggleClass("is-active", this.includePrivate);
    setIcon(this.privateToggleEl, this.includePrivate ? "unlock" : "lock");
    const tip = this.includePrivate ? `已显示${PRIVATE_FOLDER}（点击隐藏）` : `点击显示${PRIVATE_FOLDER}`;
    setTooltip(this.privateToggleEl, tip, { placement: "bottom" });
  }

  private registerVaultListeners(): void {
    const scheduleRefresh = () => {
      if (this.refreshTimer !== null) window.clearTimeout(this.refreshTimer);
      this.refreshTimer = window.setTimeout(() => {
        this.refreshTimer = null;
        this.rebuildTree(false);
      }, 350);
    };
    this.registerEvent(this.app.vault.on("create", scheduleRefresh));
    this.registerEvent(this.app.vault.on("delete", scheduleRefresh));
    this.registerEvent(this.app.vault.on("rename", scheduleRefresh));
  }

  private bindCanvasInteractions(svg: SVGSVGElement): void {
    svg.addEventListener("wheel", (event) => {
      event.preventDefault();
      const rect = svg.getBoundingClientRect();
      const mouseX = event.clientX - rect.left;
      const mouseY = event.clientY - rect.top;
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      const nextScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, this.scale * factor));
      if (nextScale === this.scale) return;
      const ratio = nextScale / this.scale;
      this.panX = mouseX - (mouseX - this.panX) * ratio;
      this.panY = mouseY - (mouseY - this.panY) * ratio;
      this.scale = nextScale;
      this.applyTransform();
    }, { passive: false });

    svg.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      this.dragging = true;
      this.movedDuringDrag = false;
      this.activePointerId = event.pointerId;
      this.dragStartClientX = event.clientX;
      this.dragStartClientY = event.clientY;
      this.dragStartPanX = this.panX;
      this.dragStartPanY = this.panY;
    });

    svg.addEventListener("pointermove", (event) => {
      if (!this.dragging || event.pointerId !== this.activePointerId) return;
      const dx = event.clientX - this.dragStartClientX;
      const dy = event.clientY - this.dragStartClientY;
      if (!this.movedDuringDrag && Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX) {
        this.movedDuringDrag = true;
        svg.classList.add("is-dragging");
        try { svg.setPointerCapture(event.pointerId); } catch { /* ignore */ }
      }
      if (!this.movedDuringDrag) return;
      this.panX = this.dragStartPanX + dx;
      this.panY = this.dragStartPanY + dy;
      this.applyTransform();
    });

    const endDrag = (event: PointerEvent) => {
      if (event.pointerId !== this.activePointerId) return;
      this.dragging = false;
      this.activePointerId = null;
      svg.classList.remove("is-dragging");
      try {
        if (svg.hasPointerCapture(event.pointerId)) svg.releasePointerCapture(event.pointerId);
      } catch { /* ignore */ }
    };
    svg.addEventListener("pointerup", endDrag);
    svg.addEventListener("pointercancel", endDrag);
  }

  private rebuildTree(shouldFit: boolean): void {
    const configDir = this.app.vault.configDir;
    const files = this.app.vault.getMarkdownFiles()
      .filter((file) => {
        const lower = file.path.toLowerCase();
        if (HIDDEN_ROOT_FILES.has(lower)) return false;
        if (file.path.startsWith(".team/") || file.path.startsWith(`${configDir}/`)) return false;
        if (isAssetPath(file.path)) return false;
        if (!this.includePrivate && isPrivatePath(file.path)) return false;
        return true;
      })
      .sort((a, b) => a.path.localeCompare(b.path, "zh-CN"));

    interface TempNode {
      id: string;
      name: string;
      file: TFile | null;
      folders: Map<string, TempNode>;
      files: TempNode[];
    }

    const rootTemp: TempNode = {
      id: "",
      name: this.app.vault.getName() || "知识库",
      file: null,
      folders: new Map(),
      files: []
    };

    for (const file of files) {
      const parts = file.path.split("/");
      let current = rootTemp;
      let prefix = "";
      for (let i = 0; i < parts.length - 1; i++) {
        const seg = parts[i];
        prefix = prefix ? `${prefix}/${seg}` : seg;
        let child = current.folders.get(seg);
        if (!child) {
          child = { id: prefix, name: seg, file: null, folders: new Map(), files: [] };
          current.folders.set(seg, child);
        }
        current = child;
      }
      current.files.push({
        id: file.path,
        name: file.basename,
        file,
        folders: new Map(),
        files: []
      });
    }

    const finalize = (temp: TempNode): MindmapNode => {
      const folderChildren = [...temp.folders.values()]
        .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))
        .map(finalize);
      const fileChildren = temp.files
        .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))
        .map((f): MindmapNode => ({ id: f.id, name: f.name, file: f.file, children: [], fileCount: 1 }));
      const children = [...folderChildren, ...fileChildren];
      const fileCount = temp.file ? 1 : children.reduce((sum, item) => sum + item.fileCount, 0);
      return { id: temp.id, name: temp.name, file: temp.file, children, fileCount };
    };

    this.rootNode = finalize(rootTemp);
    if (!this.openState.has("")) this.openState.set("", true);
    if (this.focusFolderId && !this.findNodeById(this.rootNode, this.focusFolderId)) {
      this.focusFolderId = "";
    }
    this.updateFocusChip();
    this.draw();
    if (shouldFit) {
      window.requestAnimationFrame(() => this.fitToView());
    }
  }

  private findNodeById(node: MindmapNode, targetId: string): MindmapNode | null {
    if (node.id === targetId) return node;
    for (const child of node.children) {
      const found = this.findNodeById(child, targetId);
      if (found) return found;
    }
    return null;
  }

  private isNodeOpen(node: MindmapNode, depth: number): boolean {
    if (depth === 0) return true;
    const saved = this.openState.get(node.id);
    if (saved !== undefined) return saved;
    return false;
  }

  private setAllFoldersOpen(open: boolean): void {
    const activeRoot = this.activeRootNode();
    if (!activeRoot) return;
    const visit = (node: MindmapNode, depth: number) => {
      if (!node.file && depth > 0) this.openState.set(node.id, open);
      for (const child of node.children) visit(child, depth + 1);
    };
    visit(activeRoot, 0);
    this.draw();
    window.requestAnimationFrame(() => this.fitToView());
  }

  private activeRootNode(): MindmapNode | null {
    if (!this.rootNode) return null;
    if (!this.focusFolderId) return this.rootNode;
    return this.findNodeById(this.rootNode, this.focusFolderId) ?? this.rootNode;
  }

  private updateFocusChip(): void {
    if (!this.focusChipEl) return;
    this.focusChipEl.empty();
    if (!this.focusFolderId) {
      this.focusChipEl.addClass("is-hidden");
      return;
    }
    this.focusChipEl.removeClass("is-hidden");
    this.focusChipEl.createSpan({ text: `聚焦：${this.focusFolderId}` });
    const resetBtn = this.focusChipEl.createEl("button", { text: "返回全库", cls: "team-core-mindmap-focus-reset" });
    resetBtn.type = "button";
    resetBtn.addEventListener("click", () => {
      this.focusFolderId = "";
      this.updateFocusChip();
      this.draw();
      window.requestAnimationFrame(() => this.fitToView());
    });
  }

  private draw(): void {
    const layer = this.layerEl;
    const activeRoot = this.activeRootNode();
    if (!layer || !activeRoot) return;
    while (layer.firstChild) layer.removeChild(layer.firstChild);

    const query = this.searchQuery.toLowerCase();
    const matchedIds = new Set<string>();
    const matchPathIds = new Set<string>();

    if (query) {
      const scanMatches = (node: MindmapNode): boolean => {
        const selfMatch = node.name.toLowerCase().includes(query) || node.id.toLowerCase().includes(query);
        let descendantMatch = false;
        for (const child of node.children) {
          if (scanMatches(child)) descendantMatch = true;
        }
        if (selfMatch) matchedIds.add(node.id);
        if (selfMatch || descendantMatch) {
          matchPathIds.add(node.id);
          return true;
        }
        return false;
      };
      scanMatches(activeRoot);
    }

    if (this.matchBadgeEl) {
      if (query) {
        this.matchBadgeEl.removeClass("is-hidden");
        this.matchBadgeEl.setText(`${matchedIds.size} 匹配`);
      } else {
        this.matchBadgeEl.addClass("is-hidden");
      }
    }

    const visible: LayoutNode[] = [];
    const buildLayout = (node: MindmapNode, depth: number, parent: LayoutNode | null, branch: number): LayoutNode => {
      const badge = node.file ? "" : `${node.fileCount}`;
      const label = truncateLabel(node.name);
      const item: LayoutNode = {
        node,
        depth,
        branch,
        parent,
        children: [],
        x: 0,
        y: 0,
        width: measureLabelWidth(label, depth === 0, badge),
        matched: matchedIds.has(node.id),
        onMatchPath: matchPathIds.has(node.id)
      };
      visible.push(item);
      const shouldExpand = depth === 0
        || this.isNodeOpen(node, depth)
        || (Boolean(query) && matchPathIds.has(node.id));
      if (shouldExpand && node.children.length) {
        node.children.forEach((child, index) => {
          item.children.push(buildLayout(child, depth + 1, item, depth === 0 ? index : branch));
        });
      }
      return item;
    };

    const tree = buildLayout(activeRoot, 0, null, 0);
    let leafRow = 0;
    const assignCoords = (item: LayoutNode): void => {
      item.x = item.parent ? item.parent.x + item.parent.width + LEVEL_GAP : ROOT_X;
      if (!item.children.length) {
        item.y = ROOT_Y_OFFSET + leafRow * ROW_GAP;
        leafRow += 1;
      } else {
        item.children.forEach(assignCoords);
        item.y = (item.children[0].y + item.children[item.children.length - 1].y) / 2;
      }
    };
    assignCoords(tree);
    this.layoutNodes = visible;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const item of visible) {
      minX = Math.min(minX, item.x - 16);
      minY = Math.min(minY, item.y - 24);
      maxX = Math.max(maxX, item.x + item.width + 24);
      maxY = Math.max(maxY, item.y + 24);
    }
    this.lastBounds = { minX, minY, maxX, maxY };

    const edgesGroup = document.createElementNS(SVG_NS, "g");
    const nodesGroup = document.createElementNS(SVG_NS, "g");
    layer.append(edgesGroup, nodesGroup);

    for (const item of visible) {
      if (!item.parent) continue;
      const color = BRANCH_COLORS[item.branch % BRANCH_COLORS.length];
      const startX = item.parent.x + item.parent.width;
      const startY = item.parent.y;
      const endX = item.x;
      const endY = item.y;
      const ctrlOffset = Math.max(36, (endX - startX) * 0.52);

      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("d", `M${startX},${startY} C${startX + ctrlOffset},${startY} ${endX - ctrlOffset},${endY} ${endX},${endY}`);
      path.setAttribute("stroke", color);
      path.setAttribute("stroke-width", item.depth === 1 ? "2.6" : "1.6");
      path.classList.add("team-core-mindmap-edge");
      if (query && !item.onMatchPath) path.classList.add("is-dimmed");
      edgesGroup.appendChild(path);
    }

    for (const item of visible) {
      const color = BRANCH_COLORS[item.branch % BRANCH_COLORS.length];
      const g = document.createElementNS(SVG_NS, "g");
      g.classList.add("team-core-mindmap-node");
      if (item.depth === 0) g.classList.add("is-root");
      else if (item.node.file) g.classList.add("is-file");
      else g.classList.add("is-folder");
      if (item.node.id === this.selectedNodePath) g.classList.add("is-selected");
      if (item.matched) g.classList.add("is-matched");
      else if (query && !item.onMatchPath) g.classList.add("is-dimmed");

      const rect = document.createElementNS(SVG_NS, "rect");
      const boxHeight = item.depth === 0 ? 38 : 28;
      rect.setAttribute("x", String(item.x));
      rect.setAttribute("y", String(item.y - boxHeight / 2));
      rect.setAttribute("width", String(item.width));
      rect.setAttribute("height", String(boxHeight));
      rect.setAttribute("rx", item.depth === 0 ? "19" : "8");
      if (item.depth > 0) rect.setAttribute("stroke", color);
      rect.classList.add("team-core-mindmap-box");

      const dot = document.createElementNS(SVG_NS, "circle");
      dot.setAttribute("cx", String(item.x + 12));
      dot.setAttribute("cy", String(item.y));
      dot.setAttribute("r", item.depth === 0 ? "5" : item.node.file ? "3.2" : "4.2");
      dot.setAttribute("fill", item.depth === 0 ? "var(--interactive-accent)" : color);

      const label = document.createElementNS(SVG_NS, "text");
      label.setAttribute("x", String(item.x + 23));
      label.setAttribute("y", String(item.y + (item.depth === 0 ? 5.5 : 4.5)));
      label.classList.add("team-core-mindmap-label");
      label.textContent = truncateLabel(item.node.name);

      g.append(rect, dot, label);

      if (!item.node.file) {
        const isOpen = item.depth === 0 || this.isNodeOpen(item.node, item.depth) || (Boolean(query) && item.onMatchPath);
        const badgeText = item.depth === 0 ? `${item.node.fileCount}` : `${item.node.fileCount} ${isOpen ? "−" : "+"}`;
        const badge = document.createElementNS(SVG_NS, "text");
        badge.setAttribute("x", String(item.x + item.width - 10));
        badge.setAttribute("y", String(item.y + 4));
        badge.setAttribute("text-anchor", "end");
        badge.classList.add("team-core-mindmap-count");
        badge.textContent = badgeText;
        g.appendChild(badge);
      }

      const title = document.createElementNS(SVG_NS, "title");
      title.textContent = item.node.file
        ? `${item.node.file.path}（点击打开，Ctrl/Cmd+点击在新标签页打开）`
        : `${item.node.id || item.node.name}（${item.node.fileCount} 篇笔记，点击展开/收起，右键聚焦此分支）`;
      g.appendChild(title);

      g.addEventListener("click", (event) => {
        if (this.movedDuringDrag) return;
        event.stopPropagation();
        if (item.node.file) {
          const openInNewTab = event.ctrlKey || event.metaKey || event.button === 1;
          void this.app.workspace.openLinkText(item.node.file.path, "", openInNewTab);
        } else if (item.depth > 0) {
          const currentlyOpen = this.isNodeOpen(item.node, item.depth);
          this.openState.set(item.node.id, !currentlyOpen);
          this.draw();
        }
      });

      if (!item.node.file && item.depth > 0) {
        g.addEventListener("contextmenu", (event) => {
          event.preventDefault();
          event.stopPropagation();
          const menu = new Menu();
          menu.addItem((mi) => mi.setTitle("聚焦此目录分支").setIcon("focus").onClick(() => {
            this.focusFolderId = item.node.id;
            this.openState.set(item.node.id, true);
            this.updateFocusChip();
            this.draw();
            window.requestAnimationFrame(() => this.fitToView());
          }));
          menu.addItem((mi) => mi.setTitle("展开此目录全部子节点").setIcon("unfold-vertical").onClick(() => {
            const openSubtree = (n: MindmapNode) => {
              if (!n.file) this.openState.set(n.id, true);
              n.children.forEach(openSubtree);
            };
            openSubtree(item.node);
            this.draw();
          }));
          menu.addItem((mi) => mi.setTitle("折叠此目录").setIcon("fold-vertical").onClick(() => {
            this.openState.set(item.node.id, false);
            this.draw();
          }));
          menu.showAtMouseEvent(event);
        });
      }

      nodesGroup.appendChild(g);
    }

    this.applyTransform();
  }

  private fitToView(): void {
    const svg = this.svgEl;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const contentWidth = Math.max(200, this.lastBounds.maxX - this.lastBounds.minX);
    const contentHeight = Math.max(120, this.lastBounds.maxY - this.lastBounds.minY);
    const pad = 40;
    const fitScale = Math.min((rect.width - pad * 2) / contentWidth, (rect.height - pad * 2) / contentHeight);
    this.scale = Math.max(MIN_SCALE, Math.min(1.15, fitScale));
    this.panX = (rect.width - contentWidth * this.scale) / 2 - this.lastBounds.minX * this.scale;
    this.panY = (rect.height - contentHeight * this.scale) / 2 - this.lastBounds.minY * this.scale;
    this.applyTransform();
  }

  private focusFirstMatch(): void {
    const target = this.layoutNodes.find((item) => item.matched);
    const svg = this.svgEl;
    if (!target || !svg) return;
    const rect = svg.getBoundingClientRect();
    this.scale = Math.max(this.scale, 1);
    this.panX = rect.width / 2 - (target.x + target.width / 2) * this.scale;
    this.panY = rect.height / 2 - target.y * this.scale;
    this.applyTransform();
  }

  private applyTransform(): void {
    if (!this.layerEl) return;
    this.layerEl.setAttribute("transform", `translate(${this.panX.toFixed(1)},${this.panY.toFixed(1)}) scale(${this.scale.toFixed(4)})`);
  }
}
