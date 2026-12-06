import { FuzzySuggestModal, type App, type FuzzyMatch } from "obsidian";

export interface TeamCoreToolItem {
  category: string;
  label: string;
  description: string;
  keywords?: string;
  run: () => void;
}

export class TeamCoreToolsModal extends FuzzySuggestModal<TeamCoreToolItem> {
  private readonly items: readonly TeamCoreToolItem[];

  constructor(app: App, items: readonly TeamCoreToolItem[]) {
    super(app);
    this.items = items;
    this.setPlaceholder("搜索工具与高级操作…");
  }

  getItems(): TeamCoreToolItem[] {
    return [...this.items];
  }

  getItemText(item: TeamCoreToolItem): string {
    return `${item.category} ${item.label} ${item.description} ${item.keywords ?? ""}`;
  }

  renderSuggestion(match: FuzzyMatch<TeamCoreToolItem>, el: HTMLElement): void {
    const { item } = match;
    const row = el.createDiv({ cls: "team-core-tool-item" });
    const title = row.createDiv({ cls: "team-core-tool-title" });
    title.createSpan({ text: `[${item.category}] `, cls: "team-core-tool-category" });
    title.createSpan({ text: item.label });
    row.createDiv({ text: item.description, cls: "team-core-tool-desc" });
  }

  onChooseItem(item: TeamCoreToolItem): void {
    item.run();
  }
}
