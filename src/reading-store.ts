import type { App, TFile } from "obsidian";
import { linkPath, parseBookCard } from "./book-index";
import { sha256Hex } from "./crypto";
import { combineRows, ebookKey, emptyLedger, hasPersonalReading, latestPosition, ledgerDocument, ledgerPath,
  readRecord, readingDocument, readingKeys, type Ledger, type LedgerRow } from "./reading-markdown";
import type { ReadingProgress, ReadingState } from "./reading-state";
import type { ReadingRetirement } from "./types";
import { isPrivatePath, normalizeVaultPath } from "./vault";

const oldFolder = "私人笔记/阅读记录/";
const generated = (key:string) => `---\ntype: reading-record\nreading_source: ${JSON.stringify(key)}\n---\n`;
type Source = LedgerRow & { ebook:string };
type Retirement = {file:TFile; path:string; text:string; plain?:string; ebook:string};

/** The cache is disposable. All mutations start from the current file, never a cached table. */
export class ReadingStore {
  private rows:Ledger = new Map();
  private legacy = new Map<string,Source>();
  private pending = Promise.resolve();
  private writing = new Set<string>();
  private initialized = false;
  private checkedWrite = false;
  journal?: (retirements:ReadingRetirement[])=>Promise<void>;

  constructor(private app:App, private state:ReadingState, private ensureRoot:()=>Promise<void>) {}

  isWriting(path:string):boolean { return this.writing.has(path); }

  watchResolution() {
    return this.app.metadataCache.on("resolved",()=>{
      this.reindex();
      if (this.initialized && this.legacy.size) void this.migrateAll().catch(()=>undefined);
    });
  }

  reindex(notify=true):void {
    for (const file of this.app.vault.getMarkdownFiles()) this.index(file,notify);
  }

  private book(path:string,fm:unknown) {
    const book=parseBookCard(path,fm,(target,source)=>this.app.metadataCache.getFirstLinkpathDest(target,source)?.path);
    if (book?.ebook && !book.ebook.includes("/")) {
      // A bare basename is not necessarily a root file. Until Obsidian resolves
      // it for this particular card, leave the original fields in place.
      const raw=(fm as Record<string,unknown>).ebook;
      if (typeof raw!=="string" || !this.app.metadataCache.getFirstLinkpathDest(linkPath(raw.trim()),path)) return;
    }
    return book;
  }

  index(file:TFile,notify=true,content?:string):void {
    const path=file.path;
    if (path===ledgerPath) {
      if (content!==undefined && !this.isWriting(path)) this.replace(ledgerDocument(content)?.rows ?? new Map<string,LedgerRow>(),notify,true);
      return;
    }
    if (file.extension!=="md" || !isPrivatePath(path)) return;
    const fm=this.app.metadataCache.getFileCache(file)?.frontmatter;
    if (!fm || !readingKeys.some(k=>k in fm)) return this.remove(path);
    const ebook = fm.type==="reading-record" && path.startsWith(oldFolder) && typeof fm.reading_source==="string"
      ? fm.reading_source : this.book(path,fm)?.ebook;
    if (!ebook) return this.remove(path);
    const next={ebook,...readRecord(fm,/\.pdf$/i.test(ebook))};
    const old=this.legacy.get(path);
    if (JSON.stringify(old)===JSON.stringify(next)) return;
    this.legacy.set(path,next);
    if (notify) {
      if (old && old.ebook!==ebook) this.state.changed(old.ebook);
      this.state.changed(ebook,true);
    }
  }

  remove(path:string):void {
    if (path===ledgerPath) this.replace(new Map(),true,true);
    const old=this.legacy.get(path);
    if (old && this.legacy.delete(path)) this.state.changed(old.ebook);
  }

  private replace(rows:Ledger,notify:boolean,remote:boolean):void {
    const old=this.rows;
    this.rows=rows;
    if (notify) for (const key of new Set([...rows.keys(),...old.keys()])) {
      const before=old.get(key), after=rows.get(key);
      if (JSON.stringify(before)!==JSON.stringify(after)) this.state.changed(key,remote && JSON.stringify(before?.progress)!==JSON.stringify(after?.progress));
    }
  }

  refresh():Promise<void> {
    return this.enqueue(async()=>{
      const file=this.app.vault.getFileByPath(ledgerPath);
      const rows=file ? ledgerDocument(await this.app.vault.read(file))?.rows : undefined;
      this.replace(rows ?? new Map<string,LedgerRow>(),true,true);
    });
  }

