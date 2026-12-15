import { moveKanbanCard, type KanbanBoard, type KanbanCard, type KanbanLane } from "./kanban-parser";

export function desktopTools(platform: { isMobile: boolean; isDesktop: boolean }): boolean {
  return platform.isDesktop && !platform.isMobile;
}

// Lane IDs are generated on every parse. Keep the choice local, never in the shared Markdown.
export function focusedLane(lanes: KanbanLane[], saved: unknown): number {
  if (!lanes.length) return -1;
  if (!saved || typeof saved !== "object" || !("title" in saved) || !("index" in saved)) return 0;
  const index = typeof saved.index === "number" && Number.isInteger(saved.index) ? saved.index : 0;
  if (lanes[index]?.title === saved.title && lanes[index]) return index;
  const match = lanes.findIndex(lane => lane.title === saved.title);
  return match >= 0 ? match : Math.min(Math.max(index, 0), lanes.length - 1);
}

// A sync may have replaced the board while the action sheet was open.
export function moveMobileCard(board: KanbanBoard, source: KanbanLane, card: KanbanCard, target: KanbanLane, neighbor?: KanbanCard): boolean {
  const from = board.lanes.indexOf(source);
  const to = board.lanes.indexOf(target);
  const index = source.cards.indexOf(card);
  if (from < 0 || to < 0 || index < 0) return false;
  if (from !== to) return moveKanbanCard(board, from, index, to, target.cards.length);
  const adjacent = neighbor ? source.cards.indexOf(neighbor) : -1;
  if (adjacent < 0 || adjacent === index) return false;
  return moveKanbanCard(board, from, index, to, adjacent < index ? adjacent : adjacent + 1);
}
