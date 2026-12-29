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
  ttsVoice?: string;
  ttsSpeed?: number;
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

export interface PersonalState {
  readingProgress?: Record<string, ReadingProgress>;
  readingProgressDeleted?: Record<string, number>;
}

function positions(value: unknown): Record<string, ReadingProgress> {
  const result: Record<string, ReadingProgress> = {};
  for (const [path, item] of Object.entries(record(value))) {
    const entry = record(item);
    const ratio = bounded(entry.ratio, 0, 1, 0);
    const updatedAt = bounded(entry.updatedAt, 0, Number.MAX_SAFE_INTEGER, 0);
    if (/\.pdf$/i.test(path)) {
      const pageCount = Math.floor(bounded(entry.pageCount, 1, 10000000, 0));
      if (pageCount) result[path] = {pageCount, page:Math.floor(bounded(entry.page,1,pageCount,1)), ratio, updatedAt};
    } else if (/\.epub$/i.test(path) && typeof entry.spineIndex === "number") {
      result[path] = { spineIndex: Math.floor(bounded(entry.spineIndex, 0, 65534, 0)),
        spineCount: Math.floor(bounded(entry.spineCount, 1, 65535, 0)) || undefined, ratio, updatedAt };
    }
  }
  return result;
}

/** Build a canonical snapshot so insertion order cannot trigger an index PUT.
 * The tie break also converges for two offline saves in the same millisecond. */
export function mergeProgress(...sources: PersonalState[]): PersonalState {
  const entries: Record<string, ReadingProgress> = {};
  const deleted: Record<string, number> = {};
  for (const source of sources) {
    for (const [path, stamp] of Object.entries(record(source.readingProgressDeleted))) {
      if (/\.(epub|pdf)$/i.test(path) && typeof stamp === "number" && Number.isSafeInteger(stamp) && stamp > (deleted[path] ?? 0)) deleted[path] = stamp;
    }
    for (const [path, entry] of Object.entries(positions(source.readingProgress))) {
      const old = entries[path];
      if (!old || entry.updatedAt > old.updatedAt || (entry.updatedAt === old.updatedAt && JSON.stringify(entry) > JSON.stringify(old))) entries[path] = entry;
    }
  }
  const result: PersonalState = {};
  for (const path of [...new Set([...Object.keys(entries),...Object.keys(deleted)])].sort()) {
    const entry = entries[path];
    if (!entry || deleted[path] > entry.updatedAt) (result.readingProgressDeleted ??= {})[path] = deleted[path];
    else (result.readingProgress ??= {})[path] = entry;
  }
  return result;
}

/** Shared by all reader leaves. Only changed positions are merged into the local file. */
export class ReadingState {
  markdown?: import("./reading-store").ReadingStore;
  preferences: ReadingPreferences;
  private progress: Record<string, ReadingProgress> = {};
  private deleted: Record<string, number> = {};
  private external: Record<string, ReadingProgress> = {};
  private recent: string[] = [];
  private renames: Record<string, string> = {};
  private readonly renameListeners = new Set<(renames:ReadonlyMap<string,string>) => void>();

  onEbookRename(listener:(renames:ReadonlyMap<string,string>) => void) {
    this.renameListeners.add(listener);
    return () => this.renameListeners.delete(listener);
  }
  private listeners = new Set<(path: string, remote?: boolean) => void>();

