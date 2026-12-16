import { MarkdownView, Modal, Notice, type App } from "obsidian";
import type { BookRef } from "../book-annotations";
import type { BookLibrary } from "../book-library";
import { isPrivatePath } from "../vault";
import type { BookAi } from "./book-ai-panel";

export class BookArticleModal extends Modal {
  constructor(app: App, private library: BookLibrary, private book: BookRef, private draft = false, private ai?: BookAi) { super(app); }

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
    const ai = this.draft && this.ai?.running ? this.ai : undefined;
    const requirements = ai && form.createEl("label", { text: "AI 整理要求" }).createEl("input", {
      type: "text", attr: { name: "requirements", placeholder: "可选：按主题重组、提炼核心框架…" }
    });
    const actions = form.createDiv({ cls: "team-core-book-actions" });
    const cancel = actions.createEl("button", { text: "取消" });
    cancel.type = "button";
    cancel.onclick = event => { event.preventDefault(); this.close(); };
    const submit = actions.createEl("button", { type: "submit", text: this.draft ? `创建${scope}草稿` : "创建", cls: "mod-cta" });
    const organize = ai && actions.createEl("button", { type: "submit", text: "创建并交给 AI 整理", cls: "tc-ai-organize" });
    form.onsubmit = event => {
      event.preventDefault();
      if (!form.isConnected || submit.disabled) return;
      const assistant = event.submitter === organize ? ai : undefined;
      if (assistant) {
        try {
          assistant.checkBookAccess(this.book.path, true);
          if (!personal && isPrivatePath(folder.value.trim())) assistant.checkBookAccess(`${folder.value.trim()}/草稿.md`, true);
        } catch (error) {
          new Notice(error instanceof Error ? error.message : "请检查 AI 访问权限");
          return;
        }
      }
      const extra = requirements?.value.trim();
      submit.disabled = true;
      if (organize) organize.disabled = true;
      void this.library.createArticle(this.book.path, title.value, folder.value, this.draft).then(async file => {
        this.close();
        const leaf = this.app.workspace.getLeaf("tab");
        if (!assistant) return leaf.openFile(file);
        await leaf.openFile(file, { active: true, state: { mode: "source" } });
        if (!(leaf.view instanceof MarkdownView) || leaf.view.file !== file || leaf.view.getMode() !== "source") {
          throw new Error("草稿已创建，请切换到编辑模式后重新发起 AI 整理");
        }
        assistant.sendNote(leaf.view.editor, file, [
          `请把当前草稿整理成结构化读书笔记。关联书卡：${this.book.path}。`,
          "草稿已含书卡链接和原始批注。请保留属性、书卡链接、原文出处，区分摘录与我的想法。",
          extra ? `补充要求：${extra}` : "",
          `请用 ${personal ? "read_private_note" : "read_note"} 读取当前草稿，携带 event_id 和整篇 expected_sha256 调用 propose_note_edit 提交行内 Diff，等我确认，不要直接写入。`
        ].filter(Boolean).join("\n"));
      }).catch((error: unknown) => {
        submit.disabled = false;
        if (organize) organize.disabled = false;
        new Notice(error instanceof Error ? error.message : "创建长文失败");
      });
    };
    title.focus();
  }
}