  position(path:string,fallback?:ReadingProgress):ReadingProgress|undefined {
    const keys = [ebookKey(path) ?? path, ...this.state.renamedSources(path).map(s => ebookKey(s) ?? s)];
    let best = fallback;
    for (const key of keys) {
      best = latestPosition(best, this.rows.get(key)?.progress);
    }
    const rawSet = new Set([path, ...this.state.renamedSources(path)]);
    for (const item of this.legacy.values()) if (rawSet.has(item.ebook)) best=latestPosition(best,item.progress);
    return best;
  }

  minutes(path:string):number {
    const keys = [ebookKey(path) ?? path, ...this.state.renamedSources(path).map(s => ebookKey(s) ?? s)];
    let best = 0;
    for (const key of keys) {
      best = Math.max(best, this.rows.get(key)?.minutes ?? 0);
    }
    const rawSet = new Set([path, ...this.state.renamedSources(path)]);
    for (const item of this.legacy.values()) if (rawSet.has(item.ebook)) best=Math.max(best,item.minutes);
    return best;
  }

  async migrateAll():Promise<void> {
    this.initialized=true;
    await this.enqueue(async()=>{
      await this.importRecords();
      await this.applyPendingEbookRenames();
    });
  }

  migrate(ebook:string,card:string):Promise<void> {
    return this.enqueue(async()=>{
      const imported=await this.importRecords(ebook,card);
      // A normal reopen already read and validated the ledger in this queue.
      // Only read it again for a pending rename or an old key for this card.
      if (imported && !this.state.ebookRenameEntries().some(([,to])=>to===ebook) &&
          ![...imported].some(([key,row])=>row.card===card && key!==ebookKey(ebook))) return;
      await this.applyPendingEbookRenames(ebook, card);
    });
  }

  reconcileRenames(onlyTarget?: string, card?: string): Promise<void> {
    return this.enqueue(() => this.applyPendingEbookRenames(onlyTarget, card));
  }

  private async applyPendingEbookRenames(onlyTarget?: string, cardHint?: string): Promise<void> {
    const { vault } = this.app;
    const entries = this.state.ebookRenameEntries().filter(([, to]) => !onlyTarget || to === onlyTarget);
    const hasLedger = !!vault.getFileByPath(ledgerPath);
    const relocations: Array<{ from: string; to: string; fromKey: string; toKey: string; card?: string }> = [];
    for (const [from, to] of entries) {
      const fromKey = ebookKey(from);
      const toKey = ebookKey(to);
      if (!fromKey || !toKey || fromKey === toKey) {
        await this.state.clearEbookRename(from);
        continue;
      }
      if (vault.getFileByPath(from)) continue;
      if (!vault.getFileByPath(to)) continue;
      const legacyProgress = this.state.snapshot().readingProgress?.[from];
      if (legacyProgress) {
        await this.state.relocate(from, to, false);
      }
      relocations.push({ from, to, fromKey, toKey, card: cardHint });
    }
    if (hasLedger && (relocations.length || (onlyTarget && cardHint))) {
      await this.change(rows => {
        for (const rel of relocations) {
          const row = rows.get(rel.fromKey);
          if (!row) continue;
          const nextRow = combineRows(rows.get(rel.toKey), row);
          if (rel.card && !nextRow.card) nextRow.card = rel.card;
          rows.set(rel.toKey, nextRow);
          rows.delete(rel.fromKey);
        }
        // Also carry over a card-backed ebook row if another device normalized a non-hashed
        // public attachment (assets/mixed.pdf -> assets/tc-sha256-*.pdf) while this ledger still holds the old key.
        if (onlyTarget && cardHint) {
          const targetKey = ebookKey(onlyTarget);
          if (targetKey) {
            for (const [oldKey, row] of [...rows.entries()]) {
              if (oldKey === targetKey || row.card !== cardHint) continue;
              if (vault.getFileByPath(oldKey)) continue;
              rows.set(targetKey, { ...combineRows(rows.get(targetKey), row), card: cardHint });
              rows.delete(oldKey);
            }
          }
        }
      });
    }
    for (const rel of relocations) {
      await this.state.clearEbookRename(rel.from);
    }
  }

