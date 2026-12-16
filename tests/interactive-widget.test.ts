import { afterEach, expect, it, vi } from "vitest";
import { parseHTML } from "linkedom";
import { FileSystemAdapter, MarkdownRenderer, MarkdownView, Notice, Platform, type MarkdownPostProcessorContext, type MarkdownRenderChild } from "obsidian";
import { BookAnnotations, parseAnnotations } from "../src/book-annotations";
import { BookArticleModal } from "../src/ui/book-article-modal";
import { BookClips } from "../src/ui/book-ai-panel";
import { PromptQueue } from "../src/ai-events";
import { mountNativeMarkdownEditor } from "../src/ui/native-editor";
import { replyInsertion, replyMarkdown, WIDGET_LIMIT } from "../src/ai-reply";
import { renderInteractiveBlock } from "../src/ui/interactive-widget";
import { CardMotion } from "../src/ui/card-motion";
import { InlineAi } from "../src/ui/inline-ai";

vi.mock("obsidian", async original => ({ ...await original<object>(),
  MarkdownView: class {},
  Notice: vi.fn(class {}),
  Platform: { isMobile: false },
  FileSystemAdapter: class {},
  Modal: class {
    constructor(readonly app: unknown) {}
    setTitle() {}
    close() {}
  },
  setIcon: vi.fn(),
  MarkdownRenderer: { render: async (_app: unknown, message: string, el: HTMLElement) => { el.textContent = message; } },
  Component: class {
    children: MarkdownRenderChild[] = [];
    load() {}
    addChild(child: MarkdownRenderChild) { this.children.push(child); child.onload(); }
    unload() { this.children.splice(0).forEach(child => child.unload()); }
  },
  MarkdownRenderChild: class {
    cleanups: (() => void)[] = [];
    constructor(readonly containerEl: HTMLElement) {}
    register(fn: () => void) { this.cleanups.push(fn); }
    registerDomEvent(el: Window, name: string, cb: EventListener) {
      el.addEventListener(name, cb);
      this.register(() => el.removeEventListener(name, cb));
    }
    unload() { this.cleanups.forEach(fn => fn()); }
  }
}));

vi.mock("../src/ui/native-editor", () => ({ mountNativeMarkdownEditor: vi.fn(), isNativeSuggestOpen: () => false }));

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function fixture(reduce = false) {
  const { document, window } = parseHTML("<html><body><div></div></body></html>");
  vi.stubGlobal("matchMedia", () => ({ matches: reduce }));
  vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "#123abc" }));
  const root = document.querySelector("div")!;
  root.createDiv = ({ text }) => { const el = document.createElement("div"); el.textContent = text; root.append(el); return el; };
  root.createEl = (name, { attr }) => {
    const el = document.createElement(name);
    for (const [key, value] of Object.entries(attr)) el.setAttribute(key, String(value));
    root.append(el);
    return el;
  };
  const mount = (source: string) => {
    let component!: MarkdownRenderChild;
    renderInteractiveBlock(source, root, { addChild(child: MarkdownRenderChild) { component = child; child.onload(); } } as MarkdownPostProcessorContext);
    return component;
  };
  return { root, window, mount };
}

it("shows inline feedback for empty or excessive UTF-8 blocks", () => {
  const { root, mount } = fixture();
  const empty = mount("\n  ");
  expect(root.textContent).toContain("为空");
  empty.unload();
  mount("图".repeat(Math.ceil(WIDGET_LIMIT / 3)));
  expect(root.textContent).toContain("200 KiB");
  expect(root.querySelector("iframe")).toBeNull();
});

