export type KanbanViewMode = "board" | "list" | "table";

export interface KanbanCard {
  id: string;
  done: boolean;
  /** Full raw text (lines joined by "\n" for multi-line cards). */
  rawText: string;
  /** Display body with trailing metadata and standalone tags separated for UI chips. */
  bodyText: string;
  tags: string[];
  metaText: string;
}

export interface KanbanLane {
  id: string;
  title: string;
  collapsed: boolean;
  width?: number;
  color?: string;
  cards: KanbanCard[];
  /** Preserved non-card prose lines inside this section so converting normal notes never loses content. */
  extraLines?: string[];
}

export interface KanbanBoard {
  bom?: boolean;
  invalidSettings?: boolean;
  frontmatterKey: "kanban-plugin" | "team-core-board";
  viewMode: KanbanViewMode;
  extraFrontmatter: string[];
  /** Preserved lines before the first `## ` lane heading so original article content is never lost. */
  preambleLines: string[];
  lanes: KanbanLane[];
  archiveLines: string[];
  settingsJson: Record<string, unknown>;
}

const KANBAN_SETTINGS_START = "%% kanban:settings";
const LANE_COLORS_KEY = "team-core-lane-colors";
const ARCHIVE_HEADING_RE = /^##\s+Archive\s*$/i;
let nextUid = 1;

function uid(prefix: string): string {
  nextUid += 1;
  return `${prefix}-${nextUid}`;
}

function laneColor(value: unknown): string | undefined {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? value : undefined;
}

const boardHeader = /^\uFEFF?---\n((?:[^\n]*\n)*?)---[ \t]*(?:\n|$)/;

/** Only a standalone trailing block is metadata. Examples in prose and
 * fenced code must not swallow cards that follow them. */
