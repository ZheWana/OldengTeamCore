import { inflateSync } from "fflate/browser";
import { capacitorFile } from "./capacitor-resource";
import { cleanEbookFilename } from "./book-title";
import { pdfMetadata } from "./pdf-reader";
import { parseEpubXml } from "./epub-xml";
import { epubImage, staticSvg } from "./epub-image";

const MiB = 1024 * 1024;
const decoder = new TextDecoder();
export interface EpubSource {
  size: number;
  read(start: number, length: number): Promise<Uint8Array>;
}

/** Prefer ranges. Some app:// handlers only return 200; keep that compressed
 * response in browser-managed Blob storage and slice it instead of copying it into JS. */
export function epubSource(size: number, resource: string | (() => string), readBinary: () => Promise<ArrayBuffer>): EpubSource {
  let small: Promise<ArrayBuffer> | undefined;
  let archive: Blob | undefined;
  let local: Promise<Blob | undefined> | undefined;
  return { size, async read(start, length) {
    if (size <= 8 * MiB) {
      small ??= readBinary();
      // PDF.js transfers ownership to its worker. Never detach the cached bytes.
      return new Uint8Array(await small, start, length).slice();
    }
    if (archive) return new Uint8Array(await archive.slice(start, start + length).arrayBuffer());
    const end = start + length - 1;
    const url = typeof resource === "string" ? resource : resource();
    local ??= capacitorFile(url, size);
    const file = await local;
    if (file) return new Uint8Array(await file.slice(start, start + length).arrayBuffer());
    const response = await window.fetch(url, { headers: { Range: `bytes=${start}-${end}` }, cache: "no-store" });
    if (response.status === 200) {
      const blob = await response.blob();
      // Obsidian 1.15.1 desktop returns exactly the requested app:// slice
      // with status 200 and no Content-Range. ZIP signatures and CRCs still apply.
      if (blob.size === length) return new Uint8Array(await blob.arrayBuffer());
      if (blob.size !== size) throw new Error("电子书读取不完整");
      archive = blob;
      return new Uint8Array(await blob.slice(start, end + 1).arrayBuffer());
    }
    if (response.status !== 206 || response.headers.get("content-range") !== `bytes ${start}-${end}/${size}`) {
      await response.body?.cancel();
      throw new Error("当前设备无法分片读取大型电子书");
    }
    const data = await response.arrayBuffer();
    if (data.byteLength !== length) throw new Error("电子书读取不完整");
    return new Uint8Array(data);
  } };
}

type Entry = { offset: number; method: number; packed: number; size: number; crc: number };
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let i = 0; i < 8; i++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});

function checksum(bytes: Uint8Array): number {
  let crc = -1;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
  return ~crc >>> 0;
}

/** Index the ZIP directory once; never inflate unrelated spine entries. */
class Archive {
  private entries = new Map<string, Entry>();
  constructor(private source: EpubSource) {}

  private async range(start: number, length: number): Promise<DataView> {
    if (start < 0 || length < 1 || start + length > this.source.size) throw new Error("电子书数据越界");
    const bytes = await this.source.read(start, length);
    if (bytes.length !== length) throw new Error("电子书读取不完整");
    return new DataView(bytes.buffer, bytes.byteOffset, length);
  }

