const EDITION_STRIP_RE = /(?:\[|【|（|\()?\s*(?:(?:原书)?第\s*[\d一二三四五六七八九十百]+\s*版|修订版)\s*(?:\]|】|）|\))?/g;
const EDITION_NUM_RE = /(?:原书)?第\s*([\d一二三四五六七八九十]+)\s*版/;
const CN_DIGITS: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

function parseEditionNum(raw: string): string {
  if (/^\d+$/.test(raw)) return String(Number(raw));
  if (raw === "十") return "10";
  if (raw.startsWith("十")) return String(10 + (CN_DIGITS[raw.slice(1)] ?? 0));
  if (raw.endsWith("十")) return String((CN_DIGITS[raw.slice(0, -1)] ?? 1) * 10);
  if (raw.includes("十")) {
    const [a, b] = raw.split("十");
    return String((CN_DIGITS[a] ?? 1) * 10 + (CN_DIGITS[b] ?? 0));
  }
  return CN_DIGITS[raw] ? String(CN_DIGITS[raw]) : raw;
}

export function extractEdition(title: string): string {
  const m = EDITION_NUM_RE.exec(title);
  if (m) return parseEditionNum(m[1]);
  return /修订版/.test(title) ? "revised" : "";
}

export function stripEdition(title: string): string {
  return title.replace(EDITION_STRIP_RE, " ").replace(/\s+/g, " ").trim().replace(/[ -]+$/, "");
}

// Leave room for the annotation author and extension on byte-limited filesystems.
export function safeBookTitle(value:string):string {
  const cleaned=value.normalize("NFC").replace(/:/g,"：").replace(/[\\/*?"<>|#^[\]%]|\p{Cc}/gu," ").replace(/\s+/g," ").trim();
  const encoder=new TextEncoder();
  let title="",bytes=0;
  for (const char of cleaned) {
    bytes+=encoder.encode(char).length;
    if (bytes>160) break;
    title+=char;
  }
  return /[\p{L}\p{N}]/u.test(title) ? title.trim() : "未命名书籍";
}

export function cleanEbookFilename(filename: string) {
  let title = filename.replace(/\.(epub|pdf)$/i, "").replace(/_+/g, " ")
    .replace(/[（(【[][^()（）【】[\]]*(?:z[ -]?lib|1lib|anna'?s archive|libgen)[^()（）【】[\]]*[）)】\]]/gi, " ")
    .replace(/(?:z[ -]?lib(?:rary)?|1lib)(?:\.[a-z]+)*/gi, " ")
    .replace(/(?:\[|【|（|\()?(?:高清(?:扫描版)?|扫描版|完整版|影印版)(?:\]|】|）|\))?/g, " ")
    .replace(/[【[]\s*[美英法德日俄意加澳中韩荷瑞]国?\s*[】\]]/g, "").replace(/\s+/g, " ").trim().replace(/[ -]+$/, "");
  const author = /[（(]([^()（）]{2,48})[）)]$/.exec(title);
  const authors: string[] = [];
  if (author && author.index && !/(?:版|卷|册|篇|上下|精装|全彩|套装|插图|系列|合集)/.test(author[1])) {
    authors.push(author[1].trim()); title = title.slice(0, author.index);
  }
  return { title: title.trim().replace(/^《(.+)》$/, "$1").trim(), authors };
}

export function ebookTitleMatches(filename: string, title: string): boolean {
  const core = (value: string) => stripEdition(value.normalize("NFKC"))
    .split(/[:：—]|\s+-\s+|[（(]/)[0].toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const fileTitle = core(cleanEbookFilename(filename).title);
  const cardTitle = core(title);
  return !!fileTitle && !!cardTitle && (fileTitle.includes(cardTitle) || cardTitle.includes(fileTitle));
}

export function bookQueries(title: string, isbn = ""): string[] {
  const clean = cleanEbookFilename(title).title;
  const noEdition = stripEdition(clean);
  const core = noEdition.split(/[:：—]|\s+-\s+|[（(]/)[0].trim();
  const digits = isbn.replace(/[\s-]/g, "");
  return [...new Set([/^(?:\d{9}[\dXx]|\d{13})$/.test(digits) ? digits : "", clean, noEdition, core].filter(Boolean))];
}
