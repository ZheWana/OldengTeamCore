export type OutlineNodeKind = "heading" | "image";

export interface OutlineNode {
  id: string;
  kind: OutlineNodeKind;
  title: string;
  imageRaw?: string;
  imageTarget?: string;
  note: string;
  children: OutlineNode[];
}

export interface OutlineDocument {
  frontmatterLines: string[];
  baseHeadingLevel: number;
  preambleBody: string;
  children: OutlineNode[];
  eol: "\n" | "\r\n";
}

export const OUTLINE_ROOT_ID = "__outline_root__";

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif", "ico"]);

let nextOutlineNodeSeq = 1;

export function createOutlineNodeId(): string {
  nextOutlineNodeSeq += 1;
  return `om-${Date.now().toString(36)}-${nextOutlineNodeSeq.toString(36)}`;
}

export function isImageTarget(target: string): boolean {
  const clean = target.trim().replace(/^<|>$/g, "").split(/[?#]/)[0] ?? "";
  const dot = clean.lastIndexOf(".");
  if (dot < 0) return false;
  return IMAGE_EXTENSIONS.has(clean.slice(dot + 1).toLowerCase());
}

function basenameFromTarget(target: string): string {
  const clean = target.trim().replace(/^<|>$/g, "").split(/[?#]/)[0] ?? "";
  const parts = clean.split("/");
  return parts[parts.length - 1] || clean;
}

export function parseStandaloneImageLine(line: string): { raw: string; target: string; label: string } | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  const wiki = /^!\[\[([^\]|]+?)(?:\|([^\]]*))?\]\]$/.exec(trimmed);
  if (wiki) {
    const target = wiki[1].trim();
    if (!isImageTarget(target)) return null;
    const alias = wiki[2]?.trim() ?? "";
    const label = alias && !/^\d+(?:x\d+)?$/i.test(alias) ? alias : basenameFromTarget(target);
    return { raw: trimmed, target, label };
  }

  const md = /^!\[([^\]]*)\]\(([^)\n]+)\)$/.exec(trimmed);
  if (md) {
    const alt = md[1].trim();
    const rawDest = md[2].trim();
    const target = rawDest.replace(/\s+"[^"]*"$/, "").replace(/^<|>$/g, "").trim();
    if (!target) return null;
    if (!isImageTarget(target) && !/^https?:\/\//i.test(target)) return null;
    return { raw: trimmed, target, label: alt || basenameFromTarget(target) };
  }

  return null;
}

function trimBlankEdges(lines: string[]): string {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === "") start += 1;
  while (end > start && lines[end - 1].trim() === "") end -= 1;
  return lines.slice(start, end).join("\n");
}

function appendNoteLine(target: { note: string }, lines: string[]): void {
  const text = trimBlankEdges(lines);
  if (!text) return;
  target.note = target.note ? `${target.note}\n\n${text}` : text;
}