  async index(): Promise<void> {
    const { size } = this.source;
    const length = Math.min(size, 65535 + 22);
    const tail = await this.range(size - length, length);
    let end = length - 22;
    while (end >= 0 && (tail.getUint32(end, true) !== 0x06054b50 || end + 22 + tail.getUint16(end + 20, true) !== length)) end--;
    if (end < 0) throw new Error("无效的 EPUB 压缩包");
    const count = tail.getUint16(end + 10, true);
    const dirSize = tail.getUint32(end + 12, true);
    if (tail.getUint32(end + 4, true) || count === 65535 || dirSize > 8 * MiB) throw new Error("不支持分卷或超大电子书目录");
    const directory = await this.range(tail.getUint32(end + 16, true), dirSize);
    let pos = 0;
    for (let i = 0; i < count; i++) {
      if (pos + 46 > dirSize || directory.getUint32(pos, true) !== 0x02014b50) throw new Error("EPUB 目录损坏");
      const get = (offset: number) => directory.getUint16(pos + offset, true);
      const nameLength = get(28);
      const next = pos + 46 + nameLength + get(30) + get(32);
      if (next > dirSize || (get(8) & 1)) throw new Error("电子书已加密或目录损坏");
      const name = decoder.decode(new Uint8Array(directory.buffer, directory.byteOffset + pos + 46, nameLength));
      if (this.entries.has(name)) throw new Error("电子书条目重复");
      this.entries.set(name, { method: get(10), crc: directory.getUint32(pos + 16, true), packed: directory.getUint32(pos + 20, true),
        size: directory.getUint32(pos + 24, true), offset: directory.getUint32(pos + 42, true) });
      pos = next;
    }
  }

  sizeOf(path: string): number | undefined { return this.entries.get(path)?.size; }

  async extract(path: string, limit = 4 * MiB): Promise<Uint8Array<ArrayBuffer>> {
    const entry = this.entries.get(path);
    if (!entry) throw new Error(`电子书缺少文件：${path}`);
    if (!entry.size || entry.size > limit || entry.packed > limit + MiB) throw new Error(`电子书条目为空或过大：${path}`);
    const header = await this.range(entry.offset, 30);
    if (header.getUint32(0, true) !== 0x04034b50 || ![0, 8].includes(entry.method) || header.getUint16(8, true) !== entry.method) {
      throw new Error(`不支持的电子书压缩格式：${path}`);
    }
    const start = entry.offset + 30 + header.getUint16(26, true) + header.getUint16(28, true);
    const data = await this.range(start, entry.packed);
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const result = entry.method === 0 ? bytes.slice() : inflateSync(bytes, { out: new Uint8Array(entry.size + 1) });
    if (result.length !== entry.size || checksum(result) !== entry.crc) throw new Error(`电子书条目校验失败：${path}`);
    return result;
  }

  async xml(path: string): Promise<Document> {
    return parseEpubXml(decoder.decode(await this.extract(path)), path);
  }
}

export interface ReadingTarget { spineIndex: number; anchor?: string }
export interface TocEntry extends ReadingTarget { label: string; children: TocEntry[] }
export interface ReadingRange { spineIndex: number; start: number; end: number }

function ref(base: string, href: string | null): { path: string; anchor?: string } | undefined {
  if (!href?.trim()) return;
  const [raw, fragment] = href.trim().split("#", 2);
  try {
    const path = decodeURIComponent(raw.split("?", 1)[0]);
    if (/[:\\]/.test(path) || path.startsWith("/") || Array.from(path).some(ch => ch.charCodeAt(0) < 32)) return;
    const parts = base.split("/");
    if (path) {
      parts.pop();
      for (const part of path.split("/")) {
        if (part === "..") { if (!parts.length) return; parts.pop(); }
        else if (part && part !== ".") parts.push(part);
      }
    }
    return { path: parts.join("/"), anchor: fragment ? decodeURIComponent(fragment) : undefined };
  } catch { return; }
}

function named(parent: Document | Element, name: string): Element[] {
  return Array.from(parent.querySelectorAll("*")).filter(el => el.localName.split(":").pop() === name);
}

const allowed = new Set("p div article aside section header footer main h1 h2 h3 h4 h5 h6 span em strong b i u s del ins sub sup small mark ruby rt rp blockquote q cite pre code kbd samp ol ul li dl dt dd br hr wbr table thead tbody tfoot th tr td caption figure figcaption img a abbr time address bdi bdo".split(" "));
const ignored = new Set("script iframe frame style link meta base object embed audio video form input button textarea select template noscript canvas math".split(" "));
const imageTypes = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);

