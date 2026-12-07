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
  cards: KanbanCard[];
  /** Preserved non-card prose lines inside this section so converting normal notes never loses content. */
  extraLines?: string[];
}

export interface KanbanBoard {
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
const ARCHIVE_HEADING_RE = /^##\s+Archive\s*$/i;
let nextUid = 1;

function uid(prefix: string): string {
  nextUid += 1;
  return `${prefix}-${nextUid}`;
}

export function isKanbanBoardFrontmatter(content: string): boolean {
  const normalized = content.replace(/\r\n?/g, "\n");
  const fmMatch = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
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

  const fmMatch = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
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

  let settingsJson: Record<string, unknown> = {};
  const settingsIdx = rest.indexOf(KANBAN_SETTINGS_START);
  let body = rest;
  if (settingsIdx >= 0) {
    body = rest.slice(0, settingsIdx);
    const settingsBlock = rest.slice(settingsIdx);
    const jsonMatch = /```(?:json)?\n([\s\S]*?)\n```/.exec(settingsBlock);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[1]) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          settingsJson = parsed as Record<string, unknown>;
        }
      } catch { /* keep empty */ }
    }
  }

  const collapseFlags = Array.isArray(settingsJson["list-collapse"])
    ? settingsJson["list-collapse"].map((v) => Boolean(v))
    : [];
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

  for (const line of body.split("\n")) {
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

export function serializeKanbanMarkdown(board: KanbanBoard): string {
  const fmLines = [
    "---",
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

  const laneWidths: Record<string, number> = {};
  for (const lane of board.lanes) {
    if (typeof lane.width === "number" && Number.isFinite(lane.width)) {
      laneWidths[lane.title] = Math.round(lane.width);
    }
  }
  const nextSettings: Record<string, unknown> = {
    ...board.settingsJson,
    [board.frontmatterKey]: board.viewMode,
    "list-collapse": board.lanes.map((lane) => Boolean(lane.collapsed))
  };
  if (Object.keys(laneWidths).length) {
    nextSettings["lane-widths"] = laneWidths;
  } else {
    delete nextSettings["lane-widths"];
  }

  parts.push(
    "",
    KANBAN_SETTINGS_START,
    "```",
    JSON.stringify(nextSettings),
    "```",
    "%%"
  );

  return `${parts.join("\n").replace(/\n{4,}/g, "\n\n\n").trimEnd()}\n`;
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

  const [card] = sourceLane.cards.splice(fromCardIdx, 1);
  let insertIdx = Math.max(0, Math.min(toCardIdx, targetLane.cards.length));
  if (fromLaneIdx === toLaneIdx && fromCardIdx < toCardIdx) {
    insertIdx = Math.max(0, insertIdx - 1);
  }
  targetLane.cards.splice(insertIdx, 0, card);
  return true;
}

export function moveKanbanLane(board: KanbanBoard, fromLaneIdx: number, toLaneIdx: number): boolean {
  if (fromLaneIdx === toLaneIdx) return false;
  if (fromLaneIdx < 0 || fromLaneIdx >= board.lanes.length) return false;
  if (toLaneIdx < 0 || toLaneIdx >= board.lanes.length) return false;
  const [lane] = board.lanes.splice(fromLaneIdx, 1);
  board.lanes.splice(toLaneIdx, 0, lane);
  return true;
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
