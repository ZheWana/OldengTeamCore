import { Modal, Notice, type App } from "obsidian";
import type { BookRef } from "../book-annotations";
import type { BookLibrary } from "../book-library";
import { isPrivatePath } from "../vault";

export class BookArticleModal extends Modal {
  constructor(app: App, private library: BookLibrary, private book: BookRef, private draft = false) { super(app); }

  onOpen(): void {
    this.setTitle(this.draft ? "从批注起草长文" : "写关联长文");
    const form = this.contentEl.createEl("form", { cls: "team-core-book-form" });
    form.createEl("p", { text: `关联书籍：《${this.book.title}》` });
    const personal = isPrivatePath(this.book.path);
    const scope = personal ? "私人" : "公共";
    if (this.draft) form.createEl("small", { text: `将你的全部摘录和想法（含私人批注）复制到${scope}长文，原批注保留。` });
    const title = form.createEl("label", { text: "文章标题" }).createEl("input", { type: "text", attr: { name: "title" } });
    title.required = true;
    if (this.draft) title.value = `《${this.book.title}》读书笔记`;
    const folder = form.createEl("label", { text: `${scope}目录` }).createEl("input", { type: "text", attr: { name: "folder" } });
    folder.value = personal ? "私人笔记/书库/长文" : "书库/长文";
    const actions = form.createDiv({ cls: "team-core-book-actions" });
    const cancel = actions.createEl("button", { text: "取消" });
    cancel.type = "button";
    cancel.onclick = event => { event.preventDefault(); this.close(); };
    const submit = actions.createEl("button", { type: "submit", text: this.draft ? `创建${scope}草稿` : "创建", cls: "mod-cta" });
    form.onsubmit = event => {
      event.preventDefault();
      if (!form.isConnected || submit.disabled) return;
      submit.disabled = true;
      void this.library.createArticle(this.book.path, title.value, folder.value, this.draft).then(async file => {
        this.close();
        await this.app.workspace.getLeaf("tab").openFile(file);
      }).catch((error: unknown) => {
        submit.disabled = false;
        new Notice(error instanceof Error ? error.message : "创建长文失败");
      });
    };
    title.focus();
  }
}