function unavailable(image: HTMLImageElement): void {
  image.onerror = null;
  image.removeAttribute("src");
  image.alt = image.alt ? `［图片不可用：${image.alt}］` : "［图片不可用］";
}

export class EpubChapter {
  readonly anchors = new Map<string, HTMLElement>();
  readonly links = new WeakMap<HTMLElement, ReadingTarget>();
  private urls = new Set<string>();
  private disposed = false;
  private images: { element: HTMLImageElement; source: string | Element }[] = [];
  readonly root: HTMLElement;

  constructor(readonly spineIndex: number, doc: Document, body: Element, path: string,
    private book: EpubBook) {
    // This parser also operates on detached, standard DOM documents outside Obsidian.
    const elementFor = (tag: string): HTMLElement => doc.createElementNS("http://www.w3.org/1999/xhtml", tag);
    this.root = elementFor("article");
    const copy = (node: Node, parent: HTMLElement, depth: number) => {
      if (depth > 128) return;
      if (node.nodeType === 3 || node.nodeType === 4) { parent.appendChild(doc.createTextNode(node.textContent ?? "")); return; }
      if (node.nodeType !== 1) return;
      const source = node as Element;
      const tag = source.localName.toLowerCase().split(":").pop() ?? "";
      if (ignored.has(tag)) return;
      // SVG wrappers around an archive image still use the normal bitmap path.
      if (tag === "img" || tag === "image" || (tag === "svg" && !source.getElementsByTagNameNS("*", "image").length)) {
        const image = tag === "svg" ? source : book.imagePath(path, source.getAttribute("src") ?? source.getAttribute("href") ?? source.getAttribute("xlink:href"));
        const element = elementFor("img") as HTMLImageElement;
        element.alt = source.getAttribute("alt") ?? "";
        if (image) this.images.push({ element, source: image });
        else unavailable(element);
        parent.appendChild(element);
        return;
      }
      // Build fresh elements. No imported nodes, classes, event handlers or arbitrary CSS.
      const el = elementFor(allowed.has(tag) ? tag : "span");
      const anchor = source.getAttribute("id") ?? source.getAttribute("name");
      if (anchor) this.anchors.set(anchor, el);
      if (tag === "a") {
        const target = book.target(path, source.getAttribute("href"));
        if (target) { this.links.set(el, target); el.setAttribute("href", "#"); }
      }
      const align = /(?:^|;)\s*text-align\s*:\s*(center|right|left|justify)\s*(?:;|$)/i.exec(source.getAttribute("style") ?? "");
      if (align) el.classList.add(`tc-epub-align-${align[1].toLowerCase()}`);
      const dir = source.getAttribute("dir");
      if (dir === "rtl" || dir === "ltr") el.dir = dir;
      parent.appendChild(el);
      for (const child of Array.from(node.childNodes)) copy(child, el, depth + 1);
    };
    for (const child of Array.from(body.childNodes)) copy(child, this.root, 0);
  }

