import type { SerializedPluginData } from "./persistence";

export const papers = {white:"纯白", paper:"暖黄护眼纸", green:"淡绿护眼", night:"OLED 纯黑"} as const;
export type Paper = keyof typeof papers;
export const fonts = { default:"默认", sans:"思源黑", serif:"宋体" } as const;
export function paperStyle(value: unknown, legacyDark = false) {
  const paper: Paper = value === "paper" || value === "green" || value === "white" || value === "night" ? value : legacyDark ? "night" : "white";
  return {paper, pdfDarkFilter:paper === "night"};
}

export interface ReadingPreferences {
  paper: Paper;
  font: keyof typeof fonts;
  indent: boolean;
  margin: number;
  mode: "scrolled" | "paginated";
  columns: 1 | 2;
  fontSize: number;
  lineHeight: number;
  maxWidth: number;
  pdfZoomMode: "fit" | "custom";
  pdfZoom: number;
  pdfAutoCrop?: boolean;
  pdfDarkFilter?: boolean;
}
export type ReadingProgress = { ratio: number; updatedAt: number } & (
  { spineIndex: number; spineCount?: number; page?: undefined } | { page: number; pageCount: number; spineIndex?: undefined }
);

export function progressPercent(progress?: ReadingProgress): number | undefined {
  if (!progress) return;
  const fraction = progress.page !== undefined ? progress.page / progress.pageCount :
    progress.spineCount ? (progress.spineIndex + progress.ratio) / progress.spineCount : progress.ratio;
  return Math.round(100 * Math.min(1, Math.max(0, fraction)));
}

export function progressLabel(progress?: ReadingProgress): string | undefined {
  const percent = progressPercent(progress);
  return percent === undefined ? undefined : `${percent}%`;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function bounded(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

/** Shared by all reader leaves. Only changed positions are merged into the local file. */
export class ReadingState {
  preferences: ReadingPreferences;
  private progress: Record<string, ReadingProgress> = {};
  private listeners = new Set<(path: string) => void>();

  constructor(data: unknown, private storage: SerializedPluginData) {
    const local = record(data);
    const prefs = record(local.readingPreferences);
    this.preferences = {
      mode: prefs.mode === "scrolled" ? "scrolled" : "paginated", columns: prefs.columns === 2 ? 2 : 1,
      fontSize: bounded(prefs.fontSize, 14, 32, 19), lineHeight: bounded(prefs.lineHeight, 1.3, 2.5, 1.8),
      maxWidth: bounded(prefs.maxWidth, 420, 1200, 820),
      pdfZoomMode: prefs.pdfZoomMode === "custom" ? "custom" : "fit",
      pdfZoom: bounded(prefs.pdfZoom,.5,3,1),
      pdfAutoCrop: prefs.pdfAutoCrop === true,
      ...paperStyle(prefs.paper,prefs.pdfDarkFilter === true),
      font:prefs.font === "sans" || prefs.font === "serif" ? prefs.font : "default",
      indent:prefs.indent === true,
      margin:bounded(prefs.margin,8,40,16)
    };
    for (const [path, item] of Object.entries(record(local.readingProgress))) {
      const entry = record(item);
      if (/\.pdf$/i.test(path)) {
        const pageCount = Math.floor(bounded(entry.pageCount,1,10000000,0));
        if (pageCount) this.progress[path] = {pageCount,page:Math.floor(bounded(entry.page,1,pageCount,1)),
          ratio:bounded(entry.ratio,0,1,0),updatedAt:bounded(entry.updatedAt,0,Number.MAX_SAFE_INTEGER,0)};
        continue;
      }
      if (!/\.epub$/i.test(path)) continue;
      this.progress[path] = { spineIndex: Math.floor(bounded(entry.spineIndex, 0, 65534, 0)),
        spineCount: Math.floor(bounded(entry.spineCount, 1, 65535, 0)) || undefined,
        ratio: bounded(entry.ratio, 0, 1, 0), updatedAt: bounded(entry.updatedAt, 0, Number.MAX_SAFE_INTEGER, 0) };
    }
  }

  get(path: string): ReadingProgress | undefined { return this.progress[path]; }

  async relocate(from:string,to:string,keepSource:boolean):Promise<void> {
    const current=this.get(from);
    if (!current || from===to) return;
    this.progress={...this.progress,[to]:current};
    if (!keepSource) delete this.progress[from];
    for (const listener of this.listeners) {
      if (!keepSource) listener(from);
      listener(to);
    }
    await this.storage.update({readingProgress:this.progress});
  }

  subscribe(listener: (path: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  save(path: string, spineIndex: number, ratio: number, spineCount?: number): Promise<void> {
    return this.store(path,{ spineIndex, ratio, spineCount, updatedAt: Date.now() });
  }

  savePdf(path: string, page: number, ratio: number, pageCount: number): Promise<void> {
    return this.store(path,{ page, ratio, pageCount, updatedAt: Date.now() });
  }

  private store(path: string, progress: ReadingProgress): Promise<void> {
    this.progress = { ...this.progress, [path]: progress };
    for (const listener of this.listeners) listener(path);
    return this.storage.update({ readingProgress: this.progress });
  }

  configure(change: Partial<ReadingPreferences>): Promise<void> {
    const theme = change.paper !== undefined || change.pdfDarkFilter !== undefined
      ? paperStyle(change.paper, change.pdfDarkFilter) : {};
    this.preferences = { ...this.preferences, ...change, ...theme };
    return this.storage.update({ readingPreferences: this.preferences });
  }
}
