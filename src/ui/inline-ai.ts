import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { Component, MarkdownRenderer, MarkdownView, Notice, Platform, setIcon, type App, type Editor, type TFile } from "obsidian";
import { bindBookDrag, BookClips, renderBookContext, type BookPanel } from "./book-ai-panel";
import { BridgeError, captureSelection, conflict, selectionRange, type PromptEvent, type PromptSelection } from "../ai-events";
import { nextStage, parseReply, replyInsertion, replyMarkdown, type AiReply, type InlineStage } from "../ai-reply";
import { cliPrompt, runCli, type CliSettings } from "../ai-cli";
import type { TeamCoreSettings } from "../types";
import { computeUnifiedDiff, highlightPair, type DiffFragment } from "../diff";
import { InteractiveWidget } from "./interactive-widget";
import { insertPdfReply } from "../standalone-pdf";
import { CardMotion } from "./card-motion";
import type { LocalAiBridgeServer } from "../ai-bridge";
import { isPrivatePath } from "../vault";
import { isNativeSuggestOpen, mountNativeMarkdownEditor, type MountedNativeEditor } from "./native-editor";

class CardWidget extends WidgetType {
  constructor(readonly root: HTMLElement) { super(); }
  toDOM(): HTMLElement { return this.root; }
  ignoreEvent(): boolean { return true; }
}

const decorate = StateEffect.define<DecorationSet>();
export const inlineAiField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(decorate)) return effect.value;
    return value.map(tr.changes);
  },
  provide: field => EditorView.decorations.from(field)
});

function editorView(editor: Editor): EditorView {
  const cm = (editor as Editor & { cm?: EditorView }).cm;
  if (!cm?.state.field(inlineAiField, false)) throw new BridgeError("unavailable", "请在笔记编辑模式下使用行内协作");
  return cm;
}

interface Conversation {
  file: TFile | null;
  path: string;
  root: HTMLElement;
  motion: CardMotion;
  stage: InlineStage;
  selection: PromptSelection | null;
  event?: PromptEvent;
  history: Array<{ event: PromptEvent; reply: AiReply }>;
  activeTurn: number;
  draft: string;
  historyCollapsed: boolean;
  input?: MountedNativeEditor;
  render?: Component;
  cli?: AbortController;
}

interface NoteCard extends Conversation {
  file: TFile;
  cm: EditorView;
  book?: never;
  at: number;
  decide?: (accepted: boolean) => void;
}

interface ReaderCard extends Conversation {
  cm?: never;
  book: BookPanel;
  unbindDrag: () => void;
  preview?: string;
}

type Card = NoteCard | ReaderCard;

function action(el: HTMLElement, label: string, click: () => void, cls = "", icon?: string): HTMLButtonElement {
  const classes = ["tc-ai-btn", cls].filter(Boolean).join(" ");
  const button = el.createEl("button", { cls: classes, attr: { type: "button" } });
  if (icon) setIcon(button.createSpan({ cls: "tc-ai-btn-icon" }), icon);
  button.createSpan({ text: label });
  button.onclick = e => {
    e.stopPropagation();
    try { click(); } catch (error) { new Notice(error instanceof Error ? error.message : String(error)); }
  };
  return button;
}

function shortcutHint(el: HTMLElement): void {
  const hint = el.createSpan({ cls: "tc-ai-hint" });
  hint.createEl("kbd", { text: "Enter" });
  hint.appendText(" 发送 · ");
  hint.createEl("kbd", { text: "Shift+Enter" });
  hint.appendText(" 换行");
}

function scopeLabel(selection: PromptSelection | null): string {
  if (!selection) return "整篇笔记";
  return selection.fromLine === selection.toLine ? `第 ${selection.fromLine} 行` : `L${selection.fromLine}–L${selection.toLine}`;
}

function copy(text: string): void {
  void navigator.clipboard.writeText(text).then(() => new Notice("已复制"), () => new Notice("复制失败，请检查剪贴板权限"));
}