  private async importRecords(only?:string,card?:string):Promise<Ledger|undefined> {
    const {vault,metadataCache}=this.app;
    const sources:Ledger=new Map(), retire:Retirement[]=[], links=new Map<string,{card:string;title:string}>();
    const local=Object.entries(this.state.snapshot().readingProgress ?? {});
    for (const [path,progress] of local) {
      const key=ebookKey(path);
      if (key && (!only || key===only)) sources.set(key,combineRows(sources.get(key),{progress,minutes:0}));
    }
    const files=only ? [card && vault.getFileByPath(card),vault.getFileByPath(`${oldFolder}${(await sha256Hex(only)).slice(0,24)}.md`)] : vault.getMarkdownFiles();
    if (card && !files[0] && isPrivatePath(card)) throw new Error("私人书卡已移动或删除");
    for (const file of files) {
      if (!file || file.path===ledgerPath) continue;
      const path=file.path, hashFile=path.startsWith(oldFolder) && /^[0-9a-f]{24}\.md$/.test(path.slice(oldFolder.length));
      const fm=metadataCache.getFileCache(file)?.frontmatter;
      const cached=this.book(path,fm);
      if (cached?.ebook) links.set(cached.ebook,{card:path,title:cached.title});
      if (!hashFile && path!==card && (!isPrivatePath(path) || (fm && !readingKeys.some(k=>k in fm)) || (!fm && !path.startsWith("私人笔记/书库/")))) continue;
      const text=await vault.read(file);
      const doc=readingDocument(text,only ?? cached?.ebook);
      if (!doc) {
        if (path===card && isPrivatePath(path)) throw new Error("电子书绑定或旧阅读记录无法确认");
        continue;
      }
      const book=this.book(path,doc.fm);
      const raw=book?.ebook ?? (hashFile && typeof doc.fm.reading_source==="string" ? doc.fm.reading_source : undefined);
      const key=raw && ebookKey(raw);
      if (path===card && only && key!==only) throw new Error("电子书绑定已变更");
      if (!key || (only && key!==only)) continue;
      if (book) links.set(key,{card:path,title:book.title});
      if (!isPrivatePath(path) || doc.plain===text) continue;
      if (!book && path!==`${oldFolder}${(await sha256Hex(raw)).slice(0,24)}.md`) continue;
      sources.set(key,combineRows(sources.get(key),doc.record));
      const exactCopy=!book && readingDocument(generated(raw))?.render(doc.record)===text;
      retire.push({file,path,text,plain:exactCopy ? undefined : doc.plain,ebook:key});
    }
    if (!sources.size && !vault.getFileByPath(ledgerPath)) return;
    if (sources.size) await this.journal?.(retire.map(({path,ebook})=>{
      const {progress,minutes}=sources.get(ebook)!;
      return {path,ebook,minutes,updatedAt:progress?.updatedAt ?? -1};
    }));
    const saved=await this.change(rows=>{
      for (const [key,record] of sources) rows.set(key,{...combineRows(rows.get(key),record),...links.get(key)});
      if (only && rows.has(only) && links.has(only)) Object.assign(rows.get(only)!,links.get(only));
    });
    if (!sources.size) return saved;
    for (const item of retire) {
      const {file,path,text,plain}=item;
      if (file.path!==path || vault.getFileByPath(path)!==file || !saved.has(item.ebook)) continue;
      if (plain!==undefined) {
        await this.writeVerified(path,file,text,plain);
      } else {
        if (await vault.read(file)!==text || file.path!==path || vault.getFileByPath(path)!==file) continue;
        await this.app.fileManager.trashFile(file);
      }
      this.remove(path);
    }
    for (const [path] of local) {
      const key=ebookKey(path), progress=key && sources.has(key) && saved.get(key)?.progress;
      if (progress) await this.state.retireLegacy(path,progress.updatedAt);
    }
    return undefined;
  }

  /** Compatibility for a legacy card dragged across zones before startup migration. */
  async publish(path:string,text:string,originalPath?:string):Promise<string> {
    const doc=readingDocument(text);
    const book=doc && this.book(path,doc.fm);
    if (!doc || !book?.ebook || hasPersonalReading(doc.plain)) throw new Error("私人阅读记录不可直接发布");
    if (originalPath) await this.journal?.([{path:originalPath,ebook:book.ebook,minutes:doc.record.minutes,updatedAt:doc.record.progress?.updatedAt ?? -1}]);
    await this.save(book.ebook,path,doc.record.progress,0,doc.record.minutes);
    return doc.plain;
  }

  relocate(from:string,to:string,card:string,keep:boolean):Promise<void> {
    return this.enqueue(async()=>{
      if (!this.app.vault.getFileByPath(ledgerPath)) return;
      await this.change(rows=>{
        const row=rows.get(from);
        if (!row) return;
        const merged = combineRows(rows.get(to), row);
        if (card) merged.card = card;
        rows.set(to, merged);
        if (from!==to) {
          if (keep) rows.set(from,{...row,card:undefined,title:undefined});
          else rows.delete(from);
        }
      });
    });
  }

