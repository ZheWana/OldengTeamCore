import { Modal, TFile, type App } from "obsidian";
import { isNativeSuggestOpen, mountNativeMarkdownEditor, type MountedNativeEditor } from "../native-editor";

export class OutlineImageLightboxModal extends Modal {
  constructor(
    app: App,
    private readonly titleText: string,
    private readonly src: string,
    private readonly onClosed?: () => void
  ) {
    super(app);
  }

  onOpen(): void {
    const { modalEl, contentEl } = this;
    modalEl.addClass("team-core-om-lightbox-modal");
    contentEl.empty();
    contentEl.createEl("h3", { text: this.titleText, cls: "team-core-om-lightbox-title" });
    const img = contentEl.createEl("img", { cls: "team-core-om-lightbox-img" });
    img.src = this.src;
    img.alt = this.titleText;
  }

  onClose(): void {
    this.contentEl.empty();
    this.onClosed?.();
  }
}

export class OutlineNodeNoteModal extends Modal {
  private nativeEditor: MountedNativeEditor | null = null;
  private fallbackTextarea: HTMLTextAreaElement | null = null;

  constructor(
    app: App,
    private readonly options: {
      heading: string;
      initialNote: string;
      sourceFile: TFile | null;
      onSave: (nextNote: string) => void;
    }
  ) {
    super(app);
  }

  private getCurrentValue(): string {
    if (this.nativeEditor) {
      return this.nativeEditor.getValue().trim();
    }
    return (this.fallbackTextarea?.value ?? "").trim();
  }

  onOpen(): void {
    const { modalEl, contentEl } = this;
    modalEl.addClass("team-core-om-note-modal");
    contentEl.empty();

    const header = contentEl.createDiv({ cls: "team-core-om-note-modal-header" });
    header.createEl("h3", { text: `节点备注 · ${this.options.heading}` });

    const submit = () => {
      const next = this.getCurrentValue();
      this.close();
      this.options.onSave(next);
    };

    const editorHost = contentEl.createDiv({
      cls: "team-core-om-note-editor markdown-source-view mod-cm6 is-live-preview"
    });
    const mounted = mountNativeMarkdownEditor(this.app, editorHost, {
      initialValue: this.options.initialNote,
      sourceFile: this.options.sourceFile
    });

    if (mounted) {
      this.nativeEditor = mounted;

      editorHost.addEventListener("keydown", (event) => {
        if (isNativeSuggestOpen()) return;
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          submit();
        }
      }, true);

      window.requestAnimationFrame(() => {
        const ed = mounted.editor;
        if (ed) {
          const lastLine = Math.max(0, ed.lineCount() - 1);
          ed.setCursor({ line: lastLine, ch: ed.getLine(lastLine).length });
        }
        mounted.focus();
      });
    } else {
      const textarea = editorHost.createEl("textarea", {
        cls: "team-core-om-note-textarea",
        placeholder: "输入该节点的备注或正文内容（支持完整 Markdown）…"
      });
      textarea.value = this.options.initialNote;
      this.fallbackTextarea = textarea;
      textarea.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
          event.preventDefault();
          submit();
        }
      });
      window.setTimeout(() => textarea.focus(), 15);
    }

    const footer = contentEl.createDiv({ cls: "team-core-om-note-modal-footer" });
    footer.createSpan({
      cls: "team-core-om-note-modal-hint",
      text: "原生 Obsidian 编辑器 · Enter 换行 · Ctrl+Enter 保存"
    });
    const actions = footer.createDiv({ cls: "team-core-om-note-modal-actions" });
    const cancelBtn = actions.createEl("button", { text: "取消" });
    cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => this.close());
    const saveBtn = actions.createEl("button", { text: "保存备注", cls: "mod-cta" });
    saveBtn.type = "button";
    saveBtn.addEventListener("click", submit);
  }

  onClose(): void {
    if (this.nativeEditor) {
      this.nativeEditor.destroy();
      this.nativeEditor = null;
    }
    this.contentEl.empty();
  }
}