  async loadImages(): Promise<void> {
    let remaining = 32 * MiB;
    const viewport=this.root.parentElement?.getBoundingClientRect();
    const groups=new Map<string | Element,{distance:number;elements:HTMLImageElement[]}>();
    for (const {element,source} of this.images) {
      const rect=viewport && element.getBoundingClientRect();
      const distance=viewport && rect ? Math.max(0,rect.left-viewport.right,viewport.left-rect.right,rect.top-viewport.bottom,viewport.top-rect.bottom) : 0;
      const group=groups.get(source) ?? {distance,elements:[]};
      group.distance=Math.min(group.distance,distance);
      group.elements.push(element);
      groups.set(source,group);
    }
    this.images = [];
    const queue=[...groups].sort((a,b)=>a[1].distance-b[1].distance);
    let index=0;
    const worker=async()=>{
      while (!this.disposed && index<queue.length) {
        const [source,{elements}]=queue[index++];
        try {
          let blob: Blob;
          if (typeof source === "string") {
            const size = this.book.imageSize(source);
            // Reserve before awaiting extraction so workers share a single budget.
            if (!size || size > Math.min(remaining, 12 * MiB)) throw new Error("图片缺失或过大");
            remaining -= size;
            try { blob = await this.book.image(source, size); }
            finally { remaining += size; }
          } else blob = staticSvg(source);
          if (this.disposed) return;
          if (blob.size > Math.min(remaining, 12 * MiB)) throw new Error("图片过大");
          remaining -= blob.size;
          const url = URL.createObjectURL(blob);
          this.urls.add(url);
          for (const element of elements) {
            element.onerror = () => { if (!this.disposed) unavailable(element); };
            element.src=url;
          }
        } catch { if (!this.disposed) elements.forEach(unavailable); }
      }
    };
    await Promise.all(Array.from({length:Math.min(4,queue.length)},worker));
  }

  /** Text offsets are UTF-16 positions in this chapter, independent of layout. */
  locate(range: ReadingRange): Range | undefined {
    if (this.disposed || range.spineIndex !== this.spineIndex || !Number.isSafeInteger(range.start) ||
      !Number.isSafeInteger(range.end) || range.start < 0 || range.end < range.start) return;
    const doc = this.root.ownerDocument;
    const walker = doc.createTreeWalker(this.root, 4);
    const result = doc.createRange();
    let offset = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const next = offset + (node.textContent?.length ?? 0);
      if (offset <= range.start && (range.start < next || range.start === range.end)) result.setStart(node, range.start - offset);
      if (range.end <= next) { result.setEnd(node, range.end - offset); return result; }
      offset = next;
    }
    return;
  }

  dispose(): void {
    this.disposed = true;
    for (const url of this.urls.values()) URL.revokeObjectURL(url);
    this.urls.clear();
    this.anchors.clear();
    this.images = [];
    this.root.remove();
  }
}

export class EpubBook {
  private lastChapter?:{path:string;xml:Document};
  readonly spine: string[] = [];
  toc: TocEntry[] = [];
  title = "";
  private constructor(private archive: Archive) {}

  static async open(source: EpubSource): Promise<EpubBook> {
    const archive = new Archive(source);
    await archive.index();
    const container = await archive.xml("META-INF/container.xml");
    const opf = ref("", named(container, "rootfile")[0]?.getAttribute("full-path"))?.path;
    if (!opf) throw new Error("电子书缺少 OPF 路径");
    const pkg = await archive.xml(opf);
    const book = new EpubBook(archive);
    book.title = named(pkg, "title")[0]?.textContent?.trim() ?? "";
    const items = new Map<string, string>();
    let nav: string | undefined, ncx: string | undefined;
    for (const item of named(pkg, "item")) {
      const path = ref(opf, item.getAttribute("href"))?.path;
      const id = item.getAttribute("id");
      if (!id || !path) continue;
      items.set(id, path);
      const mime = item.getAttribute("media-type") ?? "";
      if (item.getAttribute("properties")?.split(/\s+/).includes("nav")) nav = path;
      if (mime === "application/x-dtbncx+xml") ncx = path;
    }
    const spine = named(pkg, "spine")[0];
    if (!spine) throw new Error("电子书缺少阅读顺序");
    for (const item of named(spine, "itemref")) {
      const path = items.get(item.getAttribute("idref") ?? "");
      if (path) book.spine.push(path);
    }
    if (!book.spine.length) throw new Error("电子书没有可读章节");
    ncx = items.get(spine.getAttribute("toc") ?? "") ?? ncx;
    for (const path of [nav, ncx]) {
      if (!path || book.toc.length) continue;
      try { book.toc = book.navigation(await archive.xml(path), path, path === nav); }
      catch { /* A broken optional navigation file falls back to the spine. */ }
    }
    if (!book.toc.length) book.toc = book.spine.map((_, spineIndex) => ({ spineIndex, label: `第 ${spineIndex + 1} 章`, children: [] }));
    return book;
  }

