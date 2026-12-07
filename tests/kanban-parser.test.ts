import { describe, expect, it } from "vitest";
import {
  archiveCompletedCards,
  createDefaultKanbanMarkdown,
  isKanbanBoardFrontmatter,
  moveKanbanCard,
  moveKanbanLane,
  parseKanbanMarkdown,
  serializeKanbanMarkdown
} from "../src/kanban-parser";

describe("Kanban Markdown parser & serializer", () => {
  it("parses obsidian-kanban boards including callout cards and settings JSON", () => {
    const sample = [
      "---",
      "",
      "kanban-plugin: board",
      "",
      "---",
      "",
      "## 灵感",
      "",
      "- [ ] > [!note] 2026-12-06 23:04 · qq-bot",
      "\t> 第一行内容",
      "\t> 第二行内容",
      "- [ ] 做一个电源仿真 #硬件 #电源 · 12-07 10:20 · qq-bot",
      "",
      "## 在做",
      "",
      "- [x] 完成的卡片",
      "",
      "%% kanban:settings",
      "```",
      "{\"kanban-plugin\":\"board\",\"list-collapse\":[false,true],\"show-checkboxes\":true}",
      "```",
      "%%"
    ].join("\n");

    expect(isKanbanBoardFrontmatter(sample)).toBe(true);
    const board = parseKanbanMarkdown(sample);
    expect(board.viewMode).toBe("board");
    expect(board.lanes).toHaveLength(2);
    expect(board.lanes[0].title).toBe("灵感");
    expect(board.lanes[0].collapsed).toBe(false);
    expect(board.lanes[0].cards).toHaveLength(2);
    expect(board.lanes[0].cards[0].rawText).toContain("> 第一行内容");
    expect(board.lanes[0].cards[1].tags).toEqual(["硬件", "电源"]);
    expect(board.lanes[0].cards[1].metaText).toBe("12-07 10:20 · qq-bot");
    expect(board.lanes[0].cards[1].bodyText).toBe("做一个电源仿真");
    expect(board.lanes[1].collapsed).toBe(true);
    expect(board.lanes[1].cards[0].done).toBe(true);

    const out = serializeKanbanMarkdown(board);
    expect(out).toContain("kanban-plugin: board");
    expect(out).toContain("\t> 第一行内容");
    expect(out).toContain("%% kanban:settings");
  });

  it("moves cards across lanes, reorders lanes, and archives completed cards", () => {
    const board = parseKanbanMarkdown(createDefaultKanbanMarkdown());
    expect(board.lanes.map((l) => l.title)).toEqual(["灵感", "在做", "维护", "放弃"]);

    board.lanes[0].cards.push(
      { id: "c1", done: false, rawText: "卡片A", bodyText: "卡片A", tags: [], metaText: "" },
      { id: "c2", done: true, rawText: "卡片B", bodyText: "卡片B", tags: [], metaText: "" }
    );

    expect(moveKanbanCard(board, 0, 0, 1, 0)).toBe(true);
    expect(board.lanes[0].cards).toHaveLength(1);
    expect(board.lanes[1].cards[0].rawText).toBe("卡片A");

    expect(moveKanbanLane(board, 1, 0)).toBe(true);
    expect(board.lanes[0].title).toBe("在做");

    const archived = archiveCompletedCards(board, "2026-12-07");
    expect(archived).toBe(1);
    expect(board.archiveLines[0]).toContain("卡片B");
    expect(board.archiveLines[0]).toContain("归档于 2026-12-07");

    const roundtrip = parseKanbanMarkdown(serializeKanbanMarkdown(board));
    expect(roundtrip.archiveLines).toHaveLength(1);
    expect(roundtrip.lanes[0].cards[0].rawText).toBe("卡片A");
  });

  it("losslessly preserves preamble prose, code fences, and non-task paragraphs when converting a normal note", () => {
    const normalNote = [
      "---",
      "kanban-plugin: board",
      "tags: [设计]",
      "---",
      "",
      "# 项目笔记",
      "",
      "这是一段放在第一个二级标题之前的正文介绍，绝对不能丢失。",
      "",
      "## 方案讨论",
      "",
      "这里是普通段落正文。",
      "",
      "```ts",
      "const keepMe = true;",
      "```",
      "",
      "- [ ] 待办任务一"
    ].join("\n");

    const board = parseKanbanMarkdown(normalNote);
    expect(board.preambleLines.join("\n")).toContain("绝对不能丢失");
    expect(board.lanes).toHaveLength(1);
    expect(board.lanes[0].cards).toHaveLength(1);
    expect(board.lanes[0].extraLines?.join("\n")).toContain("const keepMe = true;");

    const serialized = serializeKanbanMarkdown(board);
    expect(serialized).toContain("# 项目笔记");
    expect(serialized).toContain("这是一段放在第一个二级标题之前的正文介绍，绝对不能丢失。");
    expect(serialized).toContain("这里是普通段落正文。");
    expect(serialized).toContain("const keepMe = true;");
    expect(serialized).toContain("- [ ] 待办任务一");
  });
});
