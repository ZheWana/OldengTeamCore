export type ReaderSpot = { index: number; ratio: number; left?: number };

export class ReaderJumps {
  jumpBackTarget?: ReaderSpot;

  exchange(current: ReaderSpot): ReaderSpot | undefined {
    const target = this.jumpBackTarget;
    this.jumpBackTarget = current;
    return target;
  }
}

export function chapterPosition(fraction: number, count: number): ReaderSpot {
  const raw = Math.max(0, Math.min(1, fraction)) * count;
  const index = Math.min(count - 1, Math.floor(raw));
  return { index, ratio: raw - index };
}

export function immersive(compact: boolean, action: "open" | "select" | "tap", hidden = false, x = .5): boolean {
  if (action !== "tap") return compact;
  if (compact && (x < .2 || x > .8)) return hidden;
  return !hidden;
}

// Credit only the intersection of the last visible interval and the activity window.
export class ActiveReading {
  private since = 0;
  private activeUntil = 0;
  private remainder = 0;

  sample(now: number, visible: boolean, interaction = false): number {
    this.remainder += Math.max(0, Math.min(now, this.activeUntil) - this.since);
    this.since = now;
    if (!visible) this.activeUntil = 0;
    else if (interaction) this.activeUntil = now + 60000;
    const minutes = Math.floor(this.remainder / 60000);
    this.remainder %= 60000;
    return minutes;
  }
}

export function readMinutes(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export function durationLabel(minutes: number): string {
  return minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

export interface SearchHit {
  index: number;
  start: number;
  before: string;
  match: string;
  after: string;
}

export function pdfPageText(content: unknown): string {
  const items = (content as { items?: unknown[] })?.items ?? [];
  return items.map(item => {
    const { str, hasEOL } = item as { str?: string; hasEOL?: boolean };
    return (str ?? "") + (hasEOL ? " " : "");
  }).join("");
}

// Match the original text, not a lowercased copy: offsets must stay in UTF-16
// units for EpubChapter.locate(), including when case folding changes length.
export async function searchBook(count: number, load: (index: number) => Promise<string>, query: string,
  signal: AbortSignal, emit: (hit: SearchHit) => void, yieldTurn = () => new Promise<void>(resolve => window.setTimeout(resolve, 0))): Promise<number> {
  if (!query.trim()) return 0;
  const pattern = new RegExp(query.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  let failed = 0;
  for (let index = 0; index < count && !signal.aborted; index++) {
    await yieldTurn();
    if (signal.aborted) break;
    let text: string;
    try { text = await load(index); }
    catch { failed++; continue; }
    pattern.lastIndex = 0;
    let n = 0;
    while (!signal.aborted) {
      const found = pattern.exec(text);
      if (!found) break;
      const start = found.index;
      emit({index, start, before:text.slice(Math.max(0,start-22),start), match:found[0], after:text.slice(pattern.lastIndex,pattern.lastIndex+30)});
      if (++n % 32 === 0) await yieldTurn();
    }
  }
  return failed;
}