function renderDiff(root: HTMLElement, header: HTMLElement, computed: ReturnType<typeof computeUnifiedDiff>, summary: string): void {
  const { lines, added, removed } = computed;
  header.createSpan({ cls: "tc-ai-count is-added", text: `+${added}` });
  header.createSpan({ cls: "tc-ai-count is-removed", text: `-${removed}` });
  if (summary) root.createDiv({ cls: "tc-ai-summary", text: summary });
  const diff = root.createDiv({ cls: "tc-ai-diff", attr: { tabindex: "0" } });
  if (!lines.length) diff.createDiv({ cls: "tc-ai-summary", text: "正文没有变化" });
  const fragments = new Map<number, DiffFragment[]>();
  // Pair corresponding rows within a replacement run, preserving unified order.
  for (let i = 0; i < lines.length;) {
    if (lines[i].kind !== "removed") { i++; continue; }
    const start = i;
    while (lines[i]?.kind === "removed") i++;
    for (let j = 0; start + j < i && lines[i + j]?.kind === "added"; j++) {
      const pair = highlightPair(lines[start + j].text, lines[i + j].text);
      fragments.set(start + j, pair.removed);
      fragments.set(i + j, pair.added);
    }
  }
  lines.forEach((line, i) => {
    const row = diff.createDiv({ cls: `tc-ai-row is-${line.kind}` });
    row.createSpan({ cls: "tc-ai-line", text: String(line.oldLine ?? "") });
    row.createSpan({ cls: "tc-ai-line", text: String(line.newLine ?? "") });
    row.createSpan({ cls: "tc-ai-sign", text: line.kind === "removed" ? "-" : line.kind === "added" ? "+" : " " });
    const content = row.createSpan({ cls: "tc-ai-code" });
    const parts = fragments.get(i);
    if (!parts) content.textContent = line.text;
    else for (const part of parts) {
      if (part.changed) content.createSpan({ cls: "tc-ai-change", text: part.text });
      else content.appendText(part.text);
    }
  });
}

export class InlineAi {
  private readonly cards = new Map<EditorView, NoteCard>();
  private readonly readers = new Map<HTMLElement, ReaderCard>();
  private clips?: BookClips;
  private stopped = false;
  private proposalId = 0;
  private titleSeq = 0;
  constructor(private readonly app: App, private readonly bridge: LocalAiBridgeServer, private readonly settings?: () => TeamCoreSettings) {
    if (app.vault?.adapter) this.clips = new BookClips(app);
  }

  private current(cm: EditorView): NoteCard | undefined {
    const card = this.cards.get(cm);
    if (card?.motion.closing) card.motion.flush();
    return this.cards.get(cm);
  }

  private create(editor: Editor, file: TFile, selection: PromptSelection | null, stage: InlineStage): NoteCard {
    const cm = editorView(editor);
    if (this.current(cm)) throw new BridgeError("busy", "请先完成或关闭当前笔记中的协作卡片");
    const root = createDiv({ cls: "tc-ai-card", attr: { contenteditable: "false", role: "region" } });
    const card: NoteCard = {
      root, motion: new CardMotion(root), file, path: file.path, cm, selection, stage, at: cm.state.selection.main.to,
      history: [], activeTurn: -1, draft: "", historyCollapsed: false
    };
    this.cards.set(cm, card);
    return card;
  }

  private clean(card: Card): void {
    card.input?.destroy();
    card.input = undefined;
    card.render?.unload();
    card.render = undefined;
    card.root.empty();
  }

  private close(card: Card, accepted = false): void {
    card.cli?.abort();
    card.cli = undefined;
    if (card.event?.localOnly && card.stage !== "diff") this.bridge.events.cancel(card.event.id);
    for (const turn of card.history) if (turn.event.localOnly) this.bridge.events.cancel(turn.event.id);
    if (card.book) {
      const { host, onClose } = card.book;
      if (this.readers.get(host) !== card || card.motion.closing) return;
      card.unbindDrag();
      if (card.event) this.bridge.events.cancel(card.event.id);
      for (const turn of card.history) this.bridge.events.cancel(turn.event.id);
      if (card.book.image) this.clips?.release(host);
      card.motion.close(() => {
        this.readers.delete(host);
        this.clean(card);
        if (card.preview) URL.revokeObjectURL(card.preview);
        card.root.remove();
        onClose?.();
      });
      return;
    }
    if (this.cards.get(card.cm) !== card) return;
    card.motion.close(() => this.remove(card, accepted));
    if (this.stopped) card.motion.flush();
  }

  private remove(card: NoteCard, accepted: boolean): void {
    if (this.cards.get(card.cm) !== card) return;
    this.cards.delete(card.cm);
    const restoreFocus = card.cm.dom.isConnected && this.app.workspace.getActiveViewOfType(MarkdownView)?.file === card.file;
    this.clean(card);
    card.decide?.(accepted && !this.stopped);
    if (card.cm.state.field(inlineAiField, false)) {
      card.cm.dispatch({ effects: decorate.of(Decoration.none) });
      if (restoreFocus && !this.stopped) card.cm.focus();
    }
  }