export function kanbanFooter(text: string) {
  let at = -1;
  let fence = "";
  for (const match of text.matchAll(/^(?:%% kanban:settings[ \t]*\r?$| {0,3}(`{3,}|~{3,})([^\n]*))/gm)) {
    if (!fence) {
      if (match[1]) fence = match[1];
      else at = match.index;
    } else if (match[1]?.startsWith(fence) && !match[2].trim()) fence = "";
  }
  const empty = { body: text, fields: {} as Record<string, unknown>, invalid: false };
  if (at < 0) return empty;
  const tail = text.slice(at + KANBAN_SETTINGS_START.length);
  // A closed example followed by text, or a bare marker followed by more
  // lanes/cards, is part of the body. Never treat it as a broken footer.
  if (/^%%[ \t]*\r?\n\s*\S/m.test(tail)) return empty;
  if (!/^%%[ \t]*\r?$/m.test(tail) && /^(?:##\s|[-*] )/m.test(tail)) return empty;
  const match = /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*%%\s*$/.exec(tail);
  if (match) {
    try {
      const parsed: unknown = JSON.parse(match[1]);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { body: text.slice(0,at), fields: parsed as Record<string,unknown>, invalid: false };
      }
    } catch { /* Preserve a broken footer until it is repaired in source mode. */ }
  }
  return { body: text.slice(0,at), fields: empty.fields, invalid: true };
}

export function isKanbanBoardFrontmatter(content: string): boolean {
  const normalized = content.replace(/\r\n?/g, "\n");
  const fmMatch = boardHeader.exec(normalized);
  if (!fmMatch) return false;
  return /^\s*(?:kanban-plugin|team-core-board)\s*:/m.test(fmMatch[1]);
}

function normalizeViewMode(raw?: string): KanbanViewMode {
  const val = (raw ?? "").trim().toLowerCase();
  if (val === "list") return "list";
  if (val === "table") return "table";
  return "board";
}

export function extractCardDisplayParts(rawText: string): { bodyText: string; tags: string[]; metaText: string } {
  const normalized = rawText.replace(/\r\n?/g, "\n").trim();
  const isCallout = normalized.startsWith(">");
  if (isCallout) {
    return { bodyText: normalized, tags: [], metaText: "" };
  }

  let working = normalized;
  let metaText = "";

  // Extract trailing metadata like "· 12-06 23:04 · qq-bot" or "· 2026-12-06 23:04"
  const metaMatch = /\s+·\s+((?:\d{4}-)?\d{2}-\d{2}\s+\d{2}:\d{2}(?:\s+·\s+[^\n]+)?)$/.exec(working);
  if (metaMatch) {
    metaText = metaMatch[1].trim();
    working = working.slice(0, metaMatch.index).trimEnd();
  }

  // Extract hashtags (excluding markdown headings and URL fragments)
  const tags: string[] = [];
  const seen = new Set<string>();
  const bodyWithoutTags = working.replace(/(^|\s)#([^\s#<>/[\]().,;:!?]+)/g, (full, lead: string, tag: string) => {
    if (!seen.has(tag)) {
      seen.add(tag);
      tags.push(tag);
    }
    return lead;
  }).replace(/[ \t]{2,}/g, " ").trim();

  const bodyText = (bodyWithoutTags || working).replace(/<br\s*\/?>/gi, "\n");
  return { bodyText, tags, metaText };
}

export function createKanbanCard(rawText: string, done = false): KanbanCard {
  const cleaned = rawText.replace(/\r\n?/g, "\n").trim();
  const parts = extractCardDisplayParts(cleaned);
  return {
    id: uid("card"),
    done,
    rawText: cleaned,
    bodyText: parts.bodyText,
    tags: parts.tags,
    metaText: parts.metaText
  };
}

export function parseKanbanMarkdown(content: string): KanbanBoard {
  const normalized = content.replace(/\r\n?/g, "\n");
  let frontmatterKey: "kanban-plugin" | "team-core-board" = "kanban-plugin";
  let viewMode: KanbanViewMode = "board";
  const extraFrontmatter: string[] = [];
  let rest = normalized;

  const fmMatch = boardHeader.exec(normalized);
  if (fmMatch) {
    rest = normalized.slice(fmMatch[0].length);
    for (const line of fmMatch[1].split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const keyMatch = /^(kanban-plugin|team-core-board)\s*:\s*(.*)$/.exec(trimmed);
      if (keyMatch) {
        frontmatterKey = keyMatch[1] as "kanban-plugin" | "team-core-board";
        viewMode = normalizeViewMode(keyMatch[2]);
      } else {
        extraFrontmatter.push(line);
      }
    }
  }

  const { body, fields: settingsJson, invalid } = kanbanFooter(rest);

  const collapseFlags = Array.isArray(settingsJson["list-collapse"])
    ? settingsJson["list-collapse"].map((v) => Boolean(v))
    : [];
  const colors = Array.isArray(settingsJson[LANE_COLORS_KEY]) ? settingsJson[LANE_COLORS_KEY] : [];
  const rawWidths = settingsJson["lane-widths"] && typeof settingsJson["lane-widths"] === "object" && !Array.isArray(settingsJson["lane-widths"])
    ? (settingsJson["lane-widths"] as Record<string, unknown>)
    : {};

  const preambleLines: string[] = [];
  const lanes: KanbanLane[] = [];
  const archiveLines: string[] = [];
  let currentLane: KanbanLane | null = null;
  let currentCardLines: string[] | null = null;
  let currentCardDone = false;
  let inArchive = false;
  let inFence = false;

  const flushCard = () => {
    if (currentLane && currentCardLines) {
      currentLane.cards.push(createKanbanCard(currentCardLines.join("\n"), currentCardDone));
    }
    currentCardLines = null;
    currentCardDone = false;
  };

  const lines = body.split("\n");
  for (const [index, line] of lines.entries()) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      if (inArchive) archiveLines.push(line);
      else if (currentLane) {
        flushCard();
        (currentLane.extraLines ??= []).push(line);
      } else {
        preambleLines.push(line);
      }
      continue;
    }

    if (inFence) {
      if (inArchive) archiveLines.push(line);
      else if (currentLane) (currentLane.extraLines ??= []).push(line);
      else preambleLines.push(line);
      continue;
    }

    // The serializer's archive separator belongs to the archive, not the last movable lane.
    if (!inArchive && line === "***" && lines[index + 1] === "" && ARCHIVE_HEADING_RE.test(lines[index + 2])) continue;
    if (ARCHIVE_HEADING_RE.test(line)) {
      flushCard();
      currentLane = null;
      inArchive = true;
      continue;
    }

    if (inArchive) {
      archiveLines.push(line);
      continue;
    }

    const headingMatch = /^##\s+(.+?)\s*$/.exec(line);
    if (headingMatch) {
      flushCard();
      const laneIndex = lanes.length;
      const laneTitle = headingMatch[1].trim();
      const savedWidth = typeof rawWidths[laneTitle] === "number" && Number.isFinite(rawWidths[laneTitle])
        ? Math.round(rawWidths[laneTitle])
        : undefined;
      currentLane = {
        id: uid("lane"),
        title: laneTitle,
        collapsed: collapseFlags[laneIndex] ?? false,
        color: laneColor(colors[laneIndex]),
        width: savedWidth && savedWidth >= 180 && savedWidth <= 1200 ? savedWidth : undefined,
        cards: []
      };
      lanes.push(currentLane);
      continue;
    }

    if (!currentLane) {
      preambleLines.push(line);
      continue;
    }

    const taskMatch = /^-\s+\[([ xX])\]\s?(.*)$/.exec(line);
    if (taskMatch) {
      flushCard();
      currentCardDone = taskMatch[1].toLowerCase() === "x";
      currentCardLines = [taskMatch[2]];
      continue;
    }

    if (currentCardLines && (/^\t/.test(line) || /^ {2,}/.test(line))) {
      currentCardLines.push(line.replace(/^(?:\t| {2,4})/, ""));
      continue;
    }

    if (line.trim() === "") {
      flushCard();
      if (currentLane.extraLines?.length) currentLane.extraLines.push(line);
      continue;
    }

    // Preserve any non-card prose lines inside the lane rather than dropping them
    flushCard();
    (currentLane.extraLines ??= []).push(line);
  }
  flushCard();

  while (preambleLines.length && preambleLines[0].trim() === "") preambleLines.shift();
  while (preambleLines.length && preambleLines[preambleLines.length - 1].trim() === "") preambleLines.pop();
  for (const lane of lanes) {
    if (!lane.extraLines) continue;
    while (lane.extraLines.length && lane.extraLines[0].trim() === "") lane.extraLines.shift();
    while (lane.extraLines.length && lane.extraLines[lane.extraLines.length - 1].trim() === "") lane.extraLines.pop();
    if (!lane.extraLines.length) delete lane.extraLines;
  }
  while (archiveLines.length && archiveLines[0].trim() === "") archiveLines.shift();
  while (archiveLines.length && archiveLines[archiveLines.length - 1].trim() === "") archiveLines.pop();

  return {
    ...(content.startsWith("\uFEFF") ? { bom: true } : {}),
    ...(invalid ? { invalidSettings: true } : {}),
    frontmatterKey,
    viewMode,
    extraFrontmatter,
    preambleLines,
    lanes,
    archiveLines,
    settingsJson
  };
}

function serializeCard(card: KanbanCard): string {
  const checkbox = card.done ? "- [x]" : "- [ ]";
  const lines = card.rawText.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length <= 1) {
    return `${checkbox} ${lines[0] ?? ""}`.trimEnd();
  }
  // Keep callouts or indented multi-line cards with tab continuation so both Markdown and Kanban stay valid
  if (lines[0].startsWith(">")) {
    return [
      `${checkbox} ${lines[0]}`,
      ...lines.slice(1).map((l) => `\t${l}`)
    ].join("\n");
  }
  return `${checkbox} ${lines.map((l) => l.trim()).filter(Boolean).join("<br>")}`;
}

// Like list-collapse, colors follow lane objects rather than (possibly duplicate) titles.
function laneSettings(board: KanbanBoard): Record<string, unknown> {
  const settings: Record<string, unknown> = {
    ...board.settingsJson,
    "list-collapse": board.lanes.map((lane) => Boolean(lane.collapsed))
  };
  const colors = board.lanes.map((lane) => laneColor(lane.color) ?? null);
  if (colors.some(Boolean)) settings[LANE_COLORS_KEY] = colors;
  else delete settings[LANE_COLORS_KEY];
  return settings;
}

export function serializeKanbanMarkdown(board: KanbanBoard): string {
  if (board.invalidSettings) throw new Error("看板设置块格式异常，请检查原文");
  const fmLines = [
    board.bom ? "\uFEFF---" : "---",
    `${board.frontmatterKey}: ${board.viewMode}`,
    ...board.extraFrontmatter,
    "---"
  ];

  const laneBlocks = board.lanes.map((lane) => {
    const header = `## ${lane.title}`;
    const chunks: string[] = [header];
    if (lane.extraLines?.length) {
      chunks.push(lane.extraLines.join("\n"));
    }
    if (lane.cards.length) {
      chunks.push(lane.cards.map(serializeCard).join("\n"));
    }
    return `${chunks.join("\n\n")}\n`;
  });

  const parts: string[] = [fmLines.join("\n"), ""];
  if (board.preambleLines.length) {
    parts.push(board.preambleLines.join("\n"), "");
  }
  if (laneBlocks.length) {
    parts.push(laneBlocks.join("\n"));
  }

  if (board.archiveLines.length) {
    parts.push("***\n\n## Archive\n", board.archiveLines.join("\n"), "");
  }

  parts.push(
    "",
    KANBAN_SETTINGS_START,
    "```",
    JSON.stringify(boardSettings(board)),
    "```",
    "%%"
  );

  return `${parts.join("\n").replace(/\n{4,}/g, "\n\n\n").trimEnd()}\n`;
}

export function boardSettings(board: KanbanBoard): Record<string, unknown> {
  const laneWidths: Record<string, number> = {};
  for (const lane of board.lanes) {
    if (typeof lane.width === "number" && Number.isFinite(lane.width)) {
      laneWidths[lane.title] = Math.round(lane.width);
    }
  }
  const nextSettings = laneSettings(board);
  nextSettings[board.frontmatterKey] = board.viewMode;
  if (Object.keys(laneWidths).length) {
    nextSettings["lane-widths"] = laneWidths;
  } else {
    delete nextSettings["lane-widths"];
  }

  return nextSettings;
}

export function moveKanbanCard(
  board: KanbanBoard,
  fromLaneIdx: number,
  fromCardIdx: number,
  toLaneIdx: number,
  toCardIdx: number
): boolean {
  const sourceLane = board.lanes[fromLaneIdx];
  const targetLane = board.lanes[toLaneIdx];
  if (!sourceLane || !targetLane) return false;
  if (fromCardIdx < 0 || fromCardIdx >= sourceLane.cards.length) return false;

  // Drop targets are gaps in the original list, including the gap after the last card.
  let insertIdx = Math.max(0, Math.min(toCardIdx, targetLane.cards.length));
  const [card] = sourceLane.cards.splice(fromCardIdx, 1);
  if (fromLaneIdx === toLaneIdx && fromCardIdx < toCardIdx) {
    insertIdx = Math.max(0, insertIdx - 1);
  }
  targetLane.cards.splice(insertIdx, 0, card);
  return true;
}

function changeLaneOrder(board: KanbanBoard, from: number, to: number | null): boolean {
  if (!Number.isInteger(from) || !board.lanes[from] || from === to) return false;
  if (to !== null && (!Number.isInteger(to) || !board.lanes[to])) return false;
  const [lane] = board.lanes.splice(from, 1);
  if (to !== null) board.lanes.splice(to, 0, lane);

  // Preserve opaque third-party lane entries, including partial arrays and trailing data.
  const metadata: unknown = board.settingsJson.lanes;
  if (Array.isArray(metadata)) {
    const entries: unknown[] = metadata;
    const [entry] = entries.splice(from, 1);
    if (to !== null && (entry !== undefined || to < entries.length)) {
      while (entries.length < to) entries.push(null);
      entries.splice(to, 0, entry ?? null);
    }
  }
  board.settingsJson = laneSettings(board);
  return true;
}

export function moveKanbanLane(board: KanbanBoard, fromLaneIdx: number, toLaneIdx: number): boolean {
  return changeLaneOrder(board, fromLaneIdx, toLaneIdx);
}

export function deleteKanbanLane(board: KanbanBoard, laneIdx: number): boolean {
  return changeLaneOrder(board, laneIdx, null);
}

export function archiveCompletedCards(board: KanbanBoard, dateStamp?: string): number {
  const stamp = dateStamp ?? new Date().toISOString().slice(0, 10);
  let count = 0;
  for (const lane of board.lanes) {
    const remaining: KanbanCard[] = [];
    for (const card of lane.cards) {
      if (card.done) {
        count += 1;
        board.archiveLines.unshift(`- [x] ${card.rawText.replace(/\n/g, "<br>")} · 归档于 ${stamp}`);
      } else {
        remaining.push(card);
      }
    }
    lane.cards = remaining;
  }
  return count;
}

export function createDefaultKanbanMarkdown(): string {
  return serializeKanbanMarkdown({
    frontmatterKey: "kanban-plugin",
    viewMode: "board",
    extraFrontmatter: [],
    preambleLines: [],
    lanes: [
      { id: uid("lane"), title: "灵感", collapsed: false, cards: [] },
      { id: uid("lane"), title: "在做", collapsed: false, cards: [] },
      { id: uid("lane"), title: "维护", collapsed: false, cards: [] },
      { id: uid("lane"), title: "放弃", collapsed: false, cards: [] }
    ],
    archiveLines: [],
    settingsJson: { "show-checkboxes": true }
  });
}