it("scopes resize events to the sandbox and removes both iframe and listener on unload", () => {
  const { root, window, mount } = fixture();
  const child = mount("<svg/>".padEnd(WIDGET_LIMIT));
  const frame = root.querySelector("iframe")!;
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  expect(frame.srcdoc).toContain("--accent:#123abc");
  expect(frame.srcdoc).toContain("<svg/>");
  const source = {};
  Object.defineProperty(frame, "contentWindow", { value: source });
  const resize = (sender: object, origin: string, height: number) => window.dispatchEvent(Object.assign(new window.Event("message"), {
    source: sender, origin, data: { type: "tc-widget-resize", height }
  }));
  resize({}, "null", 320);
  resize(source, "other", 350);
  expect(frame.style.getPropertyValue("--tc-frame-height")).toBeFalsy();
  resize(source, "null", 1180);
  expect(frame.style.getPropertyValue("--tc-frame-height")).toBe("1180px");
  resize(source, "null", 9000);
  expect(frame.style.getPropertyValue("--tc-frame-height")).toBe("4096px");
  child.unload();
  expect(root.querySelector("iframe")).toBeNull();
  resize(source, "null", 150);
  expect(frame.style.getPropertyValue("--tc-frame-height")).toBe("4096px");
});

it.each(["", "\n", "\n下文", "\n\n下文"])("inserts outside the fence without stacking empty lines before %j", tail => {
  const doc = "选区" + tail;
  const markdown = replyMarkdown({ message: "说明", html: "<pre>```</pre>" });
  const { changes, selection } = replyInsertion(doc, 2, markdown);
  const result = doc.slice(0, changes.from) + changes.insert + tail;
  expect(result).toBe("选区\n\n说明\n\n````interactive-html\n<pre>```</pre>\n````\n\n" + tail.trim());
  expect(result.slice(selection.anchor - 1, selection.anchor + 1)).toBe("\n\n");
});

it("enters once, ignores descendant animations, and safely times out if closing loses its end event", () => {
  vi.useFakeTimers();
  const { root, window } = fixture();
  const motion = new CardMotion(root);
  motion.enter();
  const end = () => Object.assign(new window.Event("animationend", { bubbles: true }), { animationName: "tc-ai-entering" });
  root.appendChild(root.ownerDocument.createElement("div")).dispatchEvent(end());
  expect(root.classList.contains("is-entering")).toBe(true);
  root.dispatchEvent(end());
  motion.enter();
  expect(root.classList.contains("is-entering")).toBe(false);
  const done = vi.fn();
  motion.close(done);
  expect(done).not.toHaveBeenCalled();
  vi.advanceTimersByTime(500);
  expect(done).toHaveBeenCalledOnce();
});

it("morphs card height smoothly across stage transitions and cleans up on transitionend or timeout", () => {
  vi.useFakeTimers();
  const { root, window } = fixture();
  let height = 44;
  root.getBoundingClientRect = () => ({ height } as DOMRect);
  const motion = new CardMotion(root);
  motion.enter();
  root.dispatchEvent(Object.assign(new window.Event("animationend", { bubbles: true }), { animationName: "tc-ai-entering" }));
  const from = motion.capture();
  expect(from).toBe(44);
  height = 280;
  const done = vi.fn();
  motion.morph(from, done);
  expect(root.classList.contains("is-morphing")).toBe(true);
  expect(root.style.height).toBe("280px");
  root.dispatchEvent(Object.assign(new window.Event("transitionend"), { propertyName: "height" }));
  expect(root.classList.contains("is-morphing")).toBe(false);
  expect(root.style.height).toBe("");
  expect(done).toHaveBeenCalledOnce();
});

it("skips both animations for reduced motion", () => {
  const { root } = fixture(true);
  const motion = new CardMotion(root);
  motion.enter();
  const done = vi.fn();
  motion.close(done);
  expect(root.className).toBe("");
  expect(done).toHaveBeenCalledOnce();
});

it("preempts a closing card before the busy check, and destroys without a late callback", () => {
  vi.useFakeTimers();
  const { root } = fixture();
  vi.stubGlobal("createDiv", () => root.appendChild(root.ownerDocument.createElement("div")));
  const cm = { state: { selection: { main: { to: 0 } }, field: () => true }, dom: root, dispatch: vi.fn() };
  const ai = new InlineAi({ workspace: { getActiveViewOfType: () => null } } as never, {} as never);
  const open = () => ai["create"]({ cm } as never, { path: "a.md" } as never, null, "composing");
  const first = open();
  first.root.empty = vi.fn();
  expect(open).toThrow(/请先完成/);
  ai["close"](first);
  const next = open();
  next.root.empty = vi.fn();
  expect(first.root.empty).toHaveBeenCalledOnce();
  expect(ai["cards"].size).toBe(1);
  ai.destroy();
  expect(ai["cards"].size).toBe(0);
  vi.runAllTimers();
  expect(cm.dispatch).toHaveBeenCalledTimes(2);
});

