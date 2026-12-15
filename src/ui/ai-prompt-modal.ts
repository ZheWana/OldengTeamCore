import { Modal, Notice, type App, type TFile } from "obsidian";
import { isNativeSuggestOpen, mountNativeMarkdownEditor, type MountedNativeEditor } from "./native-editor";

export class AiPromptModal extends Modal {
  private input: MountedNativeEditor | null = null;
  private composing = false;

  constructor(app: App, private readonly file: TFile, private readonly submit: (prompt: string) => void) {
    super(app);
  }

  onOpen(): void {
    const host = this.contentEl.createDiv({ cls: "team-core-ai-prompt team-core-kanban-native-editor markdown-source-view mod-cm6 is-live-preview" });
    this.input = mountNativeMarkdownEditor(this.app, host, { initialValue: "", sourceFile: this.file });
    if (!this.input?.editor) {
      this.close();
      new Notice("无法打开笔记编辑器");
      return;
    }
    host.querySelector(".cm-content")?.setAttribute("aria-label", "修改意见");
    host.addEventListener("compositionstart", () => { this.composing = true; }, true);
    host.addEventListener("compositionend", () => { this.composing = false; }, true);
    host.addEventListener("keydown", event => {
      if (event.key !== "Enter" || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return;
      // Let the IME or Obsidian's completion menu consume its own confirmation key.
      if (this.composing || event.isComposing || isNativeSuggestOpen()) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.shiftKey) this.input?.editor?.replaceSelection("\n");
      else if (!event.repeat) this.send();
    }, true);
    const actions = this.contentEl.createDiv("modal-button-container");
    actions.createSpan({ cls: "setting-item-description", text: "Enter 发送，Shift + Enter 换行" });
    actions.createEl("button", { text: "发送", cls: "mod-cta" }).onclick = () => this.send();
    host.ownerDocument.defaultView?.requestAnimationFrame(() => this.input?.focus());
  }

  private send(): void {
    const prompt = this.input?.getValue().trim();
    if (!prompt || this.composing) return;
    try {
      this.submit(prompt);
      this.close();
    } catch (error) {
      new Notice(error instanceof Error ? error.message : String(error));
    }
  }

  onClose(): void {
    this.input?.destroy();
    this.input = null;
    this.contentEl.empty();
  }
}