  target(base: string, href: string | null): ReadingTarget | undefined {
    const dest = ref(base, href);
    if (!dest) return;
    const spineIndex = this.spine.indexOf(dest.path);
    return spineIndex < 0 ? undefined : { spineIndex, anchor: dest.anchor };
  }

  private navigation(doc: Document, path: string, nav: boolean): TocEntry[] {
    const navs = named(doc, "nav");
    const toc = navs.find(el => el.getAttribute("epub:type")?.split(/\s+/).includes("toc") || el.getAttribute("role") === "doc-toc") ?? navs[0];
    const root = nav ? toc && named(toc, "ol")[0] : named(doc, "navMap")[0];
    const walk = (parent: Element, depth: number): TocEntry[] => {
      const result: TocEntry[] = [];
      if (depth > 32) return result;
      for (const el of Array.from(parent.children)) {
        if (el.localName !== (nav ? "li" : "navPoint")) continue;
        const child = (name: string) => Array.from(el.children).find(node => node.localName === name);
        const label = nav ? child("a") ?? child("span") : child("navLabel");
        const nested = nav ? child("ol") : el;
        const children = nested ? walk(nested, depth + 1) : [];
        const dest = this.target(path, (nav ? label : child("content"))?.getAttribute(nav ? "href" : "src") ?? null) ?? children[0];
        if (dest) result.push({ spineIndex: dest.spineIndex, anchor: dest.anchor, label: label?.textContent?.trim() || `第 ${dest.spineIndex + 1} 章`, children });
      }
      return result;
    };
    return root ? walk(root, 0) : [];
  }