function cardFixture() {
  const { root } = fixture(true);
  const doc = root.ownerDocument;
  vi.stubGlobal("requestAnimationFrame", (fn: () => void) => fn());
  const create = (parent: HTMLElement, tag: string, opts: { cls?: string; text?: string; attr?: Record<string, string> } = {}) => {
    const el = doc.createElement(tag);
    if (opts.cls) el.className = opts.cls;
    if (opts.text) el.textContent = opts.text;
    for (const [name, value] of Object.entries(opts.attr ?? {})) el.setAttribute(name, value);
    Object.assign(el, {
      createDiv: options => create(el, "div", options), createSpan: options => create(el, "span", options),
      createEl: (name, options) => create(el, name, options), appendText: text => el.append(text),
      empty: () => el.replaceChildren(), scrollIntoView: vi.fn()
    });
    parent.append(el);
    return el;
  };
  vi.stubGlobal("createDiv", opts => create(root, "div", opts));
  const clipboard = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText: clipboard } });
  const file = { path: "a.md" };
  const cm = {
    state: { selection: { main: { to: 0 } }, field: () => true, doc: { lineAt: () => ({ to: 0 }), length: 0, toString: () => "" } },
    dom: root, dispatch: vi.fn(), requestMeasure: vi.fn(), focus: vi.fn()
  };
  const view = Object.assign(new MarkdownView(), { file, editor: { cm }, getMode: () => "source" });
  const leaf = { view, openFile: vi.fn(async () => {}) };
  const app = { workspace: { getActiveViewOfType: () => view, getLeavesOfType: () => [leaf], getLeaf: () => leaf, revealLeaf: vi.fn() }, vault: { getFileByPath: () => file } };
  const events = new PromptQueue(() => true);
  const bridge = { events, enqueue: events.push.bind(events), getRuntimeInfo: () => ({ running: true }), checkBookAccess: vi.fn() };
  const ai = new InlineAi(app as never, bridge as never);
  let draft = "";
  vi.mocked(mountNativeMarkdownEditor).mockImplementation((_app, _host, options) => {
    draft = options.initialValue;
    return { editor: {}, getValue: () => draft, destroy: vi.fn(), focus: vi.fn() } as never;
  });
  const click = (label: string) => [...root.querySelectorAll("button")].find(b => b.textContent === label)!.click();
  return { root, app, file, cm, leaf, ai, events, click, clipboard, create, bridge, type: (text: string) => { draft = text; } };
}

async function conversation() {
  const fixture = cardFixture();
  const { ai, events, file, cm, click } = fixture;
  const first = events.get(events.push(file.path, "示例", null).id)!;
  await ai.reply(first, { message: "第一轮", html: "<svg/>" });
  const card = ai["cards"].get(cm as never)!;
  const next = async (message: string) => {
    click("发送");
    await ai.reply(events.get(events.currentSequence())!, { message });
  };
  return { ...fixture, card, next };
}

