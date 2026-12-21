import { Notice, setIcon, type App } from "obsidian";
import type { AnnotationBook } from "../book-annotations";
import type { BookLibrary } from "../book-library";
import { parseLedger, type LedgerRow } from "../reading-markdown";
import { progressPercent, type ReadingProgress } from "../reading-state";
import { isReaderBook } from "../standalone-pdf";
import { hashFromAssetPath, legacyHashFromAssetPath } from "../vault";
import { openBookReader } from "./book-reader-view";

function duration(minutes: number): string {
  if (minutes < 60) return `${minutes} 分钟`;
  return `${Math.floor(minutes / 60)} 小时${minutes % 60 ? ` ${minutes % 60} 分` : ""}`;
}

function position(p?: ReadingProgress): string {
  if (!p) return "暂无位置";
  return p.page !== undefined ? `第 ${p.page}/${p.pageCount} 页`
    : `第 ${p.spineIndex + 1}${p.spineCount ? `/${p.spineCount}` : ""} 章`;
}

function lastRead(p?: ReadingProgress): string {
  if (!p) return "暂无日期";
  const date = new Date(p.updatedAt);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth()+1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

function detail(parent: HTMLElement, icon: string, text: string) {
  const item = parent.createSpan();
  setIcon(item.createSpan(), icon);
  item.createSpan({text});
}

function action(parent: HTMLElement, cls: string, text: string, run: () => Promise<void>) {
  const button = parent.createEl("button", {cls, text, attr: {type: "button"}});
  button.onclick = event => {
    event.stopPropagation();
    void run().catch(() => new Notice("无法打开，请检查书卡或电子书是否仍在库中"));
  };
  return button;
}

function renderCard(app: App, books: BookLibrary, grid: HTMLElement, ebook: string, row: LedgerRow, linked?: AnnotationBook) {
  const pdf = /\.pdf$/i.test(ebook);
  const fallback = hashFromAssetPath(ebook) || legacyHashFromAssetPath(ebook) ? "未命名电子书" : ebook.split("/").pop()!.replace(/\.(pdf|epub)$/i, "");
  const title = linked?.title || row.title || row.card?.split("/").pop()?.replace(/\.md$/i, "") || fallback;
  const openCard = async () => {
    const current = linked && books.annotations.book(linked.path);
    const card = current?.ebook === ebook ? current : books.findBookCard(ebook);
    const file = card && app.vault.getFileByPath(card.path);
    if (!file) throw new Error("书卡不存在");
    await app.workspace.getLeaf("tab").openFile(file);
  };
  const card = grid.createDiv("tc-ledger-card");
  const head = card.createDiv("tc-ledger-head");
  head.createSpan({cls: `tc-ledger-format ${pdf ? "is-pdf" : "is-epub"}`, text: pdf ? "PDF" : "EPUB"});
  if (linked) action(head, "tc-ledger-title", title, openCard);
  else head.createSpan({cls: "tc-ledger-title", text: title});

  const percent = progressPercent(row.progress);
  const status = card.createDiv("tc-ledger-status");
  status.createSpan({text: position(row.progress)});
  status.createEl("strong", {text: percent === undefined ? "—" : `${percent}%`});
  card.createDiv("tc-ledger-track").createDiv().setCssProps({"--tc-percent": `${percent ?? 0}%`});
  const details = card.createDiv("tc-ledger-details");
  detail(details, "clock-3", duration(row.minutes));
  detail(details, "calendar-days", lastRead(row.progress));

  const footer = card.createDiv("tc-ledger-actions");
  if (linked) action(footer, "tc-ledger-link", "书卡", openCard);
  const resume = action(footer, "tc-ledger-resume", "继续阅读", async () => {
    if (!isReaderBook(ebook, app.vault.configDir)) throw new Error("无效的电子书路径");
    const current = linked && books.annotations.book(linked.path);
    await openBookReader(app, current?.ebook === ebook ? current : books.findBookCard(ebook) ?? {path: "", ebook, title});
  });
  setIcon(resume.createSpan(), "arrow-right");
}

export function renderReadingLedger(app: App, books: BookLibrary, source: string, el: HTMLElement): void {
  const root = el.createDiv("tc-ledger");
  const rows = parseLedger(source);
  if (!rows) {
    root.createDiv({cls: "tc-ledger-message", text: "无法显示阅读记录。请切换到源码模式，检查代码块中的数据。"});
    return;
  }
  const list = [...rows];
  const total = list.reduce((sum, [,row]) => sum + row.minutes, 0);
  const header = root.createDiv("tc-ledger-header");
  const summary = header.createDiv("tc-ledger-summary");
  detail(summary, "library", `共 ${rows.size} 本`);
  summary.createSpan({text: `累计 ${duration(total)}`});
  if (!rows.size) {
    root.createDiv({cls: "tc-ledger-message", text: "打开一本库内电子书，阅读进度会显示在这里。"});
    return;
  }
  const sort = header.createDiv("tc-ledger-sort");
  const grid = root.createDiv("tc-ledger-grid");
  // JSON paths aren't Obsidian links. Resolve renamed or newly added cards
  // in a single metadata pass, without rewriting the ledger on display.
  const links = new Map<string, AnnotationBook>();
  for (const [key,row] of list) {
    const book = row.card ? books.annotations.book(row.card) : undefined;
    if (book?.ebook === key) links.set(key, book);
  }
  if (links.size < rows.size) {
    for (const file of app.vault.getMarkdownFiles()) {
      if (app.metadataCache.getFileCache(file)?.frontmatter?.type !== "book") continue;
      const book = books.annotations.book(file.path);
      if (book && rows.has(book.ebook) && !links.has(book.ebook)) links.set(book.ebook, book);
    }
  }
  const recent = (row: LedgerRow) => row.progress?.updatedAt ?? -1;
  const options = [
    {label: "最近阅读", score: recent},
    {label: "进度", score: (row: LedgerRow) => progressPercent(row.progress) ?? -1},
    {label: "时长", score: (row: LedgerRow) => row.minutes}
  ];
  const show = (index: number) => {
    const {score} = options[index];
    buttons.forEach((button, i) => button.setAttribute("aria-pressed", String(i === index)));
    list.sort(([a,x],[b,y]) => score(y) - score(x) || recent(y) - recent(x) || a.localeCompare(b));
    grid.empty();
    for (const [key,row] of list) renderCard(app, books, grid, key, row, links.get(key));
  };
  const buttons = options.map(({label}, i) => {
    const button = sort.createEl("button", {text: label, attr: {type: "button"}});
    button.onclick = event => { event.stopPropagation(); show(i); };
    return button;
  });
  show(0);
}
