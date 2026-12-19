import { decodeHTMLStrict } from "entities";

const invalidXmlChar = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;

function reference(token: string): string {
  if (token === "&") return "&amp;";
  if (token[1] === "#") {
    const hex = token[2] === "x" || token[2] === "X";
    const code = parseInt(token.slice(hex ? 3 : 2, -1), hex ? 16 : 10);
    return code <= 0x10ffff && !invalidXmlChar.test(String.fromCodePoint(code)) ? `&#${code};` : "\uFFFD";
  }
  const decoded = decodeHTMLStrict(token);
  // Keep unknown names visible. Numeric references cannot turn decoded quotes,
  // brackets or ampersands into XML syntax on the second parse.
  if (decoded === token) return `&amp;${token.slice(1)}`;
  return Array.from(decoded, char => `&#${char.codePointAt(0)};`).join("");
}

function escapeText(value: string): string {
  return value.replace(/&(?:(?:#[xX][\da-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);)?/g, reference)
    .replace(/</g, "&lt;").replace(/\]\]>/g, "]]&gt;");
}

// Recognize complete XML tags, not just a '<' followed by letters. Attributes
// may themselves contain comparisons or URL parameters. Leave nesting to XML.
export function repairEpubXml(input: string): string {
  const xml = input.replace(new RegExp(invalidXmlChar, "gu"), "\uFFFD");
  const tag = /<\/?[\p{L}_:][\p{L}\p{N}\p{M}_.:\-·]*(?:\s+[\p{L}_:][\p{L}\p{N}\p{M}_.:\-·]*\s*=\s*(?:"[^"]*"|'[^']*'))*\s*\/?>/uy;
  const result: string[] = [];
  let start = 0;
  for (let i = 0; i < xml.length; i++) {
    if (xml[i] !== "<") continue;
    const terminator = xml.startsWith("<!--", i) ? "-->" : xml.startsWith("<![CDATA[", i) ? "]]>" :
      xml.startsWith("<?", i) ? "?>" : xml.startsWith("<!DOCTYPE", i) ? ">" : undefined;
    if (terminator) {
      const end = xml.indexOf(terminator, i + 2);
      if (end < 0) return input;
      result.push(escapeText(xml.slice(start, i)), xml.slice(i, end + terminator.length));
      start = end + terminator.length;
      i = start - 1;
      continue;
    }
    tag.lastIndex = i;
    const match = tag.exec(xml);
    if (!match) continue;
    result.push(escapeText(xml.slice(start, i)), match[0].replace(/"[^"]*"|'[^']*'/g, escapeText));
    start = tag.lastIndex;
    i = start - 1;
  }
  result.push(escapeText(xml.slice(start)));
  return result.join("");
}

export function parseEpubXml(text: string, path: string): Document {
  if (/<!ENTITY\s/i.test(text)) throw new Error("不支持包含自定义实体的电子书");
  // Never parse untrusted book markup in an HTML document that may fetch URLs.
  const parser = new DOMParser();
  const parse = (xml: string) => parser.parseFromString(xml, "application/xml");
  const invalid = (doc: Document) => !doc.documentElement || doc.getElementsByTagName("parsererror").length > 0;
  let doc = parse(text);
  if (invalid(doc)) {
    const repaired = repairEpubXml(text);
    if (repaired !== text) doc = parse(repaired);
    if (invalid(doc)) throw new Error(`电子书文档格式错误：${path}`);
  }
  return doc;
}