  reconcile(enabled: boolean, write: boolean, priv: boolean): void {
    for (const [host, card] of this.readers) {
      if (!enabled || (!priv && isPrivatePath(card.path)) || (card.event && !this.bridge.events.get(card.event.id))) this.closeBook(host);
    }
    for (const card of this.cards.values()) {
      if (!enabled || (!write && card.stage === "diff") || (!priv && isPrivatePath(card.path)) ||
        (card.event && !this.bridge.events.get(card.event.id))) this.close(card);
    }
  }

  checkViews(): void {
    for (const [host, card] of this.readers) {
      if (!this.sourceCurrent(card)) this.closeBook(host);
    }
    const views = this.app.workspace.getLeavesOfType("markdown").map(leaf => leaf.view);
    for (const card of this.cards.values()) {
      if (card.path !== card.file.path || !views.some(v => v instanceof MarkdownView && v.file === card.file && v.getMode() === "source" && (v.editor as Editor & { cm?: EditorView }).cm === card.cm)) this.close(card);
    }
  }

  closeReaders(): void {
    for (const host of this.readers.keys()) this.closeBook(host);
  }

  destroy(): void {
    this.stopped = true;
    this.closeReaders();
    for (const card of this.cards.values()) this.close(card);
  }

  private show(card: Card, range?: { from: number; to: number }, removedMarks: ReadonlyArray<{ from: number; to: number }> = []): { header: HTMLElement; body: HTMLElement } {
    const { root } = card;
    this.clean(card);
    root.dataset.stage = card.stage;
    const header = root.createDiv({ cls: "tc-ai-head" });
    const badge = header.createSpan({ cls: "tc-ai-badge" });
    setIcon(badge, card.stage === "diff" ? "git-compare-arrows" : "sparkles");
    const titles = { composing: card.book ? "问 AI" : "行内协作", waiting: "等待 AI 回复", replied: "AI 回复", diff: "修改建议" };
    const titleId = `tc-ai-title-${++this.titleSeq}`;
    header.createSpan({ cls: "tc-ai-title", text: titles[card.stage], attr: { id: titleId } });
    root.setAttribute("aria-labelledby", titleId);
    if (card.stage === "waiting") header.createSpan({ cls: "tc-ai-pulse" });
    const context = card.book?.context;
    header.createSpan({ cls: "tc-ai-scope", text: context ? context.citation ?? `《${context.title}》 · ${context.chapter ?? "摘录"}` : scopeLabel(card.selection) });
    const id = card.event?.id ?? (range ? ++this.proposalId : undefined);
    header.createSpan({ cls: "tc-ai-id", text: id ? `#${id}` : "" });
    if (card.book) renderBookContext(root, card.book, card.preview);
    const body = card.stage === "waiting" ? header : root.createDiv({ cls: "tc-ai-body" });
    if (card.book) {
      card.motion.enter();
      return { header, body };
    }
    const { cm } = card;
    const end = cm.state.doc.lineAt(Math.min(range?.to ?? card.at, cm.state.doc.length)).to;
    const decorations = [Decoration.widget({ widget: new CardWidget(root), block: true, side: 1 }).range(end)];
    for (const mark of removedMarks) {
      if (mark.from < mark.to) decorations.push(Decoration.mark({ class: "tc-ai-removed" }).range(mark.from, mark.to));
    }
    cm.dispatch({ selection: range ? { anchor: range.to } : undefined,
      effects: [decorate.of(Decoration.set(decorations, true)), EditorView.scrollIntoView(end, { y: "center" })] });
    card.motion.enter();
    root.ownerDocument.defaultView?.requestAnimationFrame(() => {
      if (!root.isConnected) return;
      cm.requestMeasure();
      root.scrollIntoView({ block: "nearest" });
    });
    return { header, body };
  }

  compose(editor: Editor, file: TFile): void {
    try {
      const active = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (active?.file === file && active.getMode() === "source") editor = active.editor;
      const card = this.create(editor, file, captureSelection(editor), "composing");
      this.input(card);
    } catch (e) { new Notice(e instanceof Error ? e.message : String(e)); }
  }

  get running(): boolean { return !this.stopped && !Platform.isMobile && this.bridge.getRuntimeInfo().running; }

  checkBookAccess(path: string, edit = false): void {
    if (!this.running) throw new Error("请先在桌面端启用本地 AI MCP 服务");
    this.bridge.checkBookAccess(path, edit);
  }

