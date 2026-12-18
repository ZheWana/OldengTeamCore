import type { App, Editor, TFile } from "obsidian";
import { isConfigPath, isPrivatePath, isTrashPath, normalizeVaultPath } from "./vault";

export function isReaderBook(path: string, configDir: string): boolean {
  return /\.(pdf|epub)$/i.test(path) && path === normalizeVaultPath(path) && !path.startsWith(".") &&
    !/[:\p{Cc}]/u.test(path) && !isConfigPath(path, configDir) && !isTrashPath(path);
}

export function standaloneBook(path: string, card: unknown, configDir: string) {
  if ((card !== undefined && card !== "" && card !== null) || !isReaderBook(path, configDir)) return;
  return { path, title: path.slice(path.lastIndexOf("/") + 1), card: "" };
}

export function standalonePdf(path:string,card:unknown,configDir:string) {
  return /\.pdf$/i.test(path) ? standaloneBook(path,card,configDir) : undefined;
}

export function epubSourceLabel(path:string,title:string,spine:number,chapter:string,external=false):string {
  const number=`第 ${spine+1} 章`;
  const name=chapter.replace(/\s+/g," ").trim();
  return `${external ? `《${title}》` : pdfLink(path)}${number}${name && name!==number ? ` · ${name}` : ""}`;
}

export function pdfLink(path: string, page?: number): string {
  const link = path.replace(/[%#|[\]]/g, encodeURIComponent);
  return `[[${link}${page === undefined ? "" : `#page=${page}`}]]`;
}

export function pdfSource(path:string,page:number,externalTitle?:string):string {
  return externalTitle ? `《${externalTitle}》第 ${page} 页` : pdfLink(path,page);
}

export function pdfCitation(text: string, path: string, page: number, externalTitle?:string): string {
  return `${text.trimEnd()}\n\n${pdfSource(path,page,externalTitle)}`;
}

// Work with the live editor, including unsaved text. Never replace a selection
// or switch to a hidden tab to find a destination.
export function insertPdfReply(app: App, host: HTMLElement, source: string, markdown: string): string {
  const targets: { file: TFile; editor: Editor }[] = [];
  for (const leaf of app.workspace.getLeavesOfType("markdown")) {
    const view = leaf.view as import("obsidian").MarkdownView;
    if (!view.file || view.getMode?.() !== "source" || view.containerEl.ownerDocument !== host.ownerDocument ||
        !view.containerEl.getClientRects().length || app.vault.getFileByPath(view.file.path) !== view.file) continue;
    const cm = (view.editor as Editor & { cm?: import("@codemirror/view").EditorView }).cm;
    if (!cm?.contentDOM.isContentEditable || cm.state.readOnly || !cm.dom.getClientRects().length) continue;
    targets.push({file:view.file,editor:view.editor});
  }
  const copy=/\.epub$/i.test(source) ? "复制（带章节引用）" : "复制（带页码引用）";
  if (!targets.length) throw new Error(`请在分屏打开可编辑的 Markdown 笔记，或使用「${copy}」`);
  if (targets.length > 1) throw new Error(`有多个可编辑分屏，请保留一个目标笔记，或使用「${copy}」`);
  const { file, editor } = targets[0];
  if (isPrivatePath(source) && !isPrivatePath(file.path)) throw new Error("私人电子书请插入私人分屏笔记，或复制后自行处理");
  const cursor = editor.getCursor("to");
  const doc = editor.getValue(), offset = editor.posToOffset(cursor);
  const insert = (offset ? "\n\n" : "") + markdown + (offset < doc.length ? "\n\n" : "");
  editor.replaceRange(insert, cursor);
  editor.setCursor(editor.offsetToPos(offset + insert.length));
  return file.path;
}
