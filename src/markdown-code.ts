import { parser } from "@lezer/markdown";

/** Hide code from link matching without changing source offsets or line breaks. */
export function maskMarkdownCode(markdown: string): string {
  if (!markdown.includes("[")) return markdown;
  const chunks: string[] = [];
  let offset = 0;
  parser.parse(markdown).iterate({
    enter(node) {
      if (node.name !== "InlineCode" && node.name !== "FencedCode" && node.name !== "CodeBlock") return;
      chunks.push(markdown.slice(offset, node.from), markdown.slice(node.from, node.to).replace(/[^\r\n]/g, " "));
      offset = node.to;
      return false;
    }
  });
  return chunks.length ? chunks.join("") + markdown.slice(offset) : markdown;
}