  closeBook(host: HTMLElement): void {
    const card = this.readers.get(host);
    if (!card) return;
    this.close(card);
    card.motion.flush();
  }

  private sourceCurrent(card:Card):boolean {
    if (card.book?.standalone && card.book.external) return this.readers.get(card.book.host)===card && card.book.host.isConnected;
    return !!card.file && card.path===card.file.path && this.app.vault.getFileByPath(card.path)===card.file;
  }

  async askBook(panel: BookPanel): Promise<void> {
    const { host, context, image } = panel;
    const path = context.bookPath;
    this.checkBookAccess(path);
    const external=panel.standalone && panel.external;
    const file = external ? null : this.app.vault.getFileByPath(path);
    if (!external && !file) conflict("找不到原书卡或电子书");
    const previous = this.readers.get(host);
    if (previous?.motion.closing) previous.motion.flush();
    if (this.readers.has(host)) throw new BridgeError("busy", "请先关闭当前阅读提问");
    const root = host.createDiv({ cls: "tc-ai-card tc-book-ai", attr: { role: "region" } });
    const card: ReaderCard = {
      root, motion: new CardMotion(root), file, path, selection: null, stage: "composing", book: panel, unbindDrag: bindBookDrag(root, host),
      history: [], activeTurn: -1, draft: "", historyCollapsed: false
    };
    this.readers.set(host, card);
    try {
      if (image) {
        if (!this.clips) throw new Error("无法保存本机框选截图");
        context.imagePath = await this.clips.acquire(host, image);
        if (this.readers.get(host) !== card || card.motion.closing) return;
        this.checkBookAccess(path);
        card.preview = URL.createObjectURL(image);
      }
      this.input(card);
    } catch (error) {
      if (this.readers.get(host) === card) this.closeBook(host);
      throw error;
    }
  }

  async replyBook(event: PromptEvent, reply: AiReply): Promise<void> {
    const card = [...this.readers.values()].find(c => c.event === event);
    if (!card || card.motion.closing || card.path !== event.path || this.bridge.events.get(event.id) !== event ||
      !this.sourceCurrent(card)) conflict("阅读提问已关闭或书卡已变更");
    this.checkBookAccess(card.path);
    card.stage = nextStage(card.stage, "reply");
    await this.answer(card, event, reply);
  }

  sendNote(editor: Editor, file: TFile, prompt: string): void {
    this.checkBookAccess(file.path, true);
    const card = this.create(editor, file, null, "composing");
    try { this.send(card, prompt); }
    catch (error) {
      if (card.event) this.bridge.events.cancel(card.event.id);
      this.close(card);
      throw error;
    }
  }

  private send(card: Card, prompt: string, pointer = false): void {
    const { path, selection } = card;
    if (!this.sourceCurrent(card) || !this.bridge.getRuntimeInfo().running) conflict();
    if (selection && card.cm) selectionRange(card.cm.state.doc.toString(), selection);
    const settings=this.settings?.();
    const cli=!pointer && !Platform.isMobile && settings?.aiClientMode === "cli";
    const { id } = this.bridge.enqueue(path, prompt, selection, card.book?.context, cli);
    card.draft = "";
    card.event = this.bridge.events.get(id);
    card.stage = nextStage(card.stage, "send");
    const waitingFrom = card.motion.capture();
    const { header } = this.show(card);
    if (cli && card.event) {
      void this.stream(card,card.event,settings,header);
      card.motion.morph(waitingFrom, () => card.cm?.requestMeasure());
      card.cm?.focus();
      return;
    }
    const short = `oldeng-team-core: poll_obsidian_events(unread_only=false, mark_consumed=false) #${id}`;
    if (pointer) copy(short);
    action(header, "复制指令", () => copy(short), "tc-ai-btn-ghost", "terminal");
    action(header, "取消", () => { this.bridge.events.cancel(id); this.close(card); }, "tc-ai-btn-ghost", "x");
    card.motion.morph(waitingFrom, () => card.cm?.requestMeasure());
    card.cm?.focus();
  }

