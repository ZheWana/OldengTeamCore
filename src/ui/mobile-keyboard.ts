import type { Component } from "obsidian";

// Android WebView may resize the layout, shrink only the visual viewport,
// or report an overlay through Obsidian's CSS variable. Count it only once.
export function keyboardBounds(layout: number, full: number, top: number, height: number, inset: number) {
  const bottom = Math.min(layout, top + height, full - inset);
  return { top, gap: Math.max(0, layout - bottom), height: Math.max(0, bottom - top) };
}

export function trackMobileKeyboard(owner: Component, win: Window): void {
  const doc = win.document;
  const viewport = win.visualViewport;
  const probe = doc.body.createDiv({cls:"tc-ime-probe"});
  let full = win.innerHeight, width = win.innerWidth;
  let panel: HTMLElement | null = null;
  let reader: Element | null = null;
  let frame = 0;
  const reset = () => {
    if (reader) observer.unobserve(reader);
    reader = null;
    panel?.removeClass("tc-ime-panel");
    panel?.style.removeProperty("--tc-ime-gap");
    panel?.style.removeProperty("--tc-ime-height");
    panel?.style.removeProperty("--tc-ime-top");
    panel = null;
  };
  const update = () => {
    frame = 0;
    const active = doc.activeElement;
    if (win.innerWidth !== width) { width = win.innerWidth; full = win.innerHeight; }
    full = Math.max(full,win.innerHeight);
    const field = active?.closest(".tc-compose, .tc-pdf-goto, .tc-book-search, .tc-books-tools, .team-core-book-form, .team-core-kanban-card-modal, .team-core-kanban-prompt-input, .team-core-kanban-search");
    const next = field?.closest<HTMLElement>(".tc-thoughts, .tc-reader-toc, .tc-books-tools, .modal, .team-core-kanban-search") ?? null;
    if (panel !== next) reset();
    if (!next || !active?.instanceOf(HTMLElement)) return;
    panel = next;
    const inset = probe.getBoundingClientRect().height;
    const bounds = keyboardBounds(win.innerHeight,full,viewport?.offsetTop ?? 0,viewport?.height ?? win.innerHeight,inset);
    if (full - bounds.height < 50) { reset(); return; }
    panel.addClass("tc-ime-panel");
    // Obsidian may already have resized the workspace even though the
    // layout and visual viewports both still cover the whole screen.
    if (!reader) {
      reader = panel.closest(".tc-reader");
      if (reader) observer.observe(reader);
    }
    const bottom = reader?.getBoundingClientRect().bottom ?? win.innerHeight;
    const gap = Math.max(0,bottom - (bounds.top + bounds.height));
    panel.setCssProps({"--tc-ime-gap":`${gap}px`,"--tc-ime-height":`${bounds.height}px`,"--tc-ime-top":`${bounds.top}px`});
    if (!active.isContentEditable) active.scrollIntoView({block:field?.hasClass("team-core-book-form") ? "center" : "nearest",inline:"nearest"});
  };
  const schedule = () => { if (!frame) frame = win.requestAnimationFrame(update); };
  const observer = new ResizeObserver(schedule);
  observer.observe(probe);
  owner.registerDomEvent(doc,"focusin",schedule);
  owner.registerDomEvent(doc,"focusout",schedule);
  owner.registerDomEvent(win,"resize",schedule);
  viewport?.addEventListener("resize",schedule);
  viewport?.addEventListener("scroll",schedule);
  owner.register(()=>{
    observer.disconnect();
    probe.remove();
    viewport?.removeEventListener("resize",schedule);
    viewport?.removeEventListener("scroll",schedule);
    win.cancelAnimationFrame(frame);
    reset();
  });
}
