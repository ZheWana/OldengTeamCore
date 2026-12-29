import { parseYaml } from "obsidian";
import { linkPath, parseBookCard } from "./book-index";
import { mergeProgress, type ReadingProgress } from "./reading-state";
import { normalizeVaultPath } from "./vault";

type Fields = Record<string, unknown>;
export interface ReadingRecord { progress?: ReadingProgress; minutes: number }
const frontmatter = /^(\uFEFF?---(\r?\n))((?:[^\n]*\n)*?)---[ \t]*(?:\r?\n|$)/;
export const readingKeys = ["reading_progress", "reading_position", "reading_count", "reading_updated", "reading_minutes"];

function parseFields(yaml: string): Fields | undefined {
  try {
    const fields: unknown = parseYaml(yaml);
    if (fields && typeof fields === "object" && !Array.isArray(fields)) return fields as Fields;
  } catch { /* Invalid YAML must not be rewritten. */ }
  return;
}

// Public preflight, outgoing Git history and chunked uploads must also catch
// a copied block without frontmatter, even if its JSON or closing fence is lost.
const ledgerMarker = /team-core:reading-ledger|team-core-reading\b/i;

export function hasPersonalReading(text:string):boolean {
  if (ledgerMarker.test(text) || /\btype["']?\s*:\s*["']?reading-ledger\b/i.test(text)) return true;
  const yaml = frontmatter.exec(text)?.[3];
  if (!yaml || !/reading[_-]/.test(yaml)) return false;
  const fm = parseFields(yaml);
  return fm ? fm.type === "reading-record" || fm.type === "reading-ledger" || "reading_source" in fm || readingKeys.some(key => key in fm)
    : /reading_(?:progress|position|count|updated|source|minutes)\b|reading-record\b/.test(yaml);
}

export function isReadingNote(text:string):boolean {
  if (ledgerMarker.test(text)) return true;
  const yaml = frontmatter.exec(text)?.[3];
  if (!yaml) return false;
  const type = parseFields(yaml)?.type;
  return type === "book" || type === "book-annotation" || type === "reading-record" || hasPersonalReading(text);
}

export function readRecord(fm: Fields, pdf: boolean): ReadingRecord {
  const minutes = Number.isSafeInteger(fm.reading_minutes) && Number(fm.reading_minutes) >= 0 ? Number(fm.reading_minutes) : 0;
  const { reading_progress: ratio, reading_position: pos, reading_count: count, reading_updated: updatedAt } = fm;
  if (typeof ratio !== "number" || !(ratio >= 0 && ratio <= 1) || typeof pos !== "number" || !Number.isSafeInteger(pos) || pos < 0 ||
      typeof updatedAt !== "number" || !Number.isSafeInteger(updatedAt) || updatedAt < 0 ||
      (count !== undefined && (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1))) return { minutes };
  if (pdf) return count && pos >= 1 && pos <= count ? { minutes, progress: { pageCount:count, page:pos, ratio, updatedAt } } : { minutes };
  return count && pos >= count ? { minutes } : { minutes, progress: { spineIndex:pos, spineCount:count, ratio, updatedAt } };
}

export function latestPosition(a?: ReadingProgress, b?: ReadingProgress): ReadingProgress | undefined {
  if (!a || !b) return a ?? b;
  if ((a.page === undefined) !== (b.page === undefined)) {
    if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? a : b;
    return a.page === undefined ? b : a;
  }
  const key = a.page === undefined ? "book.epub" : "book.pdf";
  return mergeProgress({readingProgress:{[key]:a}}, {readingProgress:{[key]:b}}).readingProgress?.[key];
}

// Only replace the plugin's scalar lines. Re-serializing all YAML would change
// quotes, folded descriptions, dates and links even on a single page turn.
export function readingDocument(text: string, resolvedSource?: string) {
  const match = frontmatter.exec(text);
  if (!match) return;
  const fm = parseFields(match[3]);
  if (fm?.type !== "book" && fm?.type !== "reading-record") return;
  const source = fm.type === "book" ? fm.ebook : fm.reading_source;
  const binding = resolvedSource ?? (fm.type === "book" && typeof source === "string" ? linkPath(source.trim()) : source);
  const record = readRecord(fm, typeof binding === "string" && /\.pdf$/i.test(binding.trim()));
  const lines = match[3].split(match[2]);
  for (const key of readingKeys) {
    const fields = lines.filter(line => line.startsWith(`${key}:`));
    if (!(key in fm)) {
      if (fields.length) return; // Continuation of a quoted YAML scalar.
      continue;
    }
    if (typeof fm[key] !== "number" || !Number.isFinite(fm[key]) || fields.length !== 1 || !/^[\w]+:\s*[\d.eE+-]+\s*$/.test(fields[0])) return;
    if (key === "reading_minutes" ? fm[key] !== record.minutes : !record.progress) return;
  }
  const [ ,header,eol ] = match;
  const rest = text.slice(header.length + match[3].length);
  const yaml = lines.filter(line => !readingKeys.some(key => line.startsWith(`${key}:`))).join(match[2]);
  const plain = match[1] + yaml + rest;
  function render({progress:p, minutes}: ReadingRecord) {
    const count = p?.page === undefined ? p?.spineCount : p.pageCount;
    const fields = p ? [ `reading_progress: ${p.ratio}`, `reading_position: ${p.page ?? p.spineIndex}`,
      ...(count ? [`reading_count: ${count}`] : []), `reading_updated: ${p.updatedAt}` ] : [];
    if (minutes) fields.push(`reading_minutes: ${minutes}`);
    return header + yaml + (fields.length ? fields.join(eol) + eol : "") + rest;
  }
  return {fm, source, record, plain, render, body:rest, yaml, metadata:Object.fromEntries(Object.entries(fm).filter(([key])=>!readingKeys.includes(key)))};
}

/** Book bindings use vault paths even for a nested card. Preserve quotes, comments and link suffixes. */
export function rewriteEbookBinding(text:string, path:string, renames:ReadonlyMap<string,string>, resolve:(target:string, source:string)=>string | undefined) {
  const doc = readingDocument(text);
  const old = doc && parseBookCard(path,doc.fm,resolve)?.ebook;
  const next = old && renames.get(old);
  if (!doc || !next || typeof doc.source !== "string") return text;
  const raw = doc.source.replace(/^!?\[\[/,"").split(/[|#\]]/,1)[0].trim();
  const head = text.slice(0,text.length-doc.body.length);
  const updated = head.replace(/^(?:ebook|"ebook"|'ebook')[ \t]*:[^\r\n]*/m, line => line.replace(raw, () => next)) + doc.body;
  if (parseBookCard(path,readingDocument(updated)?.fm)?.ebook !== next) throw new Error(`无法安全更新电子书绑定：${path}`);
  return updated;
}

export function readingOnlyChange(base: string, next: string): boolean {
  const before = ledgerDocument(base), after = ledgerDocument(next);
  if (before || after) return !!before && !!after && before.outside === after.outside && base !== next;
  const a = readingDocument(base), b = readingDocument(next);
  if (!a || !b || a.body !== b.body || JSON.stringify(a.record) === JSON.stringify(b.record)) return false;
  // Earlier releases used processFrontMatter, which also stripped YAML quotes.
  // Require equivalent values *and* unchanged raw text apart from quotes.
  return a.plain === b.plain || (a.yaml.replace(/"/g,"") === b.yaml.replace(/"/g,"") &&
    JSON.stringify(a.metadata) === JSON.stringify(b.metadata));
}

export function mergeReading(base: string, ours: string, theirs: string): string | undefined {
  if (ledgerMarker.test(ours) || ledgerMarker.test(theirs)) return mergeLedger(base,ours,theirs);
  const a = readingDocument(base), b = readingDocument(ours), c = readingDocument(theirs);
  if (!b || !c || !b.source || b.source !== c.source || (a && a.source !== b.source)) return;
  const target = b.plain === c.plain || a?.plain === c.plain ? b : a?.plain === b.plain ? c : undefined;
  if (!target) return;
  // A retry after an index CAS must not count the same interval twice.
  const minutes = Math.max(b.record.minutes, c.record.minutes);
  const progress = latestPosition(b.record.progress, c.record.progress);
  return target.render({minutes, progress});
}

export const ledgerName = "阅读记录.md";
export const ledgerPath = `私人笔记/${ledgerName}`;
export const ledgerLanguage = "team-core-reading";
const fence = "```" + ledgerLanguage;
const ledgerStart = "<!-- team-core:reading-ledger-start -->";
const ledgerData = "<!-- team-core:reading-ledger-data:v1";
const ledgerEnd = "<!-- team-core:reading-ledger-end -->";
export interface LedgerRow extends ReadingRecord { card?: string; title?: string }
export type Ledger = Map<string,LedgerRow>;

export function ebookKey(path:string):string | undefined {
  if (/^[\\/]|[:\r\n\0]|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(path) || !/\.(pdf|epub)$/i.test(path)) return;
  return normalizeVaultPath(path);
}

function parseRow(key:string, value:unknown):LedgerRow | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const row = value as Fields;
  const { minutes, card, title } = row;
  if (typeof minutes !== "number" || !Number.isSafeInteger(minutes) || minutes < 0) return;
  if (card !== undefined && (typeof card !== "string" || !/\.md$/i.test(card) || normalizeVaultPath(card)!==card || /[:\r\n\0]/.test(card))) return;
  if (title !== undefined && typeof title !== "string") return;
  const pdf = /\.pdf$/i.test(key);
  const fields = pdf ? ["page","pageCount"] : ["spineIndex","spineCount"];
  const position = Object.keys(row).filter(k=>!["minutes","card","title"].includes(k));
  if (position.some(k=>![...fields,"ratio","updatedAt"].includes(k))) return;
  const {progress} = readRecord({reading_progress:row.ratio,reading_updated:row.updatedAt,
    reading_position:row[fields[0]],reading_count:row[fields[1]]},pdf);
  if (position.length && (!progress || progress.updatedAt > 8640000000000000)) return;
  return {minutes,progress,card,title};
}

export function combineRows(a:LedgerRow|undefined, b:LedgerRow): LedgerRow {
  return {progress:latestPosition(a?.progress,b.progress),minutes:Math.max(a?.minutes ?? 0,b.minutes),
    card:b.card ?? a?.card,title:b.card ? b.title : a?.title};
}

function renderLedger(rows:Ledger,eol:string):string {
  const ordered = [...rows].sort(([x,a],[y,b])=> (b.progress?.updatedAt ?? -1)-(a.progress?.updatedAt ?? -1) || (x<y?-1:1));
  const data:Fields = {};
  for (const [key,{progress,minutes,card,title}] of ordered) data[key] = {...progress,minutes,card,title};
  const json = JSON.stringify(data).replace(/</g,"\\u003c").replace(/`/g,"\\u0060").replace(/\[/g,"\\u005b");
  return [fence,json,"```"].join(eol);
}

export const emptyLedger = `---\ntype: reading-ledger\n---\n\n${renderLedger(new Map(),"\n")}\n`;

export function parseLedger(payload:string):Ledger|undefined {
  const rows:Ledger = new Map();
  try {
    const raw:unknown = JSON.parse(payload);
    if (!raw || typeof raw!=="object" || Array.isArray(raw)) return;
    for (const [path,value] of Object.entries(raw)) {
      const key = ebookKey(path), row = key && parseRow(key,value);
      if (!key || !row || rows.has(key)) return;
      rows.set(key,row);
    }
  } catch { return; }
  return rows;
}

function ledgerBlock(text:string) {
  const openings = /^[ \t]*(?:`{3,}|~{3,})[ \t]*team-core-reading\b[^\r\n]*/gim;
  const first = openings.exec(text);
  if (first) {
    if (openings.test(text) || first[0].trimEnd() !== fence || [ledgerStart,ledgerData,ledgerEnd].some(m=>text.includes(m))) return;
    const start = first.index, data = start + first[0].length;
    const close = /^```[ \t]*$/gm;
    close.lastIndex = data;
    const end = close.exec(text);
    if (!end) return;
    return {start, payload:text.slice(data,end.index), after:close.lastIndex};
  }
  const start = text.indexOf(ledgerStart), data = text.indexOf(ledgerData), end = text.indexOf(ledgerEnd);
  if (start<0 || data<=start || end<=data || text.lastIndexOf(ledgerStart)!==start || text.lastIndexOf(ledgerData)!==data || text.lastIndexOf(ledgerEnd)!==end) return;
  const payload = text.slice(data+ledgerData.length,end).trim();
  if (!payload.endsWith("-->")) return;
  return {start, payload:payload.slice(0,-3), after:end+ledgerEnd.length};
}

export function ledgerDocument(text:string) {
  const header = frontmatter.exec(text);
  if (!header || parseFields(header[3])?.type!=="reading-ledger") return;
  const block = ledgerBlock(text);
  if (!block || block.start<header[0].length) return;
  const rows = parseLedger(block.payload);
  if (!rows) return;
  // Use the same placeholder across versions so a format upgrade alone is
  // never mistaken for an edit to the surrounding handwritten Markdown.
  const prefix = text.slice(0,block.start), suffix = text.slice(block.after);
  return {rows,outside:prefix+ledgerStart+suffix,render:(next:Ledger)=>prefix+renderLedger(next,header[2])+suffix};
}

function mergeLedger(base:string,ours:string,theirs:string):string|undefined {
  const a=ledgerDocument(base), b=ledgerDocument(ours), c=ledgerDocument(theirs);
  if ((base && !a) || !b || !c) return;
  const target = b.outside===c.outside || a?.outside===c.outside ? b : a?.outside===b.outside ? c : undefined;
  if (!target) return;
  const rows:Ledger = new Map();
  const link = (r?:LedgerRow)=>JSON.stringify([r?.card,r?.title]);
  for (const key of new Set([...b.rows.keys(),...c.rows.keys()])) {
    const old=a?.rows.get(key), left=b.rows.get(key), right=c.rows.get(key);
    if (!left || !right) {
      const live=(left ?? right)!;
      if (!old || live.minutes>old.minutes || (live.progress?.updatedAt ?? -1)>(old.progress?.updatedAt ?? -1) ||
        (live.progress && live.progress.updatedAt===old.progress?.updatedAt && JSON.stringify(live.progress)!==JSON.stringify(old.progress))) rows.set(key,live);
      continue;
    }
    const label = link(left)===link(old) ? right : link(right)===link(old) ? left : link(left)>link(right) ? left : right;
    rows.set(key,{...combineRows(left,right),card:label.card,title:label.title});
  }
  return target.render(rows);
}
