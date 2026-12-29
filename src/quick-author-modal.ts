import { Modal, Notice, type App } from "obsidian";
import { UNCLAIMED_AUTHOR } from "./constants";

export interface QuickAuthorModalOptions {
  filepath: string;
  currentAuthors: string[];
  hasManualAssignment: boolean;
  knownAuthors: string[];
  onSave(authors: string[]): Promise<void>;
  onClear(): Promise<void>;
}

function parseAuthorInput(raw: string): string[] {
  return [...new Set(
    raw
      .split(/[,，、;\n]+/)
      .map((item) => item.trim())
      .filter((item) => Boolean(item) && item !== UNCLAIMED_AUTHOR)
  )];
}

export class QuickAuthorModal extends Modal {
  private selected: string[];

  constructor(app: App, private readonly options: QuickAuthorModalOptions) {
    super(app);
    this.selected = options.currentAuthors.filter((author) => author !== UNCLAIMED_AUTHOR);
  }

  onOpen(): void {
    const { contentEl, modalEl } = this;
    modalEl.addClass("team-core-quick-author-modal");
    contentEl.empty();

    contentEl.createEl("h3", { text: "修改文档作者" });
    contentEl.createEl("p", { text: "作者保存在笔记的 authors 属性中。未设置时按提交历史显示。" });
    contentEl.createEl("p", { cls: "team-core-quick-author-path", text: this.options.filepath });

    const inputWrap = contentEl.createDiv("team-core-quick-author-input-wrap");
    const input = inputWrap.createEl("input", {
      cls: "team-core-quick-author-input",
      attr: { type: "text", placeholder: "输入作者名称（多人可用逗号分隔）" }
    });
    input.value = this.selected.join(", ");

    const candidates = [...new Set([
      ...this.options.knownAuthors,
      ...this.selected
    ])].filter((name) => Boolean(name) && name !== UNCLAIMED_AUTHOR).sort((a, b) => a.localeCompare(b, "zh-CN"));

    const chipButtons = new Map<string, HTMLButtonElement>();
    const syncChipsFromSelection = () => {
      const activeSet = new Set(this.selected);
      for (const [name, btn] of chipButtons.entries()) {
        btn.toggleClass("is-active", activeSet.has(name));
      }
    };

    if (candidates.length) {
      contentEl.createDiv({ cls: "team-core-quick-author-label", text: "点击快捷选择成员（支持多选）" });
      const chipWrap = contentEl.createDiv("team-core-quick-author-chips");
      for (const name of candidates) {
        const chip = chipWrap.createEl("button", {
          cls: "team-core-quick-author-chip",
          text: name,
          attr: { type: "button" }
        });
        chipButtons.set(name, chip);
        chip.addEventListener("click", () => {
          const current = parseAuthorInput(input.value);
          const idx = current.indexOf(name);
          if (idx >= 0) current.splice(idx, 1);
          else current.push(name);
          this.selected = current;
          input.value = current.join(", ");
          syncChipsFromSelection();
        });
      }
      syncChipsFromSelection();
    }

    input.addEventListener("input", () => {
      this.selected = parseAuthorInput(input.value);
      syncChipsFromSelection();
    });

    const actions = contentEl.createDiv("team-core-quick-author-actions");
    const saveAction = async () => {
      const authors = parseAuthorInput(input.value);
      if (!authors.length) {
        new Notice("请至少选择或输入一位作者");
        return;
      }
      try {
        await this.options.onSave(authors);
        new Notice(`已更新作者为：${authors.join("、")}`);
        this.close();
      } catch (error) {
        new Notice(`保存作者失败：${error instanceof Error ? error.message : String(error)}`);
      }
    };

    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        void saveAction();
      }
    });

    if (this.options.hasManualAssignment) {
      const clearBtn = actions.createEl("button", { text: "清除作者", attr: { type: "button" } });
      clearBtn.addEventListener("click", () => {
        void this.options.onClear()
          .then(() => {
            new Notice("已清除作者属性");
            this.close();
          })
          .catch((error) => new Notice(`清除作者失败：${error instanceof Error ? error.message : String(error)}`));
      });
    }

    const cancelBtn = actions.createEl("button", { text: "取消", attr: { type: "button" } });
    cancelBtn.addEventListener("click", () => this.close());

    const saveBtn = actions.createEl("button", { cls: "mod-cta", text: "保存作者", attr: { type: "button" } });
    saveBtn.addEventListener("click", () => void saveAction());
  }
}
