import { EditorSuggest, Notice, TFile, TFolder, setIcon, type App, type Editor, type EditorPosition, type EditorSuggestContext, type EditorSuggestTriggerInfo } from "obsidian";
import { newNoteText } from './file-authors';
import { PRIVATE_FOLDER } from "./constants";
import { isAssetPath, normalizeVaultPath } from "./vault";

type WikiLinkSuggestion =
  | { kind: "folder"; folderPath: string; folderName: string }
  | { kind: "create"; title: string; targetPath: string; folderLabel: string };

const INVALID_FILENAME_CHARS = /[\\:*?"<>|]/g;

function sanitizeNotePath(rawQuery: string, currentFile: TFile | null): Extract<WikiLinkSuggestion, { kind: "create" }> | null {
  const trimmed = rawQuery.trim();
  if (!trimmed) return null;

  const hasSlash = trimmed.includes("/");
  const segments = trimmed
    .split("/")
    .map((seg) => seg.replace(INVALID_FILENAME_CHARS, "").trim())
    .filter(Boolean);
  if (!segments.length) return null;

  const title = segments[segments.length - 1].replace(/\.md$/i, "").trim();
  if (!title) return null;

  let folder = "";
  if (hasSlash) {
    folder = segments.slice(0, -1).join("/");
  } else {
    folder = currentFile?.parent?.path ?? "";
    if (folder === "/") folder = "";
  }

  const targetPath = normalizeVaultPath(folder ? `${folder}/${title}.md` : `${title}.md`);
  if (!targetPath) return null;

  return {
    kind: "create",
    title,
    targetPath,
    folderLabel: folder ? `${folder}/` : "知识库根目录"
  };
}

function listVisibleFolders(app: App): TFolder[] {
  const configDir = app.vault.configDir;
  const folders: TFolder[] = [];
  for (const item of app.vault.getAllLoadedFiles()) {
    if (!(item instanceof TFolder)) continue;
    const p = normalizeVaultPath(item.path);
    if (!p) continue;
    if (p === ".team" || p.startsWith(".team/") || p === configDir || p.startsWith(`${configDir}/`)) continue;
    if (isAssetPath(p) || p === `${PRIVATE_FOLDER}/assets` || p.startsWith(`${PRIVATE_FOLDER}/assets/`)) continue;
    folders.push(item);
  }
  return folders;
}

/**
 * Second-Tab folder expansion:
 * When the cursor sits right at a completed `[[Name]]` (or `[[Path|Name]]`) and a matching
 * folder exists (e.g. a Folder Note with the same name as its directory), pressing Tab again
 * expands it into `[[FolderPath/|]]` so the user can immediately type a child note name.
 */
export function tryExpandWikiLinkToFolderOnTab(app: App, editor: Editor): boolean {
  const cursor = editor.getCursor();
  const line = editor.getLine(cursor.line);
  const before = line.slice(0, cursor.ch);
  const after = line.slice(cursor.ch);

  let startCh = -1;
  let endCh = -1;
  let rawLink = "";

  // Case 1: cursor right after closing brackets: `[[射频相关]]|` or `[[射频相关/射频相关|射频相关]]|`
  const closedMatch = /\[\[([^\]\n]+)\]\]$/.exec(before);
  if (closedMatch) {
    startCh = cursor.ch - closedMatch[0].length;
    endCh = cursor.ch;
    rawLink = closedMatch[1];
  } else {
    // Case 2: cursor right before closing brackets: `[[射频相关|]]`
    const insideMatch = /\[\[([^\]\n]+)$/.exec(before);
    if (insideMatch && after.startsWith("]]")) {
      startCh = cursor.ch - insideMatch[0].length;
      endCh = cursor.ch + 2;
      rawLink = insideMatch[1];
    }
  }

  if (startCh < 0 || !rawLink || rawLink.endsWith("/")) return false;

  const [linkTargetRaw, aliasRaw] = rawLink.split("|");
  const linkTarget = (linkTargetRaw ?? "").trim();
  const alias = (aliasRaw ?? "").trim();
  const candidateNames = [...new Set([linkTarget, alias].filter(Boolean))];
  if (!candidateNames.length) return false;

  const folders = listVisibleFolders(app);
  let matchedFolder: TFolder | null = null;

  for (const name of candidateNames) {
    const lower = name.toLowerCase();
    matchedFolder = folders.find((f) => normalizeVaultPath(f.path).toLowerCase() === lower)
      ?? folders.find((f) => f.name.toLowerCase() === lower)
      ?? null;
    if (matchedFolder) break;
  }

  if (!matchedFolder) {
    // Fallback: if linkTarget points to a Folder Note (e.g. 射频相关/射频相关.md), expand to its parent folder
    const activePath = app.workspace.getActiveFile()?.path ?? "";
    const dest = app.metadataCache.getFirstLinkpathDest(linkTarget, activePath);
    if (dest instanceof TFile && dest.parent && normalizeVaultPath(dest.parent.path)) {
      if (dest.basename.toLowerCase() === dest.parent.name.toLowerCase()) {
        matchedFolder = dest.parent;
      }
    }
  }

  if (!matchedFolder) return false;
  const folderPath = normalizeVaultPath(matchedFolder.path);
  if (!folderPath) return false;

  const replacement = `[[${folderPath}/]]`;
  editor.replaceRange(replacement, { line: cursor.line, ch: startCh }, { line: cursor.line, ch: endCh });
  editor.setCursor({ line: cursor.line, ch: startCh + `[[${folderPath}/`.length });
  return true;
}

export class WikiLinkCreateSuggest extends EditorSuggest<WikiLinkSuggestion> {
  constructor(app: App, private readonly noteAuthor:()=>string = ()=>'') {
    super(app);
  }

  onTrigger(cursor: EditorPosition, editor: Editor, file: TFile | null): EditorSuggestTriggerInfo | null {
    const linePrefix = editor.getLine(cursor.line).slice(0, cursor.ch);
    const asciiIdx = linePrefix.lastIndexOf("[[");
    const cnIdx = linePrefix.lastIndexOf("【【");
    const openIdx = Math.max(asciiIdx, cnIdx);
    if (openIdx < 0) return null;

    const query = linePrefix.slice(openIdx + 2);
    if (!query.trim() || query.trim().endsWith("/")) return null;
    if (query.includes("]]") || query.includes("】】") || query.includes("|") || query.includes("#") || query.includes("^")) {
      return null;
    }

    // Only activate when no existing note in the vault matches the query,
    // so Obsidian's native [[ link suggestor remains untouched for existing notes.
    const qLower = query.trim().toLowerCase();
    const hasExistingMatch = this.app.vault.getMarkdownFiles().some((candidate) => (
      candidate.basename.toLowerCase().includes(qLower)
      || candidate.path.replace(/\.md$/i, "").toLowerCase().includes(qLower)
    ));
    if (hasExistingMatch) return null;

    if (!sanitizeNotePath(query, file)) return null;

    return {
      start: { line: cursor.line, ch: openIdx },
      end: cursor,
      query
    };
  }

  getSuggestions(context: EditorSuggestContext): WikiLinkSuggestion[] {
    const results: WikiLinkSuggestion[] = [];
    const qLower = context.query.trim().toLowerCase();

    // Suggest matching folders (useful when a folder has no note of the same name)
    for (const folder of listVisibleFolders(this.app)) {
      const folderPath = normalizeVaultPath(folder.path);
      if (folder.name.toLowerCase().includes(qLower) || folderPath.toLowerCase().includes(qLower)) {
        results.push({ kind: "folder", folderPath, folderName: folder.name });
        if (results.length >= 4) break;
      }
    }

    const candidate = sanitizeNotePath(context.query, context.file);
    if (candidate && !this.app.vault.getAbstractFileByPath(candidate.targetPath)) {
      results.push(candidate);
    }
    return results;
  }

  renderSuggestion(item: WikiLinkSuggestion, el: HTMLElement): void {
    const row = el.createDiv({ cls: "team-core-create-suggest-item" });
    const top = row.createDiv({ cls: "team-core-create-suggest-top" });
    const icon = top.createSpan({ cls: "team-core-create-suggest-icon" });
    if (item.kind === "folder") {
      setIcon(icon, "folder");
      top.createSpan({ text: `补全目录：${item.folderPath}/` });
      row.createDiv({ cls: "team-core-create-suggest-path", text: "选中后可继续输入该目录下的新文章名" });
    } else {
      setIcon(icon, "file-plus-2");
      top.createSpan({ text: `新建并引用：${item.title}` });
      row.createDiv({ cls: "team-core-create-suggest-path", text: `将创建于 ${item.folderLabel}${item.title}.md` });
    }
  }

  selectSuggestion(item: WikiLinkSuggestion): void {
    const context = this.context;
    if (!context) return;
    const { editor, start, end } = context;

    const lineText = editor.getLine(end.line);
    const tail = lineText.slice(end.ch);
    let extraConsume = 0;
    if (tail.startsWith("]]") || tail.startsWith("】】")) extraConsume = 2;
    else if (tail.startsWith("]") || tail.startsWith("】")) extraConsume = 1;
    const replaceEnd: EditorPosition = { line: end.line, ch: end.ch + extraConsume };

    if (item.kind === "folder") {
      const insertion = `[[${item.folderPath}/]]`;
      editor.replaceRange(insertion, start, replaceEnd);
      editor.setCursor({ line: start.line, ch: start.ch + `[[${item.folderPath}/`.length });
      return;
    }

    const linkTarget = item.targetPath.replace(/\.md$/i, "");
    const sameBasenameExists = this.app.vault.getMarkdownFiles().some(
      (f) => f.basename.toLowerCase() === item.title.toLowerCase()
    );
    const insertion = sameBasenameExists ? `[[${linkTarget}|${item.title}]]` : `[[${item.title}]]`;
    editor.replaceRange(insertion, start, replaceEnd);
    editor.setCursor({ line: start.line, ch: start.ch + insertion.length });

    void (async () => {
      try {
        const folder = item.targetPath.includes("/")
          ? item.targetPath.slice(0, item.targetPath.lastIndexOf("/"))
          : "";
        if (folder && !(await this.app.vault.adapter.exists(folder))) {
          await this.app.vault.createFolder(folder).catch(() => undefined);
        }
        if (!this.app.vault.getAbstractFileByPath(item.targetPath)) {
          await this.app.vault.create(item.targetPath, newNoteText(item.targetPath,`# ${item.title}\n\n`,this.noteAuthor()));
          new Notice(`已新建并引用：${item.targetPath}`);
        }
      } catch (error) {
        new Notice(`新建笔记失败：${error instanceof Error ? error.message : String(error)}`);
      }
    })();
  }
}