export function parseOutlineMarkdown(raw: string): OutlineDocument {
  const eol: "\n" | "\r\n" = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.replace(/\r\n/g, "\n").split("\n");

  const frontmatterLines: string[] = [];
  let cursor = 0;
  if (lines[0]?.trim() === "---") {
    let closeIdx = -1;
    for (let i = 1; i < lines.length; i += 1) {
      const t = lines[i].trim();
      if (t === "---" || t === "...") {
        closeIdx = i;
        break;
      }
    }
    if (closeIdx > 0) {
      for (let i = 0; i <= closeIdx; i += 1) frontmatterLines.push(lines[i]);
      cursor = closeIdx + 1;
    }
  }

  const rootChildren: OutlineNode[] = [];
  const rootHolder = { note: "" };
  const stack: Array<{ level: number; node: OutlineNode }> = [];
  let activeNoteTarget: { note: string } = rootHolder;
  let activeBuffer: string[] = [];
  let minHeadingLevel = 7;

  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  const flushBuffer = () => {
    if (activeBuffer.length) {
      appendNoteLine(activeNoteTarget, activeBuffer);
      activeBuffer = [];
    }
  };

  for (let i = cursor; i < lines.length; i += 1) {
    const line = lines[i];

    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && line.trim().length === marker.length) {
        inFence = false;
      }
      activeBuffer.push(line);
      continue;
    }

    if (inFence) {
      activeBuffer.push(line);
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.*?)\s*$/.exec(line);
    if (headingMatch) {
      flushBuffer();
      const level = headingMatch[1].length;
      if (level < minHeadingLevel) minHeadingLevel = level;
      const node: OutlineNode = {
        id: createOutlineNodeId(),
        kind: "heading",
        title: headingMatch[2].trim(),
        note: "",
        children: []
      };
      while (stack.length > 0 && stack[stack.length - 1].level >= level) {
        stack.pop();
      }
      if (stack.length === 0) {
        rootChildren.push(node);
      } else {
        stack[stack.length - 1].node.children.push(node);
      }
      stack.push({ level, node });
      activeNoteTarget = node;
      continue;
    }

    const image = parseStandaloneImageLine(line);
    if (image) {
      flushBuffer();
      const imageNode: OutlineNode = {
        id: createOutlineNodeId(),
        kind: "image",
        title: image.label,
        imageRaw: image.raw,
        imageTarget: image.target,
        note: "",
        children: []
      };
      if (stack.length === 0) {
        rootChildren.push(imageNode);
      } else {
        stack[stack.length - 1].node.children.push(imageNode);
      }
      activeNoteTarget = imageNode;
      continue;
    }

    activeBuffer.push(line);
  }
  flushBuffer();

  const baseHeadingLevel = minHeadingLevel <= 6 ? minHeadingLevel : 2;
  return {
    frontmatterLines,
    baseHeadingLevel,
    preambleBody: rootHolder.note,
    children: rootChildren,
    eol
  };
}

export function serializeOutlineMarkdown(doc: OutlineDocument): string {
  const blocks: string[] = [];

  if (doc.frontmatterLines.length > 0) {
    blocks.push(doc.frontmatterLines.join("\n"));
  }
  if (doc.preambleBody.trim()) {
    blocks.push(doc.preambleBody.trim());
  }

  const emitNode = (node: OutlineNode, depth: number): void => {
    if (node.kind === "heading") {
      const level = Math.max(1, Math.min(6, doc.baseHeadingLevel + depth - 1));
      const title = node.title.trim() || "未命名标题";
      blocks.push(`${"#".repeat(level)} ${title}`);
      if (node.note.trim()) {
        blocks.push(node.note.trim());
      }
      for (const child of node.children) {
        emitNode(child, depth + 1);
      }
    } else {
      const raw = node.imageRaw?.trim() || (node.imageTarget ? `![[${node.imageTarget}]]` : "");
      if (raw) blocks.push(raw);
      if (node.note.trim()) {
        blocks.push(node.note.trim());
      }
    }
  };

  for (const child of doc.children) {
    emitNode(child, 1);
  }

  if (!blocks.length) return "";
  const joined = `${blocks.join("\n\n")}\n`;
  return doc.eol === "\r\n" ? joined.replace(/\n/g, "\r\n") : joined;
}

export function cloneOutlineDocument(doc: OutlineDocument): OutlineDocument {
  const cloneNode = (node: OutlineNode): OutlineNode => ({
    ...node,
    children: node.children.map(cloneNode)
  });
  return {
    frontmatterLines: [...doc.frontmatterLines],
    baseHeadingLevel: doc.baseHeadingLevel,
    preambleBody: doc.preambleBody,
    children: doc.children.map(cloneNode),
    eol: doc.eol
  };
}

export interface NodeLocation {
  node: OutlineNode;
  parent: OutlineNode | null;
  siblings: OutlineNode[];
  index: number;
  depth: number;
}

export function findOutlineNode(doc: OutlineDocument, id: string): NodeLocation | null {
  const walk = (list: OutlineNode[], parent: OutlineNode | null, depth: number): NodeLocation | null => {
    for (let i = 0; i < list.length; i += 1) {
      const node = list[i];
      if (node.id === id) return { node, parent, siblings: list, index: i, depth };
      const nested = walk(node.children, node, depth + 1);
      if (nested) return nested;
    }
    return null;
  };
  return walk(doc.children, null, 1);
}

