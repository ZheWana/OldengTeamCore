import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";

vi.mock("obsidian", () => ({
  MarkdownView: class MarkdownView {}
}));

import { MarkdownView } from "obsidian";
import { mountNativeMarkdownEditor } from "../src/ui/native-editor";

class FakeNativeEditorBase {
  value = "";
  _loaded = false;
  editor = { getValue: () => this.value, focus: vi.fn() };
  cm = { focus: vi.fn() };
  constructor(public app: App, public containerEl: HTMLElement, public owner: Record<string, unknown>) {}
  load() { this._loaded = true; }
  unload() { this._loaded = false; }
  set(value: string) { this.value = value; }
  get() { return this.value; }
}

class FakeEmbedEditor extends FakeNativeEditorBase {}

function setupDom() {
  const dom = parseHTML("<html><body><div id='note'></div><div id='host'><div class='cm-content' tabindex='0'></div></div></body></html>");
  const prevDoc = globalThis.document;
  const prevNode = globalThis.Node;
  const prevElement = globalThis.Element;
  const prevCreateDiv = (globalThis as Record<string, unknown>).createDiv;
  globalThis.document = dom.document as unknown as Document;
  globalThis.Node = dom.Node as unknown as typeof Node;
  globalThis.Element = dom.Element as unknown as typeof Element;
  (globalThis as Record<string, unknown>).createDiv = () => dom.document.createElement("div");
  return {
    dom,
    restore() {
      globalThis.document = prevDoc;
      globalThis.Node = prevNode;
      globalThis.Element = prevElement;
      (globalThis as Record<string, unknown>).createDiv = prevCreateDiv;
    }
  };
}

function makeApp(mainView: unknown, leaves: Array<{ view: unknown }>) {
  // Obsidian 1.15.1 stores only embedded overrides. A plain property masks
  // the stuck-editor bug because it accepts assignments of MarkdownView.
  let override: unknown = mainView instanceof MarkdownView ? null : mainView;
  const workspace = {
    get activeEditor(): unknown { return override ?? leaves[0]?.view ?? null; },
    set activeEditor(value: unknown) { if (!(value instanceof MarkdownView)) override = value; },
    getLeavesOfType: vi.fn(() => leaves),
    getActiveViewOfType: vi.fn(() => (leaves[0]?.view ?? null))
  };
  return {
    workspace,
    embedRegistry: {
      embedByExtension: {
        md: (ctx: { app: App; containerEl: HTMLElement }) => ({
          editMode: null as FakeEmbedEditor | null,
          load() {},
          unload() {},
          showEditor() { this.editMode = new FakeEmbedEditor(ctx.app, ctx.containerEl, {}); }
        })
      }
    }
  } as unknown as App & { workspace: typeof workspace };
}

