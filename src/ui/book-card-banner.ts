import { Component, MarkdownView, Notice, type App } from "obsidian";
import { parseBookCard, type BookCard } from "../book-index";
import type { Source } from "../book-annotations";
import type { BookLibrary } from "../book-library";
import { durationLabel } from "../reader-tools";
import { progressLabel, type ReadingState } from "../reading-state";
import { isManagedPath } from "../vault";
import { BookArticleModal } from "./book-article-modal";
import type { BookAi } from "./book-ai-panel";
import { openBookReader } from "./book-reader-view";

/** Keep controls outside both the editor document and the rendered Markdown. */
export class BookCardBanners extends Component {
  private banners = new Map<MarkdownView, HTMLElement>();
  private timer?: number;

  constructor(private app: App, private library: BookLibrary, private reading: ReadingState, private ai?: BookAi) { super(); }

  onload(): void {
    const { workspace, vault, metadataCache } = this.app;
    const schedule = () => {
      window.clearTimeout(this.timer);
      this.timer = window.setTimeout(() => this.refresh(), 80);
    };
    this.registerEvent(workspace.on("file-open", schedule));
    this.registerEvent(workspace.on("layout-change", schedule));
    this.registerEvent(workspace.on("active-leaf-change", schedule));
    this.registerEvent(metadataCache.on("changed", file => {
      const type: unknown = metadataCache.getFileCache(file)?.frontmatter?.type;
      if (this.banners.size || type === "book" || type === "book-annotation") schedule();
    }));
    this.registerEvent(vault.on("delete", schedule));
    this.registerEvent(vault.on("rename", schedule));
    this.register(this.reading.subscribe(path => {
      for (const banner of this.banners.values()) {
        if (banner.dataset.ebook === path) this.updateProgress(banner);
      }
    }));
    this.register(() => {
      window.clearTimeout(this.timer);
      for (const banner of this.banners.values()) banner.remove();
      this.banners.clear();
    });
    schedule();
  }

  private refresh(): void {
    const { workspace, vault, metadataCache: cache } = this.app;
    const live = new Set<MarkdownView>();
    for (const leaf of workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView) || !view.file) continue;
      const ann = this.library.annotations.annotationInfo(view.file);
      if (ann) {
        const cardFile = vault.getFileByPath(ann.bookPath);
        const book = cardFile && parseBookCard(cardFile.path, cache.getFileCache(cardFile)?.frontmatter,
          (target, source) => cache.getFirstLinkpathDest(target, source)?.path);
        if (!book) continue;
        live.add(view);
        const key = `ann:${ann.source.path}:${ann.source.scope}:${book.path}:${book.ebook ?? ""}`;
        let banner = this.banners.get(view);
        if (!banner || banner.dataset.key !== key) {
          banner?.remove();
          banner = this.buildAnnotation(book, ann.source);
          banner.dataset.key = key;
          this.banners.set(view, banner);
        }
        if (banner.parentElement !== view.contentEl.parentElement) view.contentEl.before(banner);
        continue;
      }
      if (!isManagedPath(view.file.path, vault.configDir) && !view.file.path.startsWith("私人笔记/书库/")) continue;
      const book = parseBookCard(view.file.path, cache.getFileCache(view.file)?.frontmatter,
        (target, source) => cache.getFirstLinkpathDest(target, source)?.path);
      if (!book) continue;
      live.add(view);
      let banner = this.banners.get(view);
      if (!banner || banner.dataset.key || banner.dataset.path !== book.path || banner.dataset.title !== book.title || banner.dataset.ebook !== book.ebook) {
        banner?.remove();
        banner = this.build(book);
        this.banners.set(view, banner);
      }
      if (banner.parentElement !== view.contentEl.parentElement) view.contentEl.before(banner);
      const stats = banner.querySelector<HTMLElement>(".tc-book-stats");
      if (!stats) continue;
      void this.library.annotations.collect(book).then(({notes}) => {
        if (!stats.isConnected || view.file?.path !== book.path) return;
        const shared = notes.filter(n => n.scope === "public");
        const people = new Set(shared.map(n => n.author).filter(Boolean));
        const minutes = this.library.readingMinutes(book.path);
        stats.setText(`共读 ${people.size} 人 · ${shared.filter(n => n.thought).length} 条想法${minutes ? ` · 已读 ${durationLabel(minutes)}` : ""}`);
      }).catch(() => stats.setText("暂时无法读取共读统计"));
    }
    for (const [view, banner] of this.banners) {
      if (!live.has(view)) { banner.remove(); this.banners.delete(view); }
    }
  }

  private build(book: BookCard): HTMLElement {
    const banner = createDiv({cls:"tc-book-banner"});
    banner.dataset.path = book.path;
    banner.dataset.title = book.title;
    if (book.ebook) banner.dataset.ebook = book.ebook;
    const read = banner.createEl("button", {cls:"tc-book-resume mod-cta", attr:{type:"button"}});
    this.updateProgress(banner);
    read.disabled = !book.ebook;
    if (!book.ebook) read.setAttr("aria-label","请先在书架绑定电子书");
    read.onclick = () => void this.open(book).catch((error: unknown) => new Notice(error instanceof Error ? error.message : "无法打开电子书"));
    banner.createSpan({cls:"tc-book-stats",text:"正在读取共读统计…"});
    for (const draft of [false, true]) {
      const label = draft ? "从批注起草长文" : "写关联长文";
      banner.createEl("button", {text:label,attr:{type:"button","aria-label":label}}).onclick = () => new BookArticleModal(this.app,this.library,book,draft,this.ai).open();
    }
    return banner;
  }

  private buildAnnotation(book: BookCard, source: Source): HTMLElement {
    const banner = createDiv({ cls: "tc-book-banner" });
    banner.dataset.path = book.path;
    if (book.ebook) banner.dataset.ebook = book.ebook;
    const isMine = source.author === this.library.annotations.author;
    const shared = source.scope === "public";
    if (book.ebook) {
      const read = banner.createEl("button", { cls: "tc-book-resume mod-cta", text: "打开原书阅读", attr: { type: "button" } });
      read.onclick = () => void this.open(book).catch((error: unknown) => new Notice(error instanceof Error ? error.message : "无法打开电子书"));
    }
    banner.createSpan({ cls: "tc-book-stats", text: `${shared ? "👥 团队共读" : "🔒 私人批注"} · 《${book.title}》` });
    const draft = banner.createEl("button", { text: "从批注起草长文", attr: { type: "button" } });
    draft.onclick = () => new BookArticleModal(this.app, this.library, book, true, this.ai).open();
    if (isMine && book.ebook) {
      const label = shared ? "撤回为私密" : "共享到团队共读";
      const toggle = banner.createEl("button", { text: label, attr: { type: "button" } });
      const ebook = book.ebook;
      toggle.onclick = () => void this.library.toggleAnnotationWithConfirm({ path: book.path, title: book.title, ebook }, source)
        .catch((error: unknown) => new Notice(error instanceof Error ? error.message : "操作失败"));
    }
    return banner;
  }

  private updateProgress(banner: HTMLElement): void {
    const path = banner.dataset.ebook;
    const value = path && progressLabel(this.reading.get(path));
    banner.querySelector("button")?.setText(value ? `继续阅读（上次进度 ${value}）` : "开始阅读");
  }

  private async open(book: BookCard): Promise<void> {
    const ebook = book.ebook;
    if (!ebook) return;
    await openBookReader(this.app, { path: book.path, title: book.title, ebook });
  }
}