export function isOutlineDescendant(ancestor: OutlineNode, candidateId: string): boolean {
  if (ancestor.id === candidateId) return true;
  return ancestor.children.some((child) => isOutlineDescendant(child, candidateId));
}

export function insertOutlineSiblingAfter(doc: OutlineDocument, targetId: string, newNode: OutlineNode): boolean {
  if (targetId === OUTLINE_ROOT_ID) {
    doc.children.push(newNode);
    return true;
  }
  const loc = findOutlineNode(doc, targetId);
  if (!loc) return false;
  loc.siblings.splice(loc.index + 1, 0, newNode);
  return true;
}

export function insertOutlineChild(doc: OutlineDocument, parentId: string, newNode: OutlineNode): boolean {
  if (parentId === OUTLINE_ROOT_ID) {
    doc.children.push(newNode);
    return true;
  }
  const loc = findOutlineNode(doc, parentId);
  if (!loc) return false;
  if (loc.node.kind === "image") {
    // Images cannot own child headings/images; insert right after the image under its parent.
    loc.siblings.splice(loc.index + 1, 0, newNode);
    return true;
  }
  loc.node.children.push(newNode);
  return true;
}

export function removeOutlineNode(doc: OutlineDocument, id: string): OutlineNode | null {
  const loc = findOutlineNode(doc, id);
  if (!loc) return null;
  const [removed] = loc.siblings.splice(loc.index, 1);
  return removed ?? null;
}

export function moveOutlineNode(
  doc: OutlineDocument,
  draggedId: string,
  targetId: string,
  position: "before" | "after" | "inside"
): boolean {
  if (draggedId === OUTLINE_ROOT_ID || draggedId === targetId) return false;
  const draggedLoc = findOutlineNode(doc, draggedId);
  if (!draggedLoc) return false;

  if (targetId === OUTLINE_ROOT_ID) {
    if (position !== "inside") return false;
    draggedLoc.siblings.splice(draggedLoc.index, 1);
    doc.children.push(draggedLoc.node);
    return true;
  }

  const targetLocBefore = findOutlineNode(doc, targetId);
  if (!targetLocBefore) return false;
  if (isOutlineDescendant(draggedLoc.node, targetId)) return false;
  if (position === "inside" && targetLocBefore.node.kind === "image") return false;

  // Remove dragged node first, then re-locate target so indices stay exact.
  const [dragged] = draggedLoc.siblings.splice(draggedLoc.index, 1);
  const targetLoc = findOutlineNode(doc, targetId);
  if (!targetLoc) {
    draggedLoc.siblings.splice(draggedLoc.index, 0, dragged);
    return false;
  }

  if (position === "inside") {
    targetLoc.node.children.push(dragged);
  } else if (position === "before") {
    targetLoc.siblings.splice(targetLoc.index, 0, dragged);
  } else {
    targetLoc.siblings.splice(targetLoc.index + 1, 0, dragged);
  }
  return true;
}

export function moveOutlineNodeByOffset(doc: OutlineDocument, id: string, delta: -1 | 1): boolean {
  if (id === OUTLINE_ROOT_ID) return false;
  const loc = findOutlineNode(doc, id);
  if (!loc) return false;
  const nextIndex = loc.index + delta;
  if (nextIndex < 0 || nextIndex >= loc.siblings.length) return false;
  const [item] = loc.siblings.splice(loc.index, 1);
  loc.siblings.splice(nextIndex, 0, item);
  return true;
}

/** Demote node into its previous sibling heading (Alt+Right). */
export function indentOutlineNode(doc: OutlineDocument, id: string): boolean {
  if (id === OUTLINE_ROOT_ID) return false;
  const loc = findOutlineNode(doc, id);
  if (!loc || loc.index <= 0) return false;
  for (let i = loc.index - 1; i >= 0; i -= 1) {
    const candidate = loc.siblings[i];
    if (candidate.kind === "heading") {
      const [item] = loc.siblings.splice(loc.index, 1);
      candidate.children.push(item);
      return true;
    }
  }
  return false;
}

