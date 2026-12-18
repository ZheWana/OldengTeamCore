import { parser as markdown } from "@lezer/markdown";
import { Parser } from "htmlparser2";
import { BridgeError } from "./ai-events";

export const VISUAL_TYPES = ["none", "diagram", "interactive_chart", "comparison"] as const;
export const WIDGET_LIMIT = 200 * 1024;
export const WIDGET_MIN_HEIGHT = 120;
export const WIDGET_MAX_HEIGHT = 4096;
export const WIDGET_SANDBOX = "allow-scripts";
export interface AiReply { message: string; html?: string; title?: string }

export function replyMarkdown({ message, html }: AiReply): string {
  if (!html) return message;
  // A literal fence inside a script must not end the outer Markdown block.
  const fence = "`".repeat((html.match(/`{3,}/g) ?? []).reduce((size, run) => Math.max(size, run.length + 1), 3));
  return [message, `${fence}interactive-html\n${html.replace(/\r?\n$/, "")}\n${fence}`].filter(Boolean).join("\n\n");
}

export function replyInsertion(doc: string, at: number, markdown: string) {
  const prefix = doc.slice(Math.max(0, at - 2), at);
  const suffix = doc.slice(at, at + 2).startsWith("\n\n") ? 2 : doc[at] === "\n" ? 1 : 0;
  const before = !at || prefix === "\n\n" ? "" : prefix.endsWith("\n") ? "\n" : "\n\n";
  const content = before + markdown.replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, "");
  const insert = content + "\n\n".slice(suffix);
  return { changes: { from: at, insert }, selection: { anchor: at + content.length + 1 } };
}
export type InlineStage = "composing" | "waiting" | "replied" | "diff";

export function nextStage(current: InlineStage | undefined, action: "send" | "reply" | "propose" | "follow"): InlineStage {
  if (action === "send" && current === "composing") return "waiting";
  if (action === "reply" && (current === "waiting" || !current)) return "replied";
  if (action === "propose" && current !== "diff" && current !== "composing") return "diff";
  if (action === "follow" && current === "replied") return "composing";
  throw new BridgeError("conflict", "该请求已处理或正在等待确认");
}

function checkWidget(html: string): void {
  if (!html.trim() || new TextEncoder().encode(html).length > WIDGET_LIMIT) {
    throw new BridgeError("invalid_arguments", "交互图不能为空或超过 200 KB");
  }
  const rejectExternal = () => {
    throw new BridgeError("invalid_arguments", "widget_html 禁止加载外部脚本/样式/图片（沙箱会拦截导致白板），请改用纯内联 HTML/SVG/Canvas 或 data: 图片");
  };
  const external = (url: string) => /^(?:https?:)?\/\//i.test(url.trimStart().replace(/[\t\r\n]/g, ""));
  const checkCss = (css: string) => {
    const rules = css.replace(/\/\*[\s\S]*?\*\//g, "");
    if (/(?:@import\b|\burl\()\s*(?:["']\s*)?(?:https?:)?\/\//i.test(rules)) rejectExternal();
  };

  // Tokenize without creating browser elements or fetching URLs. Only inspect
  // resource attributes and CSS, not links, comments, script strings or prose.
  let inStyle = false;
  new Parser({
    onopentag(tag, attrs) {
      inStyle = tag === "style";
      if (["script", "img", "source", "audio", "video", "iframe", "embed"].includes(tag) && external(attrs.src ?? "")) rejectExternal();
      if (["link", "image", "use", "script"].includes(tag) && external(attrs.href ?? attrs["xlink:href"] ?? "")) rejectExternal();
      if ((tag === "img" || tag === "source") && attrs.srcset?.split(",").some(external)) rejectExternal();
      if (attrs.style) checkCss(attrs.style);
    },
    ontext(text) { if (inStyle) checkCss(text); },
    onclosetag(tag) { if (tag === "style") inStyle = false; }
  }).end(html);
}

function fencedWidget(message: string) {
  let first: { from: number; to: number; html: string } | undefined;
  if (!message.includes("interactive-html")) return;
  markdown.parse(message).iterate({
    enter(ref) {
      if (ref.name !== "FencedCode") return;
      const { node, from, to } = ref;
      const info = node.getChild("CodeInfo");
      if (!info || message.slice(info.from, info.to).trim() !== "interactive-html") return false;
      const closing = node.lastChild;
      if (closing?.name !== "CodeMark") return false;
      const html = message.slice(message.indexOf("\n", info.to) + 1, closing.from);
      // Further blocks stay in Markdown and can also be rendered by Obsidian.
      if (first) checkWidget(html);
      else first = { from, to, html };
      return false;
    }
  });
  return first;
}

export function parseReply(args: Record<string, unknown>): AiReply {
  const { event_id: id, message, visual_type: visual, widget_html: html, widget_title: title } = args;
  if (!VISUAL_TYPES.some(type => type === visual)) {
    throw new BridgeError("invalid_arguments", `visual_type 必须为 ${VISUAL_TYPES.join("、")} 之一`);
  }
  if (Object.keys(args).some(k => !["event_id", "message", "visual_type", "widget_html", "widget_title"].includes(k)) ||
    typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || typeof message !== "string" || !message.trim() ||
    (title !== undefined && (typeof title !== "string" || title.length > 160))) {
    throw new BridgeError("invalid_arguments", "请提供有效的事件编号、回复正文和可选交互图");
  }
  const fence = fencedWidget(message);
  const widget = html === undefined ? fence?.html : html;
  if (visual !== "none" && (typeof widget !== "string" || !widget.trim())) {
    throw new BridgeError("invalid_arguments", "visual_type 不为 none 时必须提供自包含的 widget_html");
  }
  if (widget !== undefined) {
    if (typeof widget !== "string") throw new BridgeError("invalid_arguments", "widget_html 必须为字符串");
    checkWidget(widget);
  }
  if (html !== undefined && fence) checkWidget(fence.html);
  return { message: fence ? (message.slice(0, fence.from) + message.slice(fence.to)).trim() : message, html: widget, title };
}

export function resizeHeight(data: unknown): number | undefined {
  if (!data || typeof data !== "object" || !("type" in data) || data.type !== "tc-widget-resize" || !("height" in data)) return;
  const h = data.height;
  if (typeof h !== "number" || !Number.isFinite(h)) return;
  return Math.min(WIDGET_MAX_HEIGHT, Math.max(WIDGET_MIN_HEIGHT, Math.ceil(h)));
}

export function widgetDocument(html: string, variables: string): string {
  const policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; worker-src 'none'";
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}">
<style>:root{${variables}}body{margin:0;display:flow-root;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui}*{box-sizing:border-box}input{accent-color:var(--accent)}svg,canvas{max-width:100%}</style>
<script>addEventListener('DOMContentLoaded',()=>{let last=0,steps=0,timer=0;const report=()=>{const b=document.body,d=document.documentElement;if(!b||!d)return;const bh=Math.max(b.getBoundingClientRect().height,b.scrollHeight);const h=Math.ceil(d.scrollHeight>d.clientHeight&&steps<4?Math.max(bh,d.scrollHeight):bh);if(!h||h===last)return;steps++;clearTimeout(timer);timer=setTimeout(()=>{steps=0},300);last=h;parent.postMessage({type:'tc-widget-resize',height:h},'*')};const ro=new ResizeObserver(report);ro.observe(document.documentElement);ro.observe(document.body);addEventListener('load',report);document.fonts?.ready?.then(report);report()})</script></head><body>${html}</body></html>`;
}