  constructor(data: unknown, private storage: SerializedPluginData, private preferenceStorage = storage) {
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
      margin:bounded(prefs.margin,8,40,16),
      ttsVoice: typeof prefs.ttsVoice === "string" && prefs.ttsVoice.trim() ? prefs.ttsVoice.trim() : "zh-CN-YunjianNeural",
      ttsSpeed: bounded(prefs.ttsSpeed, 0.5, 2.0, 1)
    };
    const initial = mergeProgress(local);
    this.progress = initial.readingProgress ?? {};
    this.deleted = initial.readingProgressDeleted ?? {};
    this.external = positions(local.externalReadingProgress);
    if (Array.isArray(local.recentExternalPdfs)) {
      this.recent = [...new Set(local.recentExternalPdfs.filter((p:unknown):p is string=>typeof p==="string" && /\.(pdf|epub)$/i.test(p) && this.external[p]!==undefined))].slice(0,8);
    }
    for (const [from, to] of Object.entries(record(local.ebookRenames))) {
      if (typeof to === "string" && from !== to && /\.(pdf|epub)$/i.test(from) && /\.(pdf|epub)$/i.test(to)) {
        this.renames[from] = to;
      }
    }
  }

  // No sync listeners or tombstones: these keys are absolute machine-local paths.
  get recentExternalPdfs():readonly string[] { return this.recent; }
  externalProgress(path:string):ReadingProgress | undefined { return this.external[path]; }

  renamedSources(target: string): string[] {
    return Object.entries(this.renames)
      .filter(([, to]) => to === target)
      .map(([from]) => from);
  }

  ebookRenameEntries(): Array<[string, string]> {
    return Object.entries(this.renames);
  }

  async recordEbookRenames(renames: ReadonlyMap<string, string>): Promise<void> {
    let changed = false;
    const next = { ...this.renames };
    for (const [from, to] of renames) {
      if (!from || !to || from === to || !/\.(pdf|epub)$/i.test(from) || !/\.(pdf|epub)$/i.test(to)) continue;
      // Collapse chained renames (A -> B, then B -> C becomes A -> C and B -> C).
      delete next[to];
      for (const [existingFrom, existingTo] of Object.entries(next)) {
        if (existingTo === from && existingFrom !== to) {
          next[existingFrom] = to;
          changed = true;
        }
      }
      if (next[from] !== to) {
        next[from] = to;
        changed = true;
      }
    }
    if (!changed) return;
    const previous = this.renames;
    this.renames = next;
    try { await this.storage.update({ ebookRenames: next }); }
    catch (error) {
      if (this.renames === next) this.renames = previous;
      throw error;
    }
    const resolved = new Map(Object.entries(next).filter(([from,to]) => previous[from] !== to));
    for (const listener of this.renameListeners) listener(resolved);
  }

  async clearEbookRename(from: string): Promise<void> {
    if (!(from in this.renames)) return;
    const next = { ...this.renames };
    delete next[from];
    this.renames = next;
    await this.storage.update({ ebookRenames: Object.keys(this.renames).length ? this.renames : undefined });
  }

  saveExternal(path:string, index:number, ratio:number, count:number):Promise<void> {
    const position=/\.epub$/i.test(path) ? {spineIndex:index,spineCount:count} : {page:index,pageCount:count};
    this.external = {...this.external,[path]:{...position,ratio,updatedAt:Date.now()}};
    this.recent = [path,...this.recent.filter(p=>p!==path)].slice(0,8);
    return this.persistExternal();
  }

  removeExternal(path:string):Promise<void> {
    this.external = {...this.external};
    delete this.external[path];
    this.recent = this.recent.filter(p=>p!==path);
    return this.persistExternal();
  }

  private persistExternal():Promise<void> {
    return this.storage.update({externalReadingProgress:this.external,recentExternalPdfs:this.recent});
  }

  snapshot(): PersonalState {
    return mergeProgress({readingProgress:this.progress, readingProgressDeleted:this.deleted});
  }

  async mergeRemote(remote: PersonalState): Promise<void> {
    const before = this.snapshot();
    const next = mergeProgress(before, remote);
    if (JSON.stringify(before) === JSON.stringify(next)) return;
    const paths = new Set([...Object.keys(this.progress), ...Object.keys(next.readingProgress ?? {})]);
    this.progress = next.readingProgress ?? {};
    this.deleted = next.readingProgressDeleted ?? {};
    const saved = this.persist();
    for (const path of paths) {
      if (JSON.stringify(before.readingProgress?.[path]) === JSON.stringify(this.progress[path])) continue;
      for (const listener of this.listeners) listener(path, true);
    }
    await saved;
  }

  private persist(): Promise<void> {
    return this.storage.update({readingProgress:this.progress, readingProgressDeleted:Object.keys(this.deleted).length ? this.deleted : undefined});
  }

  get(path: string): ReadingProgress | undefined { return this.markdown?.position(path, this.progress[path]) ?? this.progress[path]; }

  changed(path: string, remote = false): void {
    for (const listener of this.listeners) listener(path, remote);
  }

  async retireLegacy(path: string, stamp: number): Promise<void> {
    if (!this.progress[path] || this.progress[path].updatedAt > stamp) return;
    this.progress = {...this.progress};
    delete this.progress[path];
    this.deleted = {...this.deleted, [path]:stamp + 1};
    await this.persist();
  }

  async relocate(from:string,to:string,keepSource:boolean):Promise<void> {
    const current=this.get(from);
    if (from===to || (!current && keepSource)) return;
    // A move must supersede the old position even when several moves happen
    // in the same millisecond. Use the same logical time for both paths.
    const stamp = keepSource ? Math.max(current?.updatedAt ?? 0, this.deleted[to] ?? 0)
      : Math.max(Date.now(), (current?.updatedAt ?? 0) + 1, this.deleted[from] ?? 0, this.deleted[to] ?? 0);
    this.deleted = {...this.deleted};
    this.progress = {...this.progress};
    if (current) {
      this.progress[to] = {...current, updatedAt:stamp};
      delete this.deleted[to];
    }
    if (!keepSource) {
      this.deleted[from] = stamp;
      delete this.progress[from];
    }
    for (const listener of this.listeners) {
      if (!keepSource) listener(from);
      if (current) listener(to);
    }
    await this.persist();
  }

  subscribe(listener: (path: string, remote?: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  save(path: string, spineIndex: number, ratio: number, spineCount?: number, card?: string): Promise<void> {
    return this.store(path,{ spineIndex, ratio, spineCount, updatedAt: Date.now() }, card);
  }

  savePdf(path: string, page: number, ratio: number, pageCount: number, card?: string): Promise<void> {
    return this.store(path,{ page, ratio, pageCount, updatedAt: Date.now() }, card);
  }

  private store(path: string, progress: ReadingProgress, card?: string): Promise<void> {
    if (this.markdown) return this.markdown.save(path, card, progress);
    if (this.deleted[path]) {
      progress.updatedAt = Math.max(progress.updatedAt, this.deleted[path]);
      this.deleted = {...this.deleted};
      delete this.deleted[path];
    }
    this.progress = { ...this.progress, [path]: progress };
    for (const listener of this.listeners) listener(path);
    return this.persist();
  }

  configure(change: Partial<ReadingPreferences>): Promise<void> {
    const theme = change.paper !== undefined || change.pdfDarkFilter !== undefined
      ? paperStyle(change.paper, change.pdfDarkFilter) : {};
    this.preferences = { ...this.preferences, ...change, ...theme };
    return this.preferenceStorage.update({ readingPreferences: this.preferences });
  }
}
