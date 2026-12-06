import { ButtonComponent, Modal, type App } from "obsidian";
import { parseAuthorDisplayMappings, type AuthorDisplayMappings } from "../author-display";
import { AGENTS_GUIDE_PATH, AGENTS_RULES_PATH } from "../constants";

export class SharedPluginsModal extends Modal {
  constructor(app: App, private readonly renderPlugins: (container: HTMLElement) => Promise<void>) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("team-core-shared-plugins-modal");
    this.titleEl.setText("公共插件管理");
    this.contentEl.empty();
    this.contentEl.createEl("p", {
      text: "启用后会同步该插件目录中的全部文件，包括 main.js、配置和样式。关闭后插件仍保留在本机。",
      cls: "team-core-shared-plugins-intro"
    });
    const warning = this.contentEl.createEl("p", {
      text: "公共插件包含可执行 JavaScript，远端版本会替换其他成员的本地版本。",
      cls: "team-core-shared-plugins-warning"
    });
    warning.setAttr("role", "note");
    const list = this.contentEl.createDiv("team-core-shared-plugins-list");
    list.createEl("p", { text: "正在读取本地插件……", cls: "team-core-shared-plugins-loading" });
    void this.renderPlugins(list);
    const footer = this.contentEl.createDiv("team-core-shared-plugins-footer");
    new ButtonComponent(footer).setButtonText("完成").setCta().onClick(() => this.close());
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export class AuthorDisplayMappingsModal extends Modal {
  constructor(
    app: App,
    private readonly mappings: AuthorDisplayMappings,
    private readonly onSave: (mappings: AuthorDisplayMappings) => Promise<void>
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("team-core-author-display-modal");
    this.titleEl.setText("Git 作者显示名称");
    this.contentEl.empty();
    this.contentEl.createEl("p", {
      text: "为每个需要替换显示名称的 Git 作者添加一行映射。原始名称匹配不区分大小写。",
      cls: "team-core-author-display-intro"
    });
    this.contentEl.createEl("p", {
      text: "映射仅影响本机显示和配置字符串，不会改写任何 Git 提交、服务器账户或文件内容。",
      cls: "team-core-author-display-note"
    });
    const table = this.contentEl.createDiv("team-core-author-display-table");
    const header = table.createDiv("team-core-author-display-header");
    header.createSpan({ text: "原始 Git 作者名称" });
    header.createSpan({ text: "=" });
    header.createSpan({ text: "显示名称" });
    header.createSpan({ text: "操作" });
    const rows = table.createDiv("team-core-author-display-rows");
    const rowInputs: Array<{ source: HTMLInputElement; display: HTMLInputElement }> = [];
    const addRow = (source = "", display = ""): void => {
      const row = rows.createDiv("team-core-author-display-row");
      const sourceInput = row.createEl("input", { type: "text", placeholder: "团队成员账号" });
      sourceInput.value = source;
      sourceInput.setAttr("aria-label", "原始 Git 作者名称");
      sourceInput.setAttr("spellcheck", "false");
      row.createSpan({ text: "=", cls: "team-core-author-display-equals" });
      const displayInput = row.createEl("input", { type: "text", placeholder: "显示名称" });
      displayInput.value = display;
      displayInput.setAttr("aria-label", "显示名称");
      const remove = new ButtonComponent(row)
        .setIcon("trash-2")
        .setTooltip("删除此映射")
        .onClick(() => {
          const index = rowInputs.findIndex((inputs) => inputs.source === sourceInput);
          if (index >= 0) rowInputs.splice(index, 1);
          row.remove();
        });
      remove.buttonEl.addClass("team-core-author-display-remove");
      rowInputs.push({ source: sourceInput, display: displayInput });
    };
    for (const [source, display] of Object.entries(this.mappings)) addRow(source, display);
    new ButtonComponent(this.contentEl.createDiv("team-core-author-display-add"))
      .setIcon("plus")
      .setButtonText("新增映射")
      .onClick(() => {
        addRow();
        rowInputs[rowInputs.length - 1]?.source.focus();
      });
    const error = this.contentEl.createEl("p", { cls: "team-core-author-display-error" });
    const actions = this.contentEl.createDiv("team-core-author-display-actions");
    const cancel = new ButtonComponent(actions).setButtonText("取消").onClick(() => this.close());
    const save = new ButtonComponent(actions).setButtonText("保存显示名称").setCta().onClick(async () => {
      let mappings: AuthorDisplayMappings;
      try {
        mappings = parseAuthorDisplayMappings(rowInputs.map(({ source, display }) => `${source.value}=${display.value}`).join("\n"));
        error.empty();
      } catch (cause) {
        error.setText(cause instanceof Error ? cause.message : String(cause));
        rowInputs.find(({ source, display }) => !source.value.trim() || !display.value.trim())?.source.focus();
        return;
      }
      cancel.setDisabled(true);
      save.setDisabled(true);
      try {
        await this.onSave(mappings);
        this.close();
      } catch (cause) {
        error.setText(`保存失败：${cause instanceof Error ? cause.message : String(cause)}`);
        cancel.setDisabled(false);
        save.setDisabled(false);
      }
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export class AgentsRulesModal extends Modal {
  constructor(
    app: App,
    private readonly initialContent: string,
    private readonly defaultContent: string,
    private readonly onSave: (content: string) => Promise<void>
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("team-core-diagnostics-modal");
    this.titleEl.setText("Agent 公共规范");
    this.contentEl.empty();
    this.contentEl.createEl("p", {
      text: `此规范保存在 ${AGENTS_RULES_PATH} 中，会随 Git 同步给全体团队成员。`,
      cls: "team-core-author-display-intro"
    });
    this.contentEl.createEl("p", {
      text: `插件会自动将此处内容写入本机 ${AGENTS_GUIDE_PATH} 的托管区块并防止被篡改；${AGENTS_GUIDE_PATH} 不进入 Git，成员可在托管区块下方自由维护个人规范。`,
      cls: "team-core-author-display-note"
    });
    const editor = this.contentEl.createEl("textarea", { cls: "team-core-diagnostics-text" });
    editor.value = this.initialContent;
    editor.setAttr("aria-label", "Agent 公共规范内容");
    editor.setAttr("spellcheck", "false");
    const error = this.contentEl.createEl("p", { cls: "team-core-author-display-error" });
    const actions = this.contentEl.createDiv("team-core-diagnostics-actions");
    const reset = new ButtonComponent(actions).setButtonText("恢复默认模板").onClick(() => {
      editor.value = this.defaultContent;
      error.empty();
      editor.focus();
    });
    const cancel = new ButtonComponent(actions).setButtonText("取消").onClick(() => this.close());
    const save = new ButtonComponent(actions).setButtonText("保存并更新 AGENTS.md").setCta().onClick(async () => {
      const next = editor.value.trim();
      if (!next) {
        error.setText("公共规范不能为空，如需重置请点击「恢复默认模板」。");
        editor.focus();
        return;
      }
      error.empty();
      reset.setDisabled(true);
      cancel.setDisabled(true);
      save.setDisabled(true);
      try {
        await this.onSave(editor.value);
        this.close();
      } catch (cause) {
        error.setText(`保存失败：${cause instanceof Error ? cause.message : String(cause)}`);
        reset.setDisabled(false);
        cancel.setDisabled(false);
        save.setDisabled(false);
      }
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
