import { requestUrl } from "obsidian";
import { bookQueries, cleanEbookFilename, extractEdition, stripEdition } from "./book-title";

interface Match {
  title: string;
  authors: string[];
  categories: string[];
  sourceUrl: string;
  coverUrl?: string;
  isbn?:string;
  rating?:string;
  publisher?:string;
  pubdate?:string;
  pages?:string;
  summary?:string;
}

type ResponseData = { status: number; json: unknown; text?:string; headers: Record<string, string>; arrayBuffer: ArrayBuffer };
type FetchBook = (url: string) => Promise<ResponseData>;

function text(value: unknown): string { return typeof value === "string" ? value.trim() : ""; }
function strings(value: unknown): string[] {
  return [...new Set((Array.isArray(value) ? value : [value]).map(text).filter(Boolean))];
}
function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(v => v && typeof v === "object") as Record<string, unknown>[] : [];
}
function normalized(title: string): string { return title.toLowerCase().replace(/[《》\s]/g, ""); }
function coreNormalized(title: string): string {
  const cleaned = stripEdition(cleanEbookFilename(title).title).split(/[:：—]|\s+-\s+|[（(]/)[0] ?? "";
  return normalized(cleaned).replace(/[·•.,，。!！?？\-_/\\]/g, "");
}
function titleScore(candidateTitle: string, targetTitle: string, preferredEdition = ""): number {
  const candFull = normalized(candidateTitle), targFull = normalized(targetTitle);
  if (!candFull || !targFull) return 0;
  let score = 0;
  if (candFull === targFull) score = 4;
  else {
    const candCore = coreNormalized(candidateTitle), targCore = coreNormalized(targetTitle);
    if (!candCore || !targCore) return 0;
    if (candCore === targCore) score = 3;
    else {
      const shorter = Math.min(candCore.length, targCore.length);
      const longer = Math.max(candCore.length, targCore.length);
      if (shorter >= 2 && shorter / longer >= 0.45) {
        if (candCore.startsWith(targCore) || targCore.startsWith(candCore)) score = 2;
        else if (candCore.includes(targCore) || targCore.includes(candCore)) score = 1;
      }
    }
  }
  if (score > 0 && preferredEdition) {
    const candEd = extractEdition(candidateTitle);
    if (candEd && candEd === preferredEdition) score += 0.5;
  }
  return score;
}
function bestMatch(matches: Match[], targetTitle: string, preferredEdition = ""): Match | undefined {
  let best: Match | undefined;
  let bestScore = 0;
  for (const m of matches) {
    const score = titleScore(m.title, targetTitle, preferredEdition);
    if (score > bestScore) { best = m; bestScore = score; }
  }
  return best;
}
function identifier(value:string):string {return value.replace(/[\s-]/g,"").toUpperCase();}
function scalar(value:unknown):string { return typeof value==="number" ? String(value) : text(value); }
function doubanCover(url:string):string|undefined {
  return /^https:\/\/(?:[a-z0-9-]+\.)*(?:doubanio|douban)\.com\//i.test(url)?url:undefined;
}

function details(book:Match,html:string):void {
  const doc=new DOMParser().parseFromString(html,"text/html");
  const meta=(key:string)=>doc.querySelector(`meta[property="${key}"]`)?.getAttribute("content")?.trim();
  const info=doc.querySelector("#info");
  info?.querySelectorAll("br").forEach(el=>el.replaceWith("\u001e"));
  const rows=new Map<string,string>();
  for (const row of (info?.textContent ?? "").split("\u001e")) {
    const m=/^\s*(作者|出版社|出版年|出版日期|ISBN|页数|分类)\s*[:：](.+)/i.exec(row.replace(/\s+/g," "));
    if (m) rows.set(m[1].toUpperCase(),m[2].trim());
  }
  const authors=rows.get("作者") || meta("book:author");
  if (authors) book.authors=authors.split(/\s*\/\s*|、/).filter(Boolean);
  const categories=Array.from(doc.querySelectorAll("#db-tags-section a.tag,.subject-tags a.tag"),el=>el.textContent?.trim()).filter((s):s is string=>!!s);
  if (categories.length) book.categories=categories.slice(0,6);
  else if (rows.has("分类")) book.categories=rows.get("分类")?.split(/[,，、/]/) ?? [];
  book.isbn=rows.get("ISBN") || meta("book:isbn") || book.isbn;
  book.publisher=rows.get("出版社") || meta("book:publisher");
  book.pubdate=rows.get("出版年") || rows.get("出版日期");
  book.pages=rows.get("页数");
  const score=doc.querySelector('.rating_num,[property="v:average"]')?.textContent?.trim();
  if (Number(score)>0 && Number(score)<=10) book.rating=score;
  const summary=doc.querySelector("#link-report .all .intro") ?? doc.querySelector("#link-report .intro,.related_info .intro");
  book.summary=summary?.textContent?.trim() || meta("og:description");
  book.coverUrl=doubanCover(meta("og:image") || doc.querySelector("#mainpic img")?.getAttribute("src") || "") || book.coverUrl;
}

function douban(data: unknown): Match[] {
  const matches: Match[] = [];
  for (const item of records(data)) {
    const title = text(item.title);
    const id = /^https?:\/\/book\.douban\.com\/subject\/(\d+)/.exec(text(item.url))?.[1] ??
      (typeof item.id === "number" ? String(item.id) : text(item.id));
    if (!title || !/^\d+$/.test(id) || (item.type && item.type !== "b" && item.type !== "book")) continue;
    const image = text(item.pic) || text(item.cover_url);
    const authors = strings(item.author_name ?? item.author ?? item.authors).flatMap(s => s.split(/\s*\/\s*|、/)).filter(Boolean);
    matches.push({ title, authors, categories: strings(item.tags ?? item.category), sourceUrl: `https://book.douban.com/subject/${id}/`,
      isbn:text(item.isbn),coverUrl:doubanCover(image) });
  }
  return matches;
}

function openLibrary(data: unknown): Match[] {
  const matches: Match[] = [];
  for (const item of records((data as { docs?: unknown } | null)?.docs)) {
    const title = text(item.title), key = text(item.key);
    if (!title || !/^\/works\/OL\d+W$/.test(key)) continue;
    const id = item.cover_i;
    matches.push({ title, authors: strings(item.author_name), categories: strings(item.subject).slice(0, 5),
      publisher:strings(item.publisher)[0],isbn:strings(item.isbn)[0],pubdate:scalar(item.first_publish_year),pages:scalar(item.number_of_pages_median),summary:strings(item.first_sentence)[0],
      sourceUrl: `https://openlibrary.org${key}`, coverUrl: typeof id === "number" && Number.isSafeInteger(id) && id > 0
        ? `https://covers.openlibrary.org/b/id/${id}-L.jpg?default=false` : undefined });
  }
  return matches;
}

function google(data:unknown):Match[] {
  const results:Match[]=[];
  for (const item of records((data as {items?:unknown}|null)?.items)) {
    const info=item.volumeInfo as Record<string,unknown>|undefined;
    const id=text(item.id);
    if (!info || !text(info.title) || !/^[\w-]+$/.test(id)) continue;
    const image=text((info.imageLinks as {thumbnail?:unknown}|null)?.thumbnail).replace(/^http:/,"https:");
    results.push({title:text(info.title),authors:strings(info.authors),categories:strings(info.categories),
      isbn:text(records(info.industryIdentifiers).find(i=>i.type==="ISBN_13" || i.type==="ISBN_10")?.identifier),
      publisher:text(info.publisher),pubdate:text(info.publishedDate),pages:scalar(info.pageCount),summary:text(info.description),
      sourceUrl:`https://books.google.com/books?id=${id}`,coverUrl:/^https:\/\/(?:books\.google\.com|books\.googleusercontent\.com)\//.test(image)?image:undefined});
  }
  return results;
}

export class BookLookup {
  constructor(private request: FetchBook = url => requestUrl({ url, throw: false })) {}

  private async get(url: string): Promise<ResponseData> {
    let timer: number | undefined;
    try {
      const response = await Promise.race([this.request(url), new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new Error("查询超时")), 8000);
      })]);
      if (response.status !== 200) throw new Error("无法读取书目");
      return response;
    } finally { window.clearTimeout(timer); }
  }

  private async cover(url: string): Promise<File | undefined> {
    const response = await this.get(url);
    const type = (response.headers["content-type"] ?? response.headers["Content-Type"] ?? "").split(";")[0].trim().toLowerCase();
    if (!/^image\/(jpeg|webp|png|gif)$/.test(type) || !response.arrayBuffer.byteLength || response.arrayBuffer.byteLength > 8 * 1024 * 1024) return;
    return new File([response.arrayBuffer], `cover.${type.slice(6).replace("jpeg", "jpg")}`, { type });
  }

  async find(query: string, wantCover: boolean, isbnValue=""): Promise<Match & { cover?: File }> {
    const queries = bookQueries(query, isbnValue);
    const preferredEdition = extractEdition(query);
    if (!queries.length) throw new Error("请先填写书名或 ISBN");
    let book: Match | undefined;
    let cover: File | undefined;
    const attempted = new Map<string,Match>();
    for (const q of queries) {
    const digits = identifier(q);
    const isbn = /^(?:\d{9}[\dXx]|\d{13})$/.test(digits);
    const encoded = encodeURIComponent(isbn ? digits : q);
    const providers = [
      { url: `https://book.douban.com/j/subject_suggest?q=${encoded}`, parse: douban },
      { url: `https://openlibrary.org/search.json?${isbn ? "isbn" : "title"}=${encoded}&fields=key,title,author_name,subject,cover_i,isbn,publisher,first_publish_year,number_of_pages_median,first_sentence&limit=5`, parse: openLibrary },
      { url: `https://www.googleapis.com/books/v1/volumes?q=${isbn?"isbn":"intitle"}:${encoded}&maxResults=5`, parse:google }
    ];
    for (const provider of providers) {
      try {
        const matches = provider.parse((await this.get(provider.url)).json);
        const matched = bestMatch(matches, book?.title ?? q, preferredEdition);
        const candidate = isbn ? matches.find(m=>m.isbn && identifier(m.isbn)===digits) ?? matched ?? (!book ? matches[0] : undefined) : matched;
        const result = candidate && (attempted.get(candidate.sourceUrl) ?? candidate);
        if (!result) continue;
        if (provider.parse===douban && !attempted.has(result.sourceUrl)) {
          attempted.set(result.sourceUrl,result);
          try {details(result,(await this.get(result.sourceUrl)).text ?? "");} catch { /* Keep suggestion fields. */ }
        }
        // A fuzzy Douban suggestion is not proof of an ISBN match. Validate the
        // detail page before merging it, even if the title is queried again.
        const wanted = isbn ? digits : identifier(book?.isbn || isbnValue);
        if (result.isbn && /^(?:\d{9}[\dX]|\d{13})$/.test(wanted) && identifier(result.isbn)!==wanted) continue;
        if (isbn && provider.parse===douban && !result.isbn) continue;
        if (isbn) result.isbn=digits;
        book ??= result;
        for (const field of ["isbn","rating","publisher","pubdate","pages","summary"] as const) book[field] ||= result[field];
        if (result.rating) book.sourceUrl=result.sourceUrl;
        if (!book.authors.length) book.authors = result.authors;
        if (!book.categories.length) book.categories = result.categories;
        if (wantCover && !cover && result.coverUrl) cover = await this.cover(result.coverUrl);
        if (book.authors.length && book.categories.length && book.publisher && book.pages && book.summary && book.isbn && book.pubdate && book.rating && (!wantCover || cover)) return {...book,cover};
      } catch { /* A blocked provider or cover must not discard the other fields. */ }
    }
    if (book && (!isbn || book.rating)) break;
    }
    if (!book) throw new Error("未查到书目，请检查网络或换用书名、ISBN 重试，也可手动填写");
    return { ...book, cover };
  }
}
