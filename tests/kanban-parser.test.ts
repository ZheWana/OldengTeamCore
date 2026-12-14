import { describe, expect, it } from "vitest";
import {
  archiveCompletedCards,
  createDefaultKanbanMarkdown,
  deleteKanbanLane,
  isKanbanBoardFrontmatter,
  moveKanbanCard,
  moveKanbanLane,
  parseKanbanMarkdown,
  serializeKanbanMarkdown
} from "../src/kanban-parser";

function withSettings(markdown: string, settings: Record<string, unknown>): string {
  return [markdown, "", "%% kanban:settings", "```json", JSON.stringify(settings), "```", "%%"].join("\n");
}

describe("Kanban Markdown parser & serializer", () => {
  it("moves a card into the last gap without subtracting twice and back to the first gap", () => {
    const board = parseKanbanMarkdown("## Todo\n\n- [ ] A\n- [ ] B\n- [ ] C\n");
    const cards = board.lanes[0].cards;
    const original = [...cards];
    expect(moveKanbanCard(board, 0, 0, 0, cards.length)).toBe(true);
    expect(cards).toEqual([original[1], original[2], original[0]]);
    expect(moveKanbanCard(board, 0, 2, 0, 0)).toBe(true);
    expect(cards).toEqual(original);
  });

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

  it("moves Markdown sections with their cards, prose, collapse flags, widths, colors and third-party settings", () => {
    const metadata = [{ id: "a", options: { limit: 3 } }, { id: "b" }, { id: "c", color: "blue" }];
    const board = parseKanbanMarkdown(withSettings([
      "---", "team-core-board: board", "tags: [项目]", "---", "项目说明",
      "## 待办", "备注", "- [ ] 任务 A", "## 在做", "- [ ] 任务 B", "## 完成", "- [x] 任务 C",
      "***", "", "## Archive", "", "- [x] 已归档"
    ].join("\n"), {
      lanes: metadata,
      "list-collapse": [true, false, false],
      "lane-widths": { 待办: 360 },
      "team-core-lane-colors": ["#123456", null, "#abcdef"],
      "tag-colors": ["one", "two", "three"]
    }));
    expect(moveKanbanLane(board, 0, 2)).toBe(true);
    const output = serializeKanbanMarkdown(board);
    expect(output.match(/^## .+$/gm)).toEqual(["## 在做", "## 完成", "## 待办", "## Archive"]);
    expect(output).toContain("## 待办\n\n备注\n\n- [ ] 任务 A");
    expect(output.match(/^\*\*\*$/gm)).toHaveLength(1);
    const restored = parseKanbanMarkdown(output);
    expect(restored.lanes.map((l) => l.cards[0].rawText)).toEqual(["任务 B", "任务 C", "任务 A"]);
    expect(restored.lanes[2]).toMatchObject({ collapsed: true, width: 360, color: "#123456" });
    expect(restored.settingsJson).toMatchObject({
      lanes: [metadata[1], metadata[2], metadata[0]],
      "list-collapse": [false, false, true],
      "team-core-lane-colors": [null, "#abcdef", "#123456"],
      "tag-colors": ["one", "two", "three"]
    });
    expect(restored.preambleLines).toEqual(["项目说明"]);
    expect(restored.extraFrontmatter).toEqual(["tags: [项目]"]);
    expect(restored.archiveLines).toEqual(["- [x] 已归档"]);
    expect(moveKanbanLane(restored, 2, 0)).toBe(true);
    expect(restored.settingsJson.lanes).toEqual(metadata);
    expect(serializeKanbanMarkdown(restored)).toContain("***\n\n## Archive");
  });

  it("round-trips independent colors for duplicate and renamed lanes and removes the last override on reset", () => {
    const board = parseKanbanMarkdown("## 同名\n- [ ] 一\n## 同名\n- [ ] 二");
    board.lanes[0].color = "#102030";
    board.lanes[1].color = "#FfDD00";
    moveKanbanLane(board, 1, 0);
    const restored = parseKanbanMarkdown(serializeKanbanMarkdown(board));
    expect(restored.lanes.map((l) => [l.cards[0].rawText, l.color])).toEqual([["二", "#FfDD00"], ["一", "#102030"]]);
    restored.lanes[0].color = undefined;
    restored.lanes[1].title = "新名称";
    const reset = parseKanbanMarkdown(serializeKanbanMarkdown(restored));
    expect(reset.lanes[0].color).toBeUndefined();
    expect(reset.lanes[1]).toMatchObject({ title: "新名称", color: "#102030" });
    reset.lanes[1].color = undefined;
    expect(serializeKanbanMarkdown(reset)).not.toContain("team-core-lane-colors");
  });

  it("keeps legacy boards free of color settings and ignores non-hex colors", () => {
    const legacy = parseKanbanMarkdown(withSettings("---\nkanban-plugin: list\n---\n## A\n## B", {
      "show-checkboxes": true, lanes: { legacy: true }
    }));
    moveKanbanLane(legacy, 1, 0);
    const restored = parseKanbanMarkdown(serializeKanbanMarkdown(legacy));
    expect(restored.viewMode).toBe("list");
    expect(restored.settingsJson).toMatchObject({ "show-checkboxes": true, lanes: { legacy: true } });
    expect(restored.settingsJson).not.toHaveProperty("team-core-lane-colors");
    const invalid = parseKanbanMarkdown(withSettings("## A\n## B\n## C", {
      "team-core-lane-colors": [42, "url(example)", "#abcdef"]
    }));
    expect(invalid.lanes.map((l) => l.color)).toEqual([undefined, undefined, "#abcdef"]);
  });

  it("keeps partial lane metadata aligned across repeated moves and deletion", () => {
    const board = parseKanbanMarkdown(withSettings("## A\n## B\n## C", { lanes: ["a"], "list-collapse": [true] }));
    board.lanes[0].color = "#335577";
    moveKanbanLane(board, 2, 0);
    expect(board.settingsJson.lanes).toEqual([null, "a"]);
    moveKanbanLane(board, 1, 2);
    expect(board.settingsJson.lanes).toEqual([null, null, "a"]);
    expect(deleteKanbanLane(board, 0)).toBe(true);
    const restored = parseKanbanMarkdown(serializeKanbanMarkdown(board));
    expect(restored.settingsJson.lanes).toEqual([null, "a"]);
    expect(restored.lanes[1]).toMatchObject({ title: "A", collapsed: true, color: "#335577" });
  });

  it("leaves lanes and their settings untouched on invalid and no-op moves", () => {
    const board = parseKanbanMarkdown(withSettings("## A\n## B", { lanes: ["a", "b"] }));
    const before = JSON.stringify(board);
    for (const [from, to] of [[0, 0], [-1, 0], [2, 1], [0, 2], [0.5, 1], [0, NaN]]) {
      expect(moveKanbanLane(board, from, to)).toBe(false);
    }
    expect(JSON.stringify(board)).toBe(before);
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