it("saves the selected reader turn as a normal annotation and invalidates closed book requests", async () => {
  const { ai, file, events, click, root, create, type } = cardFixture();
  const book = { path: file.path, title: "海岸", ebook: "assets/book.epub" };
  const excerpt = { spine: 1, start: 3, end: 5, chapter: "第二章", quote: "灯塔" };
  const createNote = vi.fn(async () => {});
  const vault = { getFolderByPath: () => true, getAbstractFileByPath: () => null, getMarkdownFiles: () => [], adapter: { exists: async () => false }, create: createNote };
  const annotations = new BookAnnotations({ vault } as never, () => "Alice");
  vi.spyOn(annotations, "book").mockReturnValue(book);
  const host = create(root, "div");
  await ai.askBook({ host, shared: false, context: { title: book.title, bookPath: book.path, chapter: excerpt.chapter, quote: excerpt.quote },
    save: markdown => annotations.add(book, excerpt, "yellow", markdown, undefined, false) });
  type("介绍灯塔");click("发送");
  const first = events.get(1)!;
  expect(first).toMatchObject({ type: "book_prompt", path: file.path, book: { quote: "灯塔" } });
  await ai.replyBook(first, { message: "第一轮", html: "<svg/>" });
  click("继续追问");
  expect(host.querySelector(".tc-ai-history-pane iframe")).not.toBeNull();
  type("再举一例");click("发送");
  await expect(ai.replyBook(first, { message: "过期" })).rejects.toThrow(/关闭/);
  await ai.replyBook(events.get(2)!, { message: "第二轮" });
  click("1");click("存为批注");
  await vi.waitFor(() => expect(host.querySelector(".tc-book-ai")).toBeNull());
  expect(createNote).toHaveBeenCalledOnce();
  const [path, text] = createNote.mock.calls[0];
  expect(path).toBe("私人笔记/读书批注/《海岸》- Alice.md");
  expect(parseAnnotations(text)[0]).toMatchObject({ ...excerpt, thought: "第一轮\n\n```interactive-html\n<svg/>\n```" });
  expect(events.poll(false)).toEqual([]);
});

it("removes stale PNGs and only releases shared AI crops after the final reader closes", async () => {
  const { root } = fixture();
  const dir = ".config/plugins/team-core/ai-clips";
  const stale = `${dir}/${"0".repeat(64)}.png`;
  const adapter = Object.assign(Object.create(FileSystemAdapter.prototype), {
    exists: async () => true, list: async () => ({ files: [stale, `${dir}/keep.png`] }),
    writeBinary: vi.fn(), remove: vi.fn(), getFullPath: (path: string) => `C:/vault/${path}`
  });
  const clips = new BookClips({ vault: { configDir: ".config", adapter } } as never);
  const other = root.ownerDocument.createElement("div"), image = new Blob(["pixels"]);
  const [a, b] = await Promise.all([clips.acquire(root, image), clips.acquire(other, image)]);
  expect(a).toEqual(b);
  expect(adapter.writeBinary).toHaveBeenCalledOnce();
  clips.release(root);
  await clips["pending"];
  expect(adapter.remove.mock.calls).toEqual([[stale]]);
  clips.release(other);
  await clips["pending"];
  expect(adapter.remove.mock.calls).toEqual([[stale], [a.slice("C:/vault/".length)]]);
});

it("checks access before creating a private draft, then sends its requirements in source mode for a Diff", async () => {
  const { root, app, create, file, ai, leaf, bridge, events } = cardFixture();
  const book = { title: "海岸", path: "私人笔记/书库/海岸.md" };
  file.path = "私人笔记/书库/长文/读书笔记.md";
  const library = { createArticle: vi.fn(async () => file) };
  const modal = new BookArticleModal(app as never, library as never, book, true, ai);
  modal.contentEl = create(root, "div");
  modal.onOpen();
  const form = root.querySelector("form")!;
  const submit = () => form.onsubmit!({ preventDefault() {}, submitter: form.querySelector(".tc-ai-organize") } as SubmitEvent);
  form.querySelector<HTMLInputElement>("[name=requirements]")!.value = "按意象整理";
  bridge.checkBookAccess.mockImplementationOnce(() => { throw new Error("未授权 AI 访问私人笔记"); });
  submit();
  expect(Notice).toHaveBeenCalledWith("未授权 AI 访问私人笔记");
  expect(library.createArticle).not.toHaveBeenCalled();
  expect(events.currentSequence()).toBe(0);
  submit();
  await vi.waitFor(() => expect(events.currentSequence()).toBe(1));
  expect(library.createArticle).toHaveBeenCalledWith(book.path, "《海岸》读书笔记", "私人笔记/书库/长文", true);
  expect(leaf.openFile).toHaveBeenCalledWith(file, { active: true, state: { mode: "source" } });
  expect(events.get(1)).toMatchObject({ type: "note_prompt", path: file.path, prompt: expect.stringMatching(/海岸\.md[\s\S]*原始批注[\s\S]*按意象整理[\s\S]*read_private_note[\s\S]*propose_note_edit/) });
  expect(root.querySelector(".tc-ai-card[data-stage=waiting]")).not.toBeNull();
  ai.destroy();
});

