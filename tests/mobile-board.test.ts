import { describe, expect, it } from "vitest";
import { desktopTools, focusedLane, moveMobileCard } from "../src/mobile-board";
import { parseKanbanMarkdown, serializeKanbanMarkdown } from "../src/kanban-parser";

const fixture = "---\nkanban-plugin: board\n---\n\n## 灵感\n\n- [ ] 甲\n- [x] 乙 #阅读\n- [ ] 丙\n\n## 在读\n\n- [ ] 丁\n";

describe("phone kanban", () => {
  it("hides desktop mindmaps and AI even on a mobile platform reporting desktop capability", () => {
    expect(desktopTools({ isMobile: true, isDesktop: true })).toBe(false);
    expect(desktopTools({ isMobile: true, isDesktop: false })).toBe(false);
    expect(desktopTools({ isMobile: false, isDesktop: true })).toBe(true);
  });

  it("restores the selected lane after a reparse, reorder or deletion", () => {
    const { lanes } = parseKanbanMarkdown(fixture);
    const selected = { index: 1, title: "在读" };
    expect(focusedLane(lanes, null)).toBe(0);
    expect(focusedLane(lanes, selected)).toBe(1);
    expect(focusedLane([...lanes].reverse(), selected)).toBe(0);
    expect(focusedLane(lanes.slice(0, 1), selected)).toBe(0);
    expect(focusedLane([], selected)).toBe(-1);
  });

  it("reorders across hidden cards and persists a move without losing tags, completion or existing cards", () => {
    const board = parseKanbanMarkdown(fixture);
    const [source, target] = board.lanes;
    const [a, b, c] = source.cards;
    expect(moveMobileCard(board, source, a, source, c)).toBe(true);
    expect(source.cards).toEqual([b, c, a]);
    expect(moveMobileCard(board, source, a, source, b)).toBe(true);
    expect(source.cards).toEqual([a, b, c]);
    expect(moveMobileCard(board, source, b, target)).toBe(true);
    const saved = parseKanbanMarkdown(serializeKanbanMarkdown(board));
    expect(saved.lanes.map(lane => lane.cards.map(card => card.rawText))).toEqual([["甲", "丙"], ["丁", "乙 #阅读"]]);
    expect(saved.lanes[1].cards[1].done).toBe(true);
    expect(moveMobileCard(saved, source, a, target)).toBe(false);
  });
});
