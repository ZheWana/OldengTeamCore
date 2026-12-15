import { ItemView, type ViewStateResult, type WorkspaceLeaf } from "obsidian";

export class MobileRestoredView extends ItemView {
  private saved: Record<string, unknown> = {};
  constructor(leaf: WorkspaceLeaf, private readonly viewType: string) { super(leaf); }
  getViewType(): string { return this.viewType; }
  getDisplayText(): string { return "桌面专用视图"; }
  getState(): Record<string, unknown> { return this.saved; }
  async setState(state: Record<string, unknown>, result: ViewStateResult): Promise<void> {
    await super.setState(state, result);
    this.saved = state;
    this.contentEl.empty();
    this.contentEl.createEl("p", { text: "请在桌面端查看此导图。" });
    const path = state.file;
    if (typeof path === "string" && this.app.vault.getFileByPath(path)) {
      this.contentEl.createEl("button", { text: "打开笔记原文" }).onclick = () => {
        void this.leaf.setViewState({ type: "markdown", state: { file: path }, active: true });
      };
    }
  }
}