  imagePath(base: string, href: string | null): string | undefined {
    const raw = href?.trim().split(/[?#]/, 1)[0];
    if (!raw) return;
    const decoded = ref(base, raw)?.path;
    if (decoded && this.archive.sizeOf(decoded)) return decoded;
    // Some exporters store literal percent escapes in the ZIP filename.
    if (raw.includes("%")) {
      const literal = ref(base, raw.replace(/%/g, "%25"))?.path;
      if (literal && this.archive.sizeOf(literal)) return literal;
    }
    return decoded;
  }

  imageSize(path: string): number | undefined { return this.archive.sizeOf(path); }

  async image(path: string, limit: number): Promise<Blob> {
    return epubImage(await this.archive.extract(path, limit), path);
  }

  async chapter(spineIndex: number, doc: Document): Promise<EpubChapter> {
    const path = this.spine[spineIndex];
    if (!path) throw new Error("章节不存在");
    const xml = this.lastChapter?.path===path ? this.lastChapter.xml : await this.archive.xml(path);
    this.lastChapter={path,xml};
    const body = named(xml, "body")[0];
    if (!body) throw new Error("章节没有正文");
    return new EpubChapter(spineIndex, doc, body, path, this);
  }
}

export interface ExtractedEbookMetadata {
  isbn?: string;
  title: string;
  authors: string[];
  categories: string[];
  coverFile?: File;
  pages?: string;
  summary?: string;
  publisher?: string;
  pubdate?: string;
  warning?: string;
}

function coverExtensionForMime(mime: string): string {
  if (mime === "image/png") return "png";
  if (mime === "image/webp") return "webp";
  if (mime === "image/gif") return "gif";
  if (mime === "image/avif") return "avif";
  return "jpg";
}

/**
 * Fast, pure-Web metadata + cover extraction directly from a user-selected EPUB/PDF File.
 * Uses File.slice() random access so even 50MB EPUBs parse in <20ms without inflating chapters.
 */
export async function extractEbookFileMetadata(file: File): Promise<ExtractedEbookMetadata> {
  const fallback = cleanEbookFilename(file.name);
  if (/\.pdf$/i.test(file.name)) {
    try {
      const data=await pdfMetadata(file);
      const cleaned=cleanEbookFilename(data.title);
      return {...data,title:cleaned.title || fallback.title,authors:data.author?[data.author]:cleaned.authors.length?cleaned.authors:fallback.authors,categories:[]};
    } catch {return {...fallback,categories:[],warning:"PDF 元数据或首页无法读取，已使用文件名"};}
  }
  const source: EpubSource = {
    size: file.size,
    async read(start, length) {
      return new Uint8Array(await file.slice(start, start + length).arrayBuffer());
    }
  };
  try {
    const archive = new Archive(source);
    await archive.index();
    const container = await archive.xml("META-INF/container.xml");
    const opf = ref("", named(container, "rootfile")[0]?.getAttribute("full-path"))?.path;
    if (!opf) return { title: fallback.title, authors: fallback.authors, categories: [] };
    const pkg = await archive.xml(opf);
    const metaEl = named(pkg, "metadata")[0] ?? pkg;
    const isbn = named(metaEl, "identifier").map(el => (el.textContent ?? "").replace(/^(?:urn:)?isbn:/i, "").replace(/[\s-]/g, ""))
      .find(id => /^(?:\d{9}[\dXx]|97[89]\d{10})$/.test(id));

    const cleaned=cleanEbookFilename(named(metaEl,"title")[0]?.textContent?.trim() ?? "");
    const authors = [...new Set(named(metaEl, "creator").map((el) => el.textContent?.trim() ?? "").filter(Boolean))];
    const categories = [...new Set(named(metaEl, "subject").map((el) => el.textContent?.trim() ?? "").filter(Boolean))];

    let coverId: string | undefined;
    for (const meta of named(metaEl, "meta")) {
      if (meta.getAttribute("name")?.toLowerCase() === "cover") {
        coverId = meta.getAttribute("content")?.trim() || undefined;
        break;
      }
    }

    let coverPath: string | undefined;
    let coverMime = "";
    let fallbackCoverPath: string | undefined;
    let fallbackCoverMime = "";
    for (const item of named(pkg, "item")) {
      const mime = item.getAttribute("media-type") ?? "";
      if (!imageTypes.has(mime)) continue;
      const path = ref(opf, item.getAttribute("href"))?.path;
      const id = item.getAttribute("id") ?? "";
      if (!path) continue;
      const props = item.getAttribute("properties")?.split(/\s+/) ?? [];
      if (props.includes("cover-image") || (coverId && id === coverId)) {
        coverPath = path;
        coverMime = mime;
        break;
      }
      if (!fallbackCoverPath && (/cover/i.test(id) || /cover/i.test(path))) {
        fallbackCoverPath = path;
        fallbackCoverMime = mime;
      }
    }

    const chosenPath = coverPath ?? fallbackCoverPath;
    const chosenMime = coverPath ? coverMime : fallbackCoverMime;
    let coverFile: File | undefined;
    if (chosenPath && chosenMime) {
      try {
        const bytes = await archive.extract(chosenPath, 8 * MiB);
        coverFile = new File([bytes], `cover.${coverExtensionForMime(chosenMime)}`, { type: chosenMime });
      } catch { /* Non-fatal: proceed without embedded cover. */ }
    }

    return {
      title:cleaned.title || fallback.title,
      publisher:named(metaEl,"publisher")[0]?.textContent?.trim(),
      pubdate:named(metaEl,"date")[0]?.textContent?.trim(),
      summary:named(metaEl,"description")[0]?.textContent?.trim(),
      authors: authors.length ? authors : cleaned.authors.length ? cleaned.authors : fallback.authors,
      ...(isbn ? { isbn } : {}),
      categories,
      coverFile
    };
  } catch {
    return {...fallback,categories:[],warning:"EPUB 元数据无法读取，已使用文件名"};
  }
}
