import { MarkdownView, type App, type Component, type Editor, type TFile } from "obsidian";

export interface NativeMarkdownEditorInstance extends Component {
  editor?: Editor;
  set(value: string): void;
  get(): string;
  cm?: { focus(): void };
}

type NativeMarkdownEditorCtor = new (
  app: App,
  containerEl: HTMLElement,
  owner: Record<string, unknown>
) => NativeMarkdownEditorInstance;

export interface MountedNativeEditor {
  readonly instance: NativeMarkdownEditorInstance;
  readonly editor: Editor | undefined;
  getValue(): string;
  focus(): void;
  destroy(): void;
}

export function resolveNativeMarkdownEditorCtor(app: App): NativeMarkdownEditorCtor | null {
  try {
    const registry = (app as unknown as {
      embedRegistry?: {
        embedByExtension?: {
          md?: (
            ctx: { app: App; containerEl: HTMLElement; state: Record<string, unknown> },
            file: TFile | null,
            subpath: string
          ) => {
            load(): void;
            unload(): void;
            editable?: boolean;
            showEditor?(): void;
            editMode?: object;
          };
        };
      };
    }).embedRegistry;
    const factory = registry?.embedByExtension?.md;
    if (typeof factory !== "function") return null;
    const md = factory({ app, containerEl: createDiv(), state: {} }, null, "");
    md.load();
    md.editable = true;
    md.showEditor?.();
    const editMode = md.editMode;
    const proto1 = editMode ? (Object.getPrototypeOf(editMode) as object | null) : null;
    const proto2 = proto1 ? (Object.getPrototypeOf(proto1) as { constructor?: unknown } | null) : null;
    const ctor = typeof proto2?.constructor === "function" ? (proto2.constructor as NativeMarkdownEditorCtor) : null;
    md.unload();
    return ctor;
  } catch {
    return null;
  }
}

export function isNativeSuggestOpen(): boolean {
  const el = document.querySelector<HTMLElement>(".suggestion-container");
  if (!el) return false;
  return el.offsetParent !== null && el.getBoundingClientRect().height > 0;
}

function isLiveActiveEditor(candidate: unknown, app: App): boolean {
  if (!candidate || typeof candidate !== "object") return false;
  const view = candidate as {
    containerEl?: HTMLElement;
    editor?: Editor;
    editMode?: { _loaded?: boolean } | null;
    destroyed?: boolean;
  };
  if (view.destroyed) return false;
  if (view.containerEl && !view.containerEl.isConnected) return false;
  if (view.editMode && view.editMode._loaded === false) return false;
  if (typeof MarkdownView === "function" && candidate instanceof MarkdownView) {
    return app.workspace.getLeavesOfType("markdown").some((leaf) => leaf.view === candidate);
  }
  return Boolean(view.editor);
}

export function mountNativeMarkdownEditor(
  app: App,
  hostEl: HTMLElement,
  options: {
    initialValue: string;
    sourceFile: TFile | null;
  }
): MountedNativeEditor | null {
  const NativeEditorCtor = resolveNativeMarkdownEditorCtor(app);
  if (!NativeEditorCtor) return null;

  let instance: NativeMarkdownEditorInstance | null = null;
  let destroyed = false;
  const sourceFile = options.sourceFile;
  const controller: Record<string, unknown> = {
    app,
    containerEl: hostEl,
    showSearch: () => {},
    toggleMode: () => {},
    onMarkdownScroll: () => {},
    getMode: () => "source",
    scroll: 0,
    editMode: null,
    get destroyed() { return destroyed; },
    // Obsidian reads the event owner's editor during the final selection change
    // on blur, even after unload. Only the public handle is invalidated below.
    get editor() { return instance?.editor; },
    get file() { return sourceFile; },
    get path() { return sourceFile?.path ?? ""; }
  };

  instance = new NativeEditorCtor(app, hostEl, controller);
  controller.editMode = instance;
  instance.load();
  instance.set(options.initialValue);

  const workspaceWithActive = app.workspace as unknown as { activeEditor?: unknown };
  let savedActiveEditor: unknown = null;

  const claimActiveEditor = (): void => {
    if (destroyed) return;
    if (workspaceWithActive.activeEditor !== controller) {
      savedActiveEditor = isLiveActiveEditor(workspaceWithActive.activeEditor, app)
        ? workspaceWithActive.activeEditor
        : null;
      workspaceWithActive.activeEditor = controller;
    }
  };

  const releaseActiveEditor = (): void => {
    if (workspaceWithActive.activeEditor !== controller) return;
    // Obsidian 1.15 ignores MarkdownView assignments. Clearing the override lets
    // the getter follow the current leaf, even if it changed while we had focus.
    const saved = savedActiveEditor;
    savedActiveEditor = null;
    workspaceWithActive.activeEditor = saved && !(typeof MarkdownView === "function" && saved instanceof MarkdownView)
      && isLiveActiveEditor(saved, app) ? saved : null;
  };

  const onFocusIn = (): void => {
    claimActiveEditor();
  };

  const onFocusOut = (event: FocusEvent): void => {
    const next = event.relatedTarget as (Node & { closest?: (selector: string) => Element | null }) | null;
    if (next && typeof next.nodeType === "number") {
      if (hostEl.contains(next)) return;
      if (typeof next.closest === "function" && next.closest(".suggestion-container")) return;
    } else if (isNativeSuggestOpen()) {
      return;
    }
    releaseActiveEditor();
  };

  hostEl.addEventListener("focusin", onFocusIn);
  hostEl.addEventListener("focusout", onFocusOut);

  return {
    instance,
    get editor() { return destroyed ? undefined : instance?.editor; },
    getValue(): string {
      return instance?.editor?.getValue() ?? instance?.get() ?? "";
    },
    focus(): void {
      if (destroyed) return;
      claimActiveEditor();
      hostEl.querySelector<HTMLElement>(".cm-content")?.focus({ preventScroll: true });
      instance?.cm?.focus();
      instance?.editor?.focus();
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      hostEl.removeEventListener("focusin", onFocusIn);
      hostEl.removeEventListener("focusout", onFocusOut);
      releaseActiveEditor();
      savedActiveEditor = null;
      try { instance?.unload(); } catch { /* ignore */ }
    }
  };
}