  private async stream(card: Card, event: PromptEvent, settings: CliSettings, header: HTMLElement): Promise<void> {
    const controller=card.cli=new AbortController();
    const live=()=>card.cli===controller && !controller.signal.aborted && !card.motion.closing && card.stage==="waiting";
    const win=header.ownerDocument.defaultView!;
    const title=header.querySelector<HTMLElement>(".tc-ai-title")!;
    title.setText("AI 生成中…");
    const body=card.root.createDiv({cls:"tc-ai-body"});
    const trace=body.createEl("details",{cls:"tc-ai-trace"});
    trace.hidden=true;
    const summary=trace.createEl("summary");
    summary.createSpan({text:"思考与工具过程"});
    const latest=summary.createSpan({cls:"tc-ai-trace-latest"});
    const log=trace.createDiv({cls:"tc-ai-trace-log"});
    trace.ontoggle=()=>card.cm?.requestMeasure();
    const pane=body.createDiv({cls:"tc-ai-reply-pane"});
    const answer=pane.createDiv({cls:"tc-ai-answer markdown-rendered"});
    let text="", steps="", status="", frame=0, rendering=false, painted="";
    const schedule=()=>{ if (!frame && live()) frame=win.requestAnimationFrame(()=>void paint()); };
    const paint=async()=>{
      frame=0;
      if (!live()) return;
      if (steps) {
        trace.hidden=false;
        latest.setText(status.slice(-90));
        log.setText(steps);
      }
      // Interactive blocks are mounted once, from the completed answer only.
      const markdown=text.split(/^```interactive-html\b/m,1)[0];
      if (rendering || painted===markdown) { card.cm?.requestMeasure(); return; }
      rendering=true;
      painted=markdown;
      const render=new Component();
      render.load();
      const target=createDiv();
      try { await MarkdownRenderer.render(this.app,markdown,target,card.path,render); }
      catch { target.textContent=markdown; }
      rendering=false;
      if (!live()) {render.unload();return;}
      const follow=pane.scrollHeight-pane.scrollTop-pane.clientHeight<24;
      card.render?.unload();
      card.render=render;
      answer.replaceChildren(target);
      if (follow) pane.scrollTop=pane.scrollHeight;
      card.cm?.requestMeasure();
      if (text.split(/^```interactive-html\b/m,1)[0]!==painted) schedule();
    };
    const edit=()=>{
      if (card.motion.closing || card.event!==event || card.stage!=="waiting") return;
      if (!controller.signal.aborted) controller.abort();
      this.bridge.events.cancel(event.id);
      card.cli=undefined;
      card.event=card.history[card.activeTurn]?.event;
      card.draft=event.prompt;
      card.stage="composing";
      this.input(card);
    };
    const stop=action(header,"停止",edit,"tc-ai-btn-ghost tc-ai-stop","square");
    action(header,"关闭",()=>this.close(card),"tc-ai-btn-ghost","x");
    try {
      const adapter=this.app.vault.adapter as {getBasePath?:()=>string};
      await runCli(settings,adapter.getBasePath?.() ?? "",cliPrompt(event,card.history),controller.signal,part=>{
        if (!live() || part.type==="done") return;
        if (part.type==="text") text+=part.text;
        else {
          status=part.type==="thinking" ? part.text : `${part.type==="tool_use" ? "调用" : "完成"} · ${part.text}`;
          steps=(steps+(part.type==="thinking" ? part.text : `\n${status}\n`)).slice(-12000);
        }
        schedule();
      });
      if (!live()) return;
      if (!text.trim()) throw new Error("命令未返回正文");
      if (this.bridge.events.get(event.id)!==event || !this.sourceCurrent(card)) conflict("原文件或请求已失效");
      this.checkBookAccess(card.path);
      // CLI returns Markdown rather than MCP arguments; fenced widgets remain optional.
      const reply=parseReply({event_id:event.id,message:text.trimEnd(),visual_type:"none"});
      card.stage=nextStage(card.stage,"reply");
      await this.answer(card,event,reply);
    } catch (error) {
      if (!live()) return;
      stop.remove();
      header.querySelector(".tc-ai-pulse")?.remove();
      title.setText("生成失败");
      body.createDiv({cls:"tc-ai-cli-error",text:`${error instanceof Error ? error.message : String(error)}。请检查本机 CLI 路径和参数，或在设置中切回 MCP。`});
      action(header,"重新编辑",edit,"tc-ai-btn-ghost");
      card.cm?.requestMeasure();
    } finally {
      if (frame) win.cancelAnimationFrame(frame);
      if (card.cli===controller) card.cli=undefined;
    }
  }

  private input(card: Card, reference?: { header: HTMLElement; body: HTMLElement; pane: HTMLElement }): void {
    const fromHeight = card.motion.capture();
    const { body } = reference ?? this.show(card);
    if (reference) {
      // Keep the current Markdown component and live iframe in place, including
      // any slider values the reader just changed while exploring the answer.
      const { header, pane } = reference;
      card.root.dataset.stage = card.stage;
      header.querySelector(".tc-ai-title")!.textContent = card.book ? "问 AI" : "行内协作";
      card.root.querySelector(".tc-ai-actions")?.remove();
      pane.classList.add("tc-ai-history-pane");
      if (card.history.length === 1) this.turns(card, header, pane);
      const toggle = action(body, "收起参考回复", () => {
        const height = card.motion.capture();
        this.collapse(card, pane, !card.historyCollapsed);
        card.motion.morph(height, () => card.cm?.requestMeasure());
      }, "tc-ai-history-toggle tc-ai-btn-ghost", "chevron-up");
      toggle.onmousedown = e => e.preventDefault();
      pane.before(toggle);
      this.collapse(card, pane, card.historyCollapsed);
    }
    const shell = body.createDiv({ cls: "tc-ai-input-shell" });
    const host = shell.createDiv({ cls: "team-core-ai-prompt markdown-source-view mod-cm6 is-live-preview" });
    const input = mountNativeMarkdownEditor(this.app, host, { initialValue: card.draft, sourceFile: card.file });
    if (!input?.editor) { input?.destroy(); this.close(card); new Notice("无法打开笔记编辑器"); return; }
    card.input = input;
    const controls = card.root.createDiv({ cls: "tc-ai-actions" });
    let composing = false;
    const send = (pointer = false) => {
      const prompt = input.getValue().trim();
      if (!prompt || composing || card.input !== input || card.motion.closing) return;
      try {
        this.send(card, prompt, pointer);
      } catch (e) { new Notice(e instanceof Error ? e.message : String(e)); }
    };
    const cancel = () => this.close(card);
    host.addEventListener("compositionstart", () => { composing = true; }, true);
    host.addEventListener("compositionend", () => { composing = false; }, true);
    host.addEventListener("keydown", event => {
      if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || composing || event.isComposing || isNativeSuggestOpen()) return;
      if (event.key !== "Enter" && event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") cancel();
      else if (event.shiftKey) input.editor?.replaceSelection("\n");
      else if (!event.repeat) send();
    }, true);
    shortcutHint(controls);
    action(controls, "关闭", cancel, "tc-ai-btn-ghost");
    action(controls, "复制指令", () => send(true), "tc-ai-btn-ghost", "terminal");
    action(controls, "发送", () => send(), "mod-cta", "arrow-up");
    card.motion.morph(fromHeight, () => card.cm?.requestMeasure());
    const win = host.ownerDocument.defaultView;
    win?.requestAnimationFrame(() => {
      if (card.input !== input || card.motion.closing) return;
      input.focus();
      // The parent editor can finish a file reload or command focus restoration this frame.
      win.requestAnimationFrame(() => {
        if (card.input === input && !card.motion.closing && host.isConnected && !host.contains(host.ownerDocument.activeElement) &&
          (card.cm?.hasFocus || host.ownerDocument.activeElement === host.ownerDocument.body)) input.focus();
      });
    });
  }

  private async target(path: string, stage: "replied" | "diff", event?: PromptEvent): Promise<NoteCard> {
    const file = this.app.vault.getFileByPath(path);
    if (!file) throw new BridgeError("not_found", "找不到原笔记");
    const existing = event && [...this.cards.values()].find(c => c.event === event);
    const leaves = this.app.workspace.getLeavesOfType("markdown");
    const leaf = leaves.find(l => l.view instanceof MarkdownView && l.view.file === file && l.view.getMode() === "source" && (!existing || editorView(l.view.editor) === existing.cm)) ??
      leaves.find(l => l.view instanceof MarkdownView && l.view.file === file) ?? this.app.workspace.getLeaf("tab");
    if (!(leaf.view instanceof MarkdownView) || leaf.view.file !== file || leaf.view.getMode() !== "source") {
      await leaf.setViewState({ type: "markdown", active: true, state: { file: path, mode: "source" } });
    }
    await this.app.workspace.revealLeaf(leaf);
    if (this.stopped || !this.bridge.getRuntimeInfo().running || (event && this.bridge.events.get(event.id) !== event)) conflict("事件已失效");
    if (!(leaf.view instanceof MarkdownView) || leaf.view.file !== file || file.path !== path) conflict();
    const cm = editorView(leaf.view.editor);
    const current = this.current(cm);
    if (current && (!event || current.event !== event)) throw new BridgeError("busy", "请先完成当前卡片");
    const next = nextStage(current?.stage, stage === "diff" ? "propose" : "reply");
    const card = current ?? this.create(leaf.view.editor, file, event?.selection ?? null, next);
    card.event = event;
    card.stage = next;
    return card;
  }

  private collapse(card: Card, pane: HTMLElement, collapsed: boolean): void {
    const toggle = card.root.querySelector<HTMLButtonElement>(".tc-ai-history-toggle");
    if (!toggle) return;
    card.historyCollapsed = collapsed;
    pane.hidden = collapsed;
    toggle.setAttribute("aria-expanded", String(!collapsed));
    toggle.lastElementChild!.textContent = collapsed ? "展开参考回复" : "收起参考回复";
  }

  private turns(card: Card, header: HTMLElement, pane: HTMLElement): void {
    const group = header.createDiv({ cls: "tc-ai-turns" });
    const buttons = card.history.map(({ event }, index) => {
      const button = action(group, String(index + 1), () => {
        if (card.motion.closing || (card.activeTurn === index && !card.historyCollapsed)) return;
        if (card.input) card.draft = card.input.getValue();
        const height = card.motion.capture();
        if (card.historyCollapsed) this.collapse(card, pane, false);
        if (card.activeTurn === index) {
          card.motion.morph(height, () => card.cm?.requestMeasure());
          return;
        }
        // card.event still identifies the latest bridge request, even when
        // the user is reviewing an older response.
        card.activeTurn = index;
        header.querySelector(".tc-ai-id")!.textContent = `#${event.id}`;
        update();
        if (height) card.root.style.height = `${height}px`;
        void this.renderTurn(card, pane).then(current => {
          if (current) card.motion.morph(height, () => card.cm?.requestMeasure());
        });
      }, "tc-ai-turn");
      button.onmousedown = e => e.preventDefault();
      return button;
    });
    const update = () => {
      buttons.forEach((button, index) => {
        const active = card.activeTurn === index;
        button.classList.toggle("is-active", active);
        button.setAttribute("aria-pressed", String(active));
      });
      const active = buttons[card.activeTurn];
      if (active.offsetLeft < group.scrollLeft) group.scrollLeft = active.offsetLeft;
      else if (active.offsetLeft + active.offsetWidth > group.scrollLeft + group.clientWidth) {
        group.scrollLeft = active.offsetLeft + active.offsetWidth - group.clientWidth;
      }
    };
    update();
  }

  private async renderTurn(card: Card, pane: HTMLElement): Promise<boolean> {
    const { reply } = card.history[card.activeTurn];
    card.render?.unload();
    pane.empty();
    pane.scrollTop = 0;
    const render = new Component();
    card.render = render;
    render.load();
    const answer = pane.createDiv({ cls: "tc-ai-answer markdown-rendered" });
    try {
      await MarkdownRenderer.render(this.app, reply.message, answer, card.path, render);
      if (render !== card.render || card.motion.closing) return false;
      if (!answer.hasChildNodes() && !reply.message.trim()) answer.remove();
      if (reply.html) {
        const widgetWrap = pane.createDiv({ cls: "tc-ai-widget-shell" });
        render.addChild(new InteractiveWidget(widgetWrap, reply.html, reply.title || "交互演示", () => {
          if (render !== card.render || card.motion.closing) return;
          card.motion.flush();
          card.cm?.requestMeasure();
        }));
      }
    } catch (error) {
      if (render !== card.render || card.motion.closing) return false;
      render.unload();
      pane.empty();
      pane.createDiv({ cls: "tc-ai-answer", text: reply.message });
      new Notice(error instanceof Error ? error.message : String(error));
    }
    return true;
  }

  async reply(event: PromptEvent, reply: AiReply): Promise<void> {
    const card = await this.target(event.path, "replied", event);
    await this.answer(card, event, reply);
  }

  private async answer(card: Card, event: PromptEvent, reply: AiReply): Promise<void> {
    card.history.push({ event, reply });
    card.activeTurn = card.history.length - 1;
    card.historyCollapsed = false;
    const { root, cm } = card;
    if (event.selection && cm) {
      try { card.at = selectionRange(cm.state.doc.toString(), event.selection).to; }
      catch { card.at = cm.state.doc.line(Math.min(event.selection.toLine, cm.state.doc.lines)).to; }
    }
    const fromHeight = card.motion.capture();
    const { header, body } = this.show(card);
    if (fromHeight) root.style.height = `${fromHeight}px`;
    const pane = body.createDiv({ cls: "tc-ai-reply-pane" });
    if (!await this.renderTurn(card, pane)) return;
    if (card.history.length > 1) this.turns(card, header, pane);
    const controls = root.createDiv({ cls: "tc-ai-actions" });
    const secondary = controls.createDiv({ cls: "tc-ai-actions-group" });
    const standalone = card.book?.standalone;
    const output = () => {
      const markdown = replyMarkdown(card.history[card.activeTurn].reply);
      return card.book?.standalone ? `${markdown.trimEnd()}\n\n${card.book.context.citation}` : markdown;
    };
    const copyLabel=card.book?.context.page ? "复制（带页码引用）" : "复制（带章节引用）";
    action(secondary, standalone ? copyLabel : "复制回复", () => copy(output()), "tc-ai-btn-ghost", "copy");
    action(secondary, "继续追问", () => {
      card.stage = nextStage(card.stage, "follow");
      this.input(card, { header, body, pane });
    }, "tc-ai-btn-ghost", "message-square-plus");
    action(controls, "关闭", () => this.close(card), "tc-ai-btn-ghost");
    const primary = action(controls, standalone ? "插入到分屏笔记" : card.book ? "存为批注" : "插入到下方", () => {
      const turn = card.history[card.activeTurn];
      if (!this.sourceCurrent(card) || this.bridge.events.get(turn.event.id) !== turn.event) conflict();
      if (card.book) {
        if (primary.disabled || card.motion.closing) return;
        this.checkBookAccess(card.path);
        if (card.book.standalone) {
          const path = insertPdfReply(this.app, card.book.host, card.path, output());
          new Notice(`已插入到 ${path}`);
          this.close(card);
          return;
        }
        primary.disabled = true;
        void card.book.save(replyMarkdown(turn.reply)).then(() => {
          new Notice("AI 回复已存为批注");
          this.close(card);
        }, (error: unknown) => {
          primary.disabled = false;
          new Notice(error instanceof Error ? error.message : "保存批注失败");
        });
        return;
      }
      const doc = card.cm.state.doc;
      const end = turn.event.selection ? selectionRange(doc.toString(), turn.event.selection).to : Math.min(card.at, doc.length);
      const at = doc.lineAt(end).to;
      card.cm.dispatch(replyInsertion(doc.toString(), at, replyMarkdown(turn.reply)));
      this.close(card);
    }, "mod-cta", card.book && !standalone ? "highlighter" : "corner-down-left");
    card.motion.morph(fromHeight, () => cm?.requestMeasure());
    cm?.requestMeasure();
  }

  async preview(path: string, before: string, after: string, summary: string, event?: PromptEvent): Promise<boolean> {
    const card = await this.target(path, "diff", event);
    const body = before.replace(/\r\n/g, "\n");
    if (card.cm.state.doc.toString() !== body) { this.close(card); conflict(); }
    const selRange = card.selection ? selectionRange(body, card.selection) : null;
    const updated = after.replace(/\r\n/g, "\n");
    const computed = computeUnifiedDiff(body, updated, 2);
    const removedMarks: Array<{ from: number; to: number }> = [];
    for (const line of computed.lines) {
      if (line.kind !== "removed" || !line.oldLine || line.oldLine > card.cm.state.doc.lines) continue;
      const docLine = card.cm.state.doc.line(line.oldLine);
      const from = selRange ? Math.max(docLine.from, selRange.from) : docLine.from;
      const to = selRange ? Math.min(docLine.to, selRange.to) : docLine.to;
      if (from < to) removedMarks.push({ from, to });
    }
    const diffLine = (() => {
      let lastOld = 0;
      for (const line of computed.lines) {
        if (line.oldLine) lastOld = line.oldLine;
        if (line.kind !== "context") return line.oldLine ?? (lastOld || 1);
      }
      return 0;
    })();
    const anchor = selRange
      ? selRange.to
      : event
        ? Math.min(card.at, body.length)
        : diffLine
          ? card.cm.state.doc.line(Math.min(diffLine, card.cm.state.doc.lines)).to
          : Math.min(card.at, body.length);
    const fromHeight = card.motion.capture();
    const { header, body: stageBody } = this.show(card, { from: anchor, to: anchor }, removedMarks);
    renderDiff(stageBody, header, computed, summary);
    const controls = card.root.createDiv({ cls: "tc-ai-actions" });
    return new Promise<boolean>(resolve => {
      card.decide = resolve;
      action(controls, "拒绝", () => this.close(card), "tc-ai-btn-ghost tc-ai-reject", "x");
      action(controls, "接受修改", () => this.close(card, true), "mod-cta tc-ai-accept", "check");
      card.motion.morph(fromHeight, () => card.cm.requestMeasure());
    });
  }
}
