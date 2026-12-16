import { MarkdownRenderChild, type MarkdownPostProcessorContext } from "obsidian";
import { resizeHeight, widgetDocument, WIDGET_LIMIT, WIDGET_SANDBOX } from "../ai-reply";

export class InteractiveWidget extends MarkdownRenderChild {
  constructor(host: HTMLElement, private readonly html: string, private readonly title = "交互演示", private readonly onResize?: () => void) {
    super(host);
  }

  onload(): void {
    const host = this.containerEl;
    const win = host.ownerDocument.defaultView;
    if (!win) return;
    const empty = !this.html.trim();
    if (empty || new TextEncoder().encode(this.html).length > WIDGET_LIMIT) {
      const hint = host.createDiv({ cls: "tc-ai-widget-hint", text: empty ? "交互图为空，请在代码块中添加 HTML。" : "交互图超过 200 KiB，请精简代码后再预览。" });
      this.register(() => hint.remove());
      return;
    }
    const frame = host.createEl("iframe", { cls: "tc-ai-frame", attr: { title: this.title, sandbox: WIDGET_SANDBOX, referrerpolicy: "no-referrer" } });
    this.register(() => frame.remove());
    const style = win.getComputedStyle(host.isConnected ? host : host.ownerDocument.body);
    const variables = Object.entries({ bg: "background-primary", fg: "text-normal", muted: "text-muted", accent: "interactive-accent", border: "background-modifier-border" })
      .map(([name, key]) => `--${name}:${style.getPropertyValue("--" + key).trim()}`).join(";");
    this.registerDomEvent(win, "message", e => {
      if (!frame.contentWindow || e.source !== frame.contentWindow || e.origin !== "null") return;
      const height = resizeHeight(e.data);
      if (height !== undefined) {
        frame.style.setProperty("--tc-frame-height", `${height}px`);
        this.onResize?.();
      }
    });
    frame.srcdoc = widgetDocument(this.html, variables);
  }
}

export function renderInteractiveBlock(source: string, host: HTMLElement, ctx: MarkdownPostProcessorContext): void {
  ctx.addChild(new InteractiveWidget(host, source));
}
