import type { Editor } from "obsidian";
import { isPrivatePath } from "./vault";

export class BridgeError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export function conflict(message = "笔记已变更，请重新读取后再提交"): never {
  throw new BridgeError("conflict", message);
}

export interface PromptSelection {
  text: string;
  fromLine: number;
  toLine: number;
  beforeContext: string;
  afterContext: string;
}

export function captureSelection(editor: Editor): PromptSelection | null {
  const text = editor.getSelection();
  if (!text) return null;
  const from = editor.getCursor("from");
  const to = editor.getCursor("to");
  const last = Math.min(editor.lastLine(), to.line + 2);
  return {
    text, fromLine: from.line + 1, toLine: to.line + 1,
    beforeContext: editor.getRange({ line: Math.max(0, from.line - 2), ch: 0 }, from),
    afterContext: editor.getRange(to, { line: last, ch: editor.getLine(last).length })
  };
}

export function selectionRange(body: string, selection: PromptSelection) {
  const { beforeContext, text, afterContext } = selection;
  const normalized = body.replace(/\r\n/g, "\n");
  const anchor = beforeContext + text + afterContext;
  const at = normalized.indexOf(anchor);
  if (!text || at < 0 || normalized.indexOf(anchor, at + 1) >= 0) conflict("原选区及上下文已变更或不唯一，请重新选择");
  const start = at + beforeContext.length;
  // Translate the two offsets back into the original string without changing unrelated CRLFs.
  const offset = (n: number) => {
    let raw = 0;
    for (let i = 0; i < n; i++) raw += body.startsWith("\r\n", raw) ? 2 : 1;
    return raw;
  };
  return { from: offset(start), to: offset(start + text.length) };
}

export function replaceSelection(body: string, selection: PromptSelection, replacement: string): string {
  const { from, to } = selectionRange(body, selection);
  return body.slice(0, from) + replacement + body.slice(to);
}

export interface BookPrompt {
  title: string;
  bookPath: string;
  citation?: string;
  chapter?: string;
  page?: number;
  quote: string;
  imagePath?: string;
}

export interface PromptEvent {
  id: number;
  type: "selection_prompt" | "note_prompt" | "book_prompt";
  book?: BookPrompt;
  path: string;
  prompt: string;
  createdAt: number;
  selection: PromptSelection | null;
  consumedAt?: number;
  localOnly?: boolean;
}

export class PromptQueue {
  private events: PromptEvent[] = [];
  private sequence = 0;
  private readonly listeners = new Set<(event: PromptEvent) => boolean>();

  constructor(private readonly allowPrivate: () => boolean, private readonly onAdvance?: (sequence: number) => void) {}

  currentSequence(): number { return this.sequence; }
  seedSequence(sequence: number): void {
    if (Number.isSafeInteger(sequence) && sequence > this.sequence) this.sequence = sequence;
  }

  clear(): void { this.events = []; }
  cancel(id: number): void { this.events = this.events.filter(event => event.id !== id); }
  purgeDenied(): void {
    if (!this.allowPrivate()) this.events = this.events.filter(event => !isPrivatePath(event.path));
  }

  push(path: string, prompt: string, selection: PromptSelection | null, book?: BookPrompt, localOnly = false) {
    if (book && (selection || book.bookPath !== path)) conflict("书籍卡与阅读选区不匹配");
    if (isPrivatePath(path) && !this.allowPrivate()) throw new BridgeError("permission_denied", "未授权 AI 访问私人笔记");
    const event: PromptEvent = { id: ++this.sequence, type: book ? "book_prompt" : selection ? "selection_prompt" : "note_prompt", createdAt: Date.now(), path, prompt, selection };
    if (book) event.book = { ...book };
    if (localOnly) event.localOnly = true;
    this.onAdvance?.(this.sequence);
    if (this.events.length === 50) this.events.shift();
    this.events.push(event);
    if (localOnly) return { id: event.id, delivered: false };
    let delivered = false;
    for (const listener of this.listeners) if (listener(event)) delivered = true;
    return { id: event.id, delivered };
  }

  get(id: number): PromptEvent | undefined {
    this.purgeDenied();
    return this.events.find(event => event.id === id);
  }

  poll(unread = true, consume = true) {
    this.purgeDenied();
    return this.events.filter(e => !e.localOnly && (!unread || !e.consumedAt)).map(e => {
      if (consume) e.consumedAt ??= Date.now();
      return { ...e };
    });
  }

  // A stream wakes one process. Only poll acknowledges delivery, so a disconnect is replayable.
  watch(send: (event: PromptEvent) => void): () => void {
    const listener = (event: PromptEvent) => {
      this.listeners.delete(listener);
      send(event);
      return true;
    };
    const pending = this.poll(true, false)[0];
    if (pending) listener(pending);
    else this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

export function nonnegative(value: unknown, fallback = 0): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new BridgeError("invalid_arguments", "需要非负整数");
  return value;
}

export function noteSection(content: string, args: Record<string, unknown>) {
  if (args.heading === undefined && args.start_line === undefined && args.end_line === undefined) return { content };
  const lines = content.split(/\r?\n/);
  let start = nonnegative(args.start_line, 1);
  let end = Math.min(nonnegative(args.end_line, lines.length), lines.length);
  if (args.heading !== undefined) {
    if (typeof args.heading !== "string" || !args.heading.trim() || args.start_line !== undefined || args.end_line !== undefined) {
      throw new BridgeError("invalid_arguments", "heading 应为非空标题，不能与行号混用");
    }
    let level = 0;
    let fence = "";
    for (const [i, line] of lines.entries()) {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (fence) {
        if (marker?.startsWith(fence) && marker === line.trim()) fence = "";
        continue;
      }
      if (marker) { fence = marker; continue; }
      const h = /^ {0,3}(#{1,6})\s+(.+)$/.exec(line);
      if (!h) continue;
      if (level && h[1].length <= level) { end = i; break; }
      if (!level && h[2].replace(/\s+#+\s*$/, "").trim() === args.heading.trim()) {
        level = h[1].length;
        start = i + 1;
      }
    }
    if (!level) throw new BridgeError("not_found", "未找到标题");
  }
  if (!start || start > end) throw new BridgeError("invalid_arguments", "行号范围无效");
  return { content: lines.slice(start - 1, end).join("\n"), start_line: start, end_line: end, total_lines: lines.length };
}
