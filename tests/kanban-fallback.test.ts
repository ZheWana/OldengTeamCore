import { expect,it,vi } from "vitest";
import { MarkdownView } from "obsidian";
import TeamCorePlugin from "../src/main";
import { TeamCoreKanbanView } from "../src/ui";

vi.mock("obsidian",async importOriginal=>({
  ...await importOriginal<object>(),Plugin:class {},Notice:class {},MarkdownView:class {},
  Component:class {},ItemView:class {},EditorSuggest:class {},MarkdownRenderChild:class {},FuzzySuggestModal:class {}
}));
vi.mock("../src/ui",()=>({TeamCoreKanbanView:class {},KANBAN_VIEW_TYPE:"kanban"}));
vi.mock("../src/ui/inline-ai",()=>({}));
vi.mock("../src/ui/book-reader-view",()=>({}));
vi.mock("../src/ui/bookshelf-view",()=>({}));
vi.mock("../src/ui/external-pdf-view",()=>({}));
vi.mock("../src/ui/mindmap-view",()=>({}));

it("opens broken boards as source and stays there when the Markdown leaf is activated",async()=>{
  const file={path:"board.md",extension:"md"};
  const broken='---\nkanban-plugin: board\n---\n## A\n%% kanban:settings\n```\n{bad}\n```\n%%\n';
  const process=vi.fn(async(_,apply)=>apply(broken));
  const plugin=Object.assign(Object.create(TeamCorePlugin.prototype),{
    app:{vault:{cachedRead:async()=>broken,process}},markdownFallback:new WeakMap(),
    teamCoreSettings:{kanbanPreferredModes:{}},refreshKanbanHeaderButtons:vi.fn()
  });
  const leaf={view:Object.assign(Object.create(TeamCoreKanbanView.prototype),{file,openAsMarkdown:async()=>{}}),setViewState:vi.fn()};
  await plugin.openKanbanLeafAsMarkdown(leaf);
  expect(process).toHaveBeenCalledOnce();
  expect(leaf.setViewState).toHaveBeenCalledWith({type:"markdown",active:true,state:{file:file.path}});
  leaf.view=Object.assign(Object.create(MarkdownView.prototype),{file});
  await plugin.maybeOpenFileAsKanban(file,leaf);
  expect(leaf.setViewState).toHaveBeenCalledOnce();
});