  save(ebook:string,card?:string,progress?:ReadingProgress,delta=0,minimum=0):Promise<void> {
    return this.enqueue(async()=>{
      const key=ebookKey(ebook);
      if (!key) throw new Error("无效的库内电子书路径");
      await this.applyPendingEbookRenames(ebook, card || undefined);
      const file=card && this.app.vault.getFileByPath(card);
      const book=file && this.book(file.path,this.app.metadataCache.getFileCache(file)?.frontmatter);
      const legacy=this.state.snapshot().readingProgress?.[ebook];
      if (legacy) await this.journal?.([]);
      const saved=await this.change(rows=>{
        const next=combineRows(rows.get(key),{progress:latestPosition(legacy,progress),minutes:minimum,card:card || undefined,title:book ? book.title : undefined});
        next.minutes+=delta;
        rows.set(key,next);
      });
      if (legacy && saved.get(key)?.progress) await this.state.retireLegacy(ebook,saved.get(key)!.progress!.updatedAt);
    });
  }

  /** Also called at private sync boundaries: never publish an unverified write. */
  settled():Promise<void> { return this.enqueue(()=>Promise.resolve()); }

  /** Serialize private disk transactions with the entire migration, including
   * source retirement. Network transfers stay outside this queue. */
  withLocalApply<T>(operation:()=>Promise<T>):Promise<T> { return this.enqueue(operation); }

  private enqueue<T>(operation:()=>Promise<T>):Promise<T> {
    const write=this.pending.then(async()=>{
      if (!this.checkedWrite) await this.checkWrite();
      return operation();
    });
    this.pending=write.then(()=>undefined,()=>undefined);
    return write;
  }

  private get recoveryPath():string { return `${this.app.vault.configDir}/plugins/team-core/reading-write.json`; }

  private async checkWrite():Promise<void> {
    const {vault}=this.app, {adapter}=vault, recovery=this.recoveryPath;
    if (await adapter.exists(recovery)) {
      const problem=new Error(`阅读记录写入未完成，请先核对本机恢复副本：${recovery}`);
      const raw=await adapter.read(recovery);
      let saved:{path:string;before:string|null;after:string};
      try { saved=JSON.parse(raw) as typeof saved; } catch { throw problem; }
      if (!saved || typeof saved.path!=="string" || !isPrivatePath(saved.path) || normalizeVaultPath(saved.path)!==saved.path ||
          !/\.md$/i.test(saved.path) || typeof saved.after!=="string" || !(saved.before===null || typeof saved.before==="string")) throw problem;
      const current=await adapter.exists(saved.path) ? await adapter.read(saved.path) : null;
      if (current!==saved.before && current!==saved.after) throw problem;
      await adapter.remove(recovery);
    }
    this.checkedWrite=true;
  }

  /** A successful Vault.process callback is not evidence of a complete disk
   * write. Retain both versions outside sync until the target is verified. */
  private async writeVerified(path:string,file:TFile|null,before:string|null,after:string):Promise<void> {
    const {vault}=this.app,{adapter}=vault,recovery=this.recoveryPath;
    const raw=JSON.stringify({path,before,after});
    this.checkedWrite=false;
    await adapter.write(recovery,raw);
    if (await adapter.read(recovery)!==raw) throw new Error(`阅读记录恢复副本写入失败：${recovery}`);
    if (file) {
      await vault.process(file,current=>{
        if (file?.path!==path || current!==before) throw new Error(`阅读记录已变更，已保留原件：${path}`);
        return after;
      });
    } else {
      await this.ensureRoot();
      file=await vault.create(path,after);
    }
    if (await vault.read(file)!==after || file.path!==path || vault.getFileByPath(path)!==file) {
      throw new Error(`阅读记录回读失败，已保留恢复副本：${recovery}`);
    }
    await adapter.remove(recovery);
    this.checkedWrite=true;
  }

  private async change(edit:(rows:Ledger)=>void):Promise<Ledger> {
    const {vault}=this.app;
    const file=vault.getFileByPath(ledgerPath);
    const original=file ? await vault.read(file) : emptyLedger;
    const doc=ledgerDocument(original);
    if (!doc) throw new Error("阅读记录格式异常，已保留原件，请核对私人笔记/阅读记录.md");
    const before=JSON.stringify([...doc.rows]);
    edit(doc.rows);
    if (before===JSON.stringify([...doc.rows])) {
      this.replace(doc.rows,true,true);
      return doc.rows;
    }
    const text=doc.render(doc.rows), checked=ledgerDocument(text);
    if (!checked) throw new Error("阅读记录数据无效，未改动原件");
    this.writing.add(ledgerPath);
    try {
      await this.writeVerified(ledgerPath,file,file ? original : null,text);
      this.replace(checked.rows,true,false);
      return checked.rows;
    } finally { this.writing.delete(ledgerPath); }
  }
}
