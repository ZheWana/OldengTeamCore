import { searchBook, type SearchHit } from "../reader-tools";

export interface SearchSource {
  count: number;
  label(index: number): string;
  load(index: number): Promise<string>;
}

export class ReaderSearch {
  readonly outline: HTMLElement;
  private timer?: number;
  private request?: AbortController;
  private input: HTMLInputElement;
  private results: HTMLElement;
  private message: HTMLElement;

  constructor(private host: HTMLElement, private source: () => SearchSource | undefined, private jump: (hit: SearchHit) => void) {
    const tabs = host.createDiv({cls:"tc-book-tabs"});
    const toc = tabs.createEl("button", {text:"目录"});
    const search = tabs.createEl("button", {text:"搜本书"});
    this.outline = host.createDiv();
    const pane = host.createDiv({cls:"tc-book-search"});
    this.input = pane.createEl("input", {type:"search", placeholder:"输入关键词", attr:{"aria-label":"搜本书",maxlength:200,enterkeyhint:"search"}});
    this.message = pane.createDiv({cls:"tc-search-count",attr:{role:"status"}});
    this.results = pane.createDiv({cls:"tc-book-results"});
    const switchTo = (active: boolean) => {
      toc.setAttr("aria-pressed", String(!active));
      search.setAttr("aria-pressed", String(active));
      this.outline.hidden = active;
      pane.hidden = !active;
      if (active) { this.input.focus(); this.schedule(); }
      else this.cancel();
    };
    switchTo(false);
    toc.onclick = () => switchTo(false);
    search.onclick = () => switchTo(true);
    this.input.oninput = () => this.schedule();
    this.input.onkeydown = event => {
      if (event.isComposing) return;
      if (event.key === "Enter") this.input.blur();
      if (event.key === "Escape") switchTo(false);
    };
  }

  cancel(): void {
    this.host.win.clearTimeout(this.timer);
    this.request?.abort();
    this.input.blur();
  }

  private schedule(): void {
    this.host.win.clearTimeout(this.timer);
    this.request?.abort();
    this.results.empty();
    this.host.scrollTop = 0;
    const term = this.input.value.trim();
    this.message.setText(term ? "正在搜索…" : "");
    if (!term) return;
    this.timer = this.host.win.setTimeout(() => {
      const source = this.source();
      if (!source) { this.message.setText("正在打开电子书…"); return; }
      const controller = this.request = new AbortController();
      const hits: SearchHit[] = [];
      let shown = 0, group = -1;
      const more = this.results.createEl("button",{text:"显示更多"});
      more.hidden = true;
      let limit = 40;
      const paint = () => {
        while (shown < Math.min(hits.length, limit)) {
          const hit = hits[shown++];
          if (hit.index !== group) {
            group = hit.index;
            this.results.createEl("strong",{text:source.label(group)});
          }
          const row = this.results.createEl("button",{cls:"tc-book-hit",attr:{"data-index":hit.index}});
          row.appendText(hit.before);
          row.createEl("mark",{text:hit.match});
          row.appendText(hit.after);
          row.onclick = () => this.jump(hit);
        }
        more.hidden = shown === hits.length;
        this.results.append(more);
      };
      more.onclick = () => { limit += 40; paint(); };
      void searchBook(source.count, i=>source.load(i), term, controller.signal, hit => {
        hits.push(hit);
        if (hits.length <= limit + 1) paint();
      }).then(failed => {
        if (controller.signal.aborted) return;
        this.message.setText(`找到 ${hits.length} 处${failed ? ` · ${failed} 处内容未能读取` : ""}`);
      });
    },250);
  }
}