it("only offers AI article drafting on a running desktop bridge", () => {
  const { root, app, create, ai, bridge } = cardFixture();
  const visible = (draft: boolean) => {
    const modal = new BookArticleModal(app as never, {} as never, { path: "书.md", title: "书" }, draft, ai);
    modal.contentEl = create(root, "div");
    modal.onOpen();
    return !!modal.contentEl.querySelector(".tc-ai-organize");
  };
  expect(visible(false)).toBe(false);
  try {
    Platform.isMobile = true;
    expect(visible(true)).toBe(false);
  } finally { Platform.isMobile = false; }
  bridge.getRuntimeInfo = () => ({ running: false });
  expect(visible(true)).toBe(false);
});

it("selects a prior turn for copy and insertion, with its own widget and event ID", async () => {
  const { ai, root, cm, card, click, next, type, clipboard } = await conversation();
  expect(root.querySelector(".tc-ai-turns")).toBeNull();
  const firstFrame = root.querySelector("iframe");
  click("继续追问");
  expect(root.querySelector(".tc-ai-history-pane iframe")).toBe(firstFrame);
  expect(root.querySelector(".tc-ai-turn.is-active")?.textContent).toBe("1");
  type("再举一例");
  await next("第二轮");
  expect(card.history.map(t => t.reply.message)).toEqual(["第一轮", "第二轮"]);
  expect(root.querySelector(".tc-ai-turn.is-active")?.textContent).toBe("2");
  expect(root.querySelector("iframe")).toBeNull();
  click("1");
  await Promise.resolve();
  expect(root.querySelector(".tc-ai-id")?.textContent).toBe("#1");
  expect(root.querySelector(".tc-ai-answer")?.textContent).toBe("第一轮");
  expect(root.querySelectorAll("iframe")).toHaveLength(1);
  expect(card.event?.id).toBe(2);
  const markdown = "第一轮\n\n```interactive-html\n<svg/>\n```";
  click("复制回复");
  expect(clipboard).toHaveBeenCalledWith(markdown);
  click("插入到下方");
  expect(cm.dispatch).toHaveBeenCalledWith(replyInsertion("", 0, markdown));
  expect(ai["cards"].size).toBe(0);
  expect(root.querySelector("iframe")).toBeNull();
});

it("keeps the mounted follow-up editor and draft across turn switches, collapse and late Markdown renders", async () => {
  const { ai, root, card, click, next, type } = await conversation();
  click("继续追问");
  type("继续");
  await next("第二轮");
  click("继续追问");
  const input = card.input!;
  const draft = "对照两次回答\n  保留空格 ";
  type(draft);
  let finish!: () => void;
  vi.spyOn(MarkdownRenderer, "render").mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  click("1");
  click("2");
  finish();
  await Promise.resolve();
  expect(root.querySelector(".tc-ai-history-pane .tc-ai-answer")?.textContent).toBe("第二轮");
  expect(root.querySelector("iframe")).toBeNull();
  click("收起参考回复");
  expect(root.querySelector(".tc-ai-history-pane")?.hidden).toBe(true);
  click("展开参考回复");
  click("1");
  await Promise.resolve();
  expect(root.querySelector(".tc-ai-history-pane iframe")).not.toBeNull();
  expect(card.input).toBe(input);
  expect(input.destroy).not.toHaveBeenCalled();
  expect(card.draft).toBe(draft);
  expect(input.getValue()).toBe(draft);
  click("收起参考回复");
  await next("第三轮");
  expect(input.destroy).toHaveBeenCalledOnce();
  expect(card.event?.prompt).toBe(draft.trim());
  expect(card.draft).toBe("");
  expect(card.historyCollapsed).toBe(false);
  expect(root.querySelector(".tc-ai-turn.is-active")?.textContent).toBe("3");
  click("继续追问");
  expect(card.input?.getValue()).toBe("");
  expect(root.querySelector(".tc-ai-history-pane")?.hidden).toBe(false);
  ai.destroy();
});