describe("mountNativeMarkdownEditor activeEditor lifecycle", () => {
  let cleanup: (() => void) | null = null;

  afterEach(() => {
    cleanup?.();
    cleanup = null;
  });

  it("follows focus between inline editor and main note and restores on destroy", () => {
    const env = setupDom();
    cleanup = env.restore;
    const noteEl = env.dom.document.getElementById("note") as unknown as HTMLElement;
    const hostEl = env.dom.document.getElementById("host") as unknown as HTMLElement;
    const mainView = Object.assign(Object.create(MarkdownView.prototype) as Record<string, unknown>, {
      containerEl: noteEl,
      editor: { getValue: () => "alpha" }
    });
    const app = makeApp(mainView, [{ view: mainView }]);

    const mounted = mountNativeMarkdownEditor(app, hostEl, { initialValue: "**draft**", sourceFile: null });
    expect(mounted).not.toBeNull();
    // Mounting alone should not steal activeEditor before focus enters the inline box.
    expect(app.workspace.activeEditor).toBe(mainView);

    // Focusing inline editor claims activeEditor.
    mounted!.focus();
    expect(app.workspace.activeEditor).not.toBe(mainView);
    expect((app.workspace.activeEditor as { editor?: { getValue(): string } }).editor?.getValue()).toBe("**draft**");

    // Moving focus back to the main note hands activeEditor back immediately.
    const focusOut = new env.dom.Event("focusout") as unknown as FocusEvent;
    Object.defineProperty(focusOut, "relatedTarget", { value: noteEl });
    hostEl.dispatchEvent(focusOut);
    expect(app.workspace.activeEditor).toBe(mainView);

    // Focusing back into inline box re-claims, and destroying restores mainView.
    hostEl.dispatchEvent(new env.dom.Event("focusin") as unknown as FocusEvent);
    expect(app.workspace.activeEditor).not.toBe(mainView);
    mounted!.destroy();
    expect(app.workspace.activeEditor).toBe(mainView);
  });

  it("follows the newly active leaf and does not clear another editor's override on destroy", () => {
    const env = setupDom();
    cleanup = env.restore;
    const host = env.dom.document.getElementById("host") as unknown as HTMLElement;
    const view = () => Object.assign(Object.create(MarkdownView.prototype) as Record<string, unknown>, {
      containerEl: env.dom.document.getElementById("note"), editor: {}
    });
    const first = view();
    const second = view();
    const leaves = [{view:first}, {view:second}];
    const app = makeApp(first, leaves);
    const mounted = mountNativeMarkdownEditor(app, host, {initialValue:"draft", sourceFile:null})!;
    mounted.focus();
    leaves.reverse();
    host.dispatchEvent(new env.dom.Event("focusout") as unknown as FocusEvent);
    expect(app.workspace.activeEditor).toBe(second);
    mounted.focus();
    const other = {editor:{}, containerEl:env.dom.document.body};
    Reflect.set(app.workspace, "activeEditor", other);
    mounted.destroy();
    expect(app.workspace.activeEditor).toBe(other);
  });

  it("allows the final selection notification to read its owner after a modal closes", () => {
    const env = setupDom();
    cleanup = env.restore;
    const host = env.dom.document.getElementById("host") as unknown as HTMLElement;
    const app = makeApp(null, []);
    const mounted = mountNativeMarkdownEditor(app, host, {initialValue:"card", sourceFile:null})!;
    mounted.focus();
    const owner = app.workspace.activeEditor as {editor: {getValue(): string}};
    mounted.destroy();
    expect(app.workspace.activeEditor).toBeNull();
    expect(mounted.editor).toBeUndefined();
    expect(owner.editor.getValue()).toBe("card");
  });

  it("keeps activeEditor while moving focus to suggestion popover and never restores a dead editor", () => {
    const env = setupDom();
    cleanup = env.restore;
    const noteEl = env.dom.document.getElementById("note") as unknown as HTMLElement;
    const hostEl = env.dom.document.getElementById("host") as unknown as HTMLElement;
    const suggest = env.dom.document.createElement("div");
    suggest.className = "suggestion-container";
    const suggestItem = env.dom.document.createElement("div");
    suggest.appendChild(suggestItem);
    env.dom.document.body.appendChild(suggest);

    const deadView = Object.assign(Object.create(MarkdownView.prototype) as Record<string, unknown>, {
      containerEl: noteEl,
      editor: { getValue: () => "old" }
    });
    const leaves = [{ view: deadView }];
    const app = makeApp(deadView, leaves);

    const mounted = mountNativeMarkdownEditor(app, hostEl, { initialValue: "draft", sourceFile: null });
    mounted!.focus();
    const controller = app.workspace.activeEditor;

    // Focus moving into suggestion popover must not release controller.
    const toSuggest = new env.dom.Event("focusout") as unknown as FocusEvent;
    Object.defineProperty(toSuggest, "relatedTarget", { value: suggestItem });
    hostEl.dispatchEvent(toSuggest);
    expect(app.workspace.activeEditor).toBe(controller);

    // If the previously active note was unloaded/closed, destroy must not restore it.
    noteEl.remove();
    leaves.length = 0;
    mounted!.destroy();
    expect(app.workspace.activeEditor).toBeNull();
  });
});
