// Offsets use UTF-16 code units, just like DOM Range.
export function sentenceBounds(text: string, offset: number, pdf = false): [number, number] | undefined {
  // Preserve UTF-16 offsets for the DOM range. A blank line still separates paragraphs.
  if (pdf) text = text.replace(/\r\n/g, ' \n').replace(/[\r\n](?:[ \t]*[\r\n])*/g, breaks => breaks.length === 1 ? ' ' : breaks);
  const endings = /[。！？；.!?;…]+[”’」』）》】〉〕)\]"']*|[\r\n]+/g;
  let start = 0;
  for (;;) {
    const match = endings.exec(text);
    const end = match ? endings.lastIndex : text.length;
    if (offset < end || !match || end === text.length) {
      while (start < end && /\s/.test(text[start])) start++;
      const length = text.slice(start,end).trimEnd().length;
      return length ? [start,start+length] : undefined;
    }
    start = end;
  }
}

// Older Android WebViews lack caretPositionFromPoint. Narrow the hit down
// by line rectangles, then binary search the text run rather than each glyph.
function textAt(view: HTMLElement, x: number, y: number) {
  const doc = view.ownerDocument;
  const target = doc.elementFromPoint(x,y);
  if (!target || !view.contains(target) || !target.closest('article,.tc-pdf-text')) return;
  const probe = doc.createRange();
  const contains = (node: Node, start: number, end: number) => {
    probe.setStart(node,start);
    probe.setEnd(node,end);
    return Array.from(probe.getClientRects()).some(r=>x>=r.left && x<=r.right && y>=r.top-1 && y<=r.bottom+1);
  };
  const caret = doc.caretPositionFromPoint?.(x,y);
  if (caret && caret.offsetNode.nodeType === Node.TEXT_NODE && target.contains(caret.offsetNode)) {
    const hit = caret.offsetNode;
    for (const index of [caret.offset,caret.offset-1]) {
      if (index>=0 && index<(hit.nodeValue?.length ?? 0) && contains(hit,index,index+1)) return {hit,index};
    }
  }
  const walker = doc.createTreeWalker(target,NodeFilter.SHOW_TEXT);
  for (let hit = walker.nextNode(); hit; hit = walker.nextNode()) {
    let lo = 0, hi = hit.nodeValue?.length ?? 0;
    if (!hi || !contains(hit,lo,hi)) continue;
    while (hi-lo>1) {
      const mid = (lo+hi)>>>1;
      if (contains(hit,lo,mid)) hi = mid;
      else lo = mid;
    }
    if (contains(hit,lo,hi)) return {hit,index:lo};
  }
  return undefined;
}

export function selectSentence(view: HTMLElement, x: number, y: number): Range | undefined {
  const doc = view.ownerDocument;
  const selection = doc.getSelection();
  const pos = textAt(view,x,y);
  if (!selection || !pos) return;
  const {hit,index} = pos;
  const page = hit.parentElement?.closest('.tc-pdf-text');
  const block = page ?? hit.parentElement?.closest('p,li,h1,h2,h3,h4,h5,h6,pre,td,th,blockquote,article,div');
  if (!block || !view.contains(block) || !block.closest('article,.tc-pdf-text')) return;

  const walker = doc.createTreeWalker(block,NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  const nodes: {node: Node; start: number; end: number}[] = [];
  let text = '', point = -1;
  let previous: DOMRect | undefined;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeName === 'BR') text += '\n';
    if (node.nodeType !== Node.TEXT_NODE || !node.nodeValue) continue;
    if (page && node.parentElement && node.parentElement !== page && node.nodeValue.trim()) {
      // PDF.js positions spans independently; measure in the same zoomed coordinate space.
      const rect = node.parentElement.getBoundingClientRect();
      if (rect.height > 0) {
        if (previous && Math.abs(rect.top - previous.top) > 1.6 * Math.max(previous.height, rect.height)) text += '\n\n';
        previous = rect;
      }
    }
    const start = text.length;
    if (node === hit) point = start + index;
    text += node.nodeValue;
    nodes.push({node,start,end:text.length});
  }
  if (point < 0) return;
  const bounds = sentenceBounds(text,point,!!page);
  if (!bounds) return;
  const [start,end] = bounds;
  const first = nodes.find(n=>n.start<=start && start<n.end);
  const last = nodes.find(n=>n.start<end && end<=n.end);
  if (!first || !last) return;
  const range = doc.createRange();
  range.setStart(first.node,start-first.start);
  range.setEnd(last.node,end-last.start);
  selection.removeAllRanges();
  selection.addRange(range);
  return range;
}

// Android WebView can expose a script-created Selection without painting it
// or providing touch handles. Native long-press selections are never adopted.
export function sentenceHandles(view: HTMLElement, root: HTMLElement) {
  const layer = root.createDiv({cls:'tc-sentence-layer'});
  const ink = layer.createDiv();
  let range: Range | undefined;
  const handle = (start: boolean) => {
    const el = layer.createDiv({cls:`tc-sentence-grip ${start?'is-start':'is-end'}`});
    let delta = 0;
    el.ontouchstart = el.ontouchmove = e=>e.stopPropagation();
    el.onpointerdown = e=>{
      if (!e.isPrimary) return;
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      delta = e.clientY-el.getBoundingClientRect().top;
    };
    el.onpointermove = el.onpointerup = e=>{
      if (!range || !el.hasPointerCapture(e.pointerId)) return;
      const pos = textAt(view,e.clientX,e.clientY-delta-4);
      if (!pos) return;
      const scope = range.startContainer.parentElement?.closest('article,.tc-pdf-text');
      if (!scope?.contains(pos.hit)) return;
      const next = range.cloneRange();
      const data = pos.hit.nodeValue ?? '';
      const i = pos.index>0 && /[\uDC00-\uDFFF]/.test(data[pos.index]) ? pos.index-1 : pos.index;
      if (start) next.setStart(pos.hit,i);
      else next.setEnd(pos.hit,i+((data.codePointAt(i) ?? 0)>0xffff?2:1));
      if (next.collapsed) return;
      const selection = view.ownerDocument.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(next);
      range = next;
      paint();
    };
    return el;
  };
  const first = handle(true), last = handle(false);
  const paint = () => {
    const selection = view.ownerDocument.getSelection();
    if (!range || !selection?.rangeCount || selection.isCollapsed || selection.getRangeAt(0)!==range) {
      layer.hidden = true;
      range = undefined;
      return;
    }
    const rects = Array.from(range.getClientRects()).filter(r=>r.width>0 && r.height>0);
    const parent = root.getBoundingClientRect(), b = view.getBoundingClientRect();
    ink.empty();
    layer.hidden = !rects.length;
    if (!rects.length) return;
    for (const r of rects) {
      const x = Math.max(r.left,b.left), y = Math.max(r.top,b.top);
      const w = Math.min(r.right,b.right)-x, h = Math.min(r.bottom,b.bottom)-y;
      if (w>0 && h>0) ink.createDiv({cls:'tc-sentence-ink'}).setCssProps({left:`${x-parent.left}px`,top:`${y-parent.top}px`,width:`${w}px`,height:`${h}px`});
    }
    for (const [el,r,x] of [[first,rects[0],rects[0].left],[last,rects[rects.length-1],rects[rects.length-1].right]] as const) {
      el.hidden = x<b.left-1 || x>b.right+1 || r.bottom<b.top || r.bottom>b.bottom;
      el.setCssProps({left:`${x-parent.left}px`,top:`${r.bottom-parent.top}px`});
    }
  };
  layer.hidden = true;
  return {paint, show(next: Range) { range = next; paint(); }};
}