/** Promote node out of its parent heading to sit right after parent (Alt+Left). */
export function outdentOutlineNode(doc: OutlineDocument, id: string): boolean {
  if (id === OUTLINE_ROOT_ID) return false;
  const loc = findOutlineNode(doc, id);
  if (!loc || !loc.parent) return false;
  const parentLoc = findOutlineNode(doc, loc.parent.id);
  if (!parentLoc) return false;
  const [item] = loc.siblings.splice(loc.index, 1);
  parentLoc.siblings.splice(parentLoc.index + 1, 0, item);
  return true;
}

export function countOutlineStats(doc: OutlineDocument): { headings: number; images: number } {
  let headings = 0;
  let images = 0;
  const walk = (list: OutlineNode[]) => {
    for (const node of list) {
      if (node.kind === "heading") headings += 1;
      else images += 1;
      walk(node.children);
    }
  };
  walk(doc.children);
  return { headings, images };
}

/**
 * Split a unified heading editor buffer where line 1 is the heading title
 * and subsequent lines are body prose (with any standalone image lines outside
 * code fences automatically extracted into image child nodes).
 */
export function splitHeadingEditorText(raw: string): {
  title: string;
  note: string;
  extractedImages: OutlineNode[];
} {
  const normalized = raw.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const title = (lines[0] ?? "").trim();
  const restLines = lines.slice(1);

  const noteHolder = { note: "" };
  const extractedImages: OutlineNode[] = [];
  let activeTarget: { note: string } = noteHolder;
  let buffer: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  const flush = () => {
    if (buffer.length) {
      appendNoteLine(activeTarget, buffer);
      buffer = [];
    }
  };

  for (const line of restLines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && line.trim().length === marker.length) {
        inFence = false;
      }
      buffer.push(line);
      continue;
    }
    if (inFence) {
      buffer.push(line);
      continue;
    }
    const img = parseStandaloneImageLine(line);
    if (img) {
      flush();
      const imageNode: OutlineNode = {
        id: createOutlineNodeId(),
        kind: "image",
        title: img.label,
        imageRaw: img.raw,
        imageTarget: img.target,
        note: "",
        children: []
      };
      extractedImages.push(imageNode);
      activeTarget = imageNode;
      continue;
    }
    buffer.push(line);
  }
  flush();

  return {
    title,
    note: noteHolder.note,
    extractedImages
  };
}

/**
 * Reconstruct the unified editor buffer for a heading node:
 * line 1 is the heading title, followed by its body prose and all direct image
 * children (with their trailing notes) in exact Markdown order.
 */
export function composeHeadingEditorText(node: OutlineNode): string {
  const blocks: string[] = [];
  if (node.note.trim()) blocks.push(node.note.trim());
  for (const child of node.children) {
    if (child.kind !== "image") continue;
    const raw = child.imageRaw?.trim() || (child.imageTarget ? `![[${child.imageTarget}]]` : "");
    if (raw) blocks.push(raw);
    if (child.note.trim()) blocks.push(child.note.trim());
  }
  if (!blocks.length) return node.title;
  return `${node.title}\n\n${blocks.join("\n\n")}`;
}

/**
 * Apply edited unified heading text back to a heading node, deriving its title,
 * body prose, and direct image children directly from the Markdown content while
 * preserving all sub-heading children untouched.
 */
export function applyHeadingEditorText(node: OutlineNode, raw: string): boolean {
  const before = composeHeadingEditorText(node);
  const parsed = splitHeadingEditorText(raw);
  const nextTitle = parsed.title || node.title || "未命名标题";
  const subHeadings = node.children.filter((child) => child.kind === "heading");
  const prevImages = node.children.filter((child) => child.kind === "image");

  // Reuse existing image node IDs when raw image syntax matches in order
  const usedPrev = new Set<number>();
  const nextImages = parsed.extractedImages.map((img) => {
    const matchIdx = prevImages.findIndex((prev, idx) => !usedPrev.has(idx) && prev.imageRaw === img.imageRaw);
    if (matchIdx >= 0) {
      usedPrev.add(matchIdx);
      return { ...img, id: prevImages[matchIdx].id };
    }
    return img;
  });

  node.title = nextTitle;
  node.note = parsed.note;
  node.children = [...nextImages, ...subHeadings];
  return composeHeadingEditorText(node) !== before;
}
