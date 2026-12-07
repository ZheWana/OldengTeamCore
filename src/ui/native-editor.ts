import type { App, Component, Editor, TFile } from "obsidian";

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
  const sourceFile = options.sourceFile;
  const controller: Record<string, unknown> = {
    app,
    showSearch: () => {},
    toggleMode: () => {},
    onMarkdownScroll: () => {},
    getMode: () => "source",
    scroll: 0,
    editMode: null,
    get editor() { return instance?.editor; },
    get file() { return sourceFile; },
    get path() { return sourceFile?.path ?? ""; }
  };

  instance = new NativeEditorCtor(app, hostEl, controller);
  controller.editMode = instance;
  instance.load();
  instance.set(options.initialValue);

  const workspaceWithActive = app.workspace as unknown as { activeEditor?: unknown };
  const prevActiveEditor = workspaceWithActive.activeEditor;
  workspaceWithActive.activeEditor = controller;

  let destroyed = false;
  return {
    instance,
    get editor() { return instance?.editor; },
    getValue(): string {
      return instance?.editor?.getValue() ?? instance?.get() ?? "";
    },
    focus(): void {
      hostEl.querySelector<HTMLElement>(".cm-content")?.focus({ preventScroll: true });
      instance?.cm?.focus();
      instance?.editor?.focus();
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      if (workspaceWithActive.activeEditor === controller && prevActiveEditor !== undefined) {
        workspaceWithActive.activeEditor = prevActiveEditor;
      }
      try { instance?.unload(); } catch { /* ignore */ }
    }
  };
}
