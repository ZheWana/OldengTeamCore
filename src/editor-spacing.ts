import type { TeamCoreSettings } from "./types";

export type ParagraphSpacing = TeamCoreSettings["editorParagraphSpacing"];

/** Apply only to note windows. A native/default preference also clears overrides on unload. */
export function applyParagraphSpacing(body: HTMLElement, spacing: ParagraphSpacing): void {
  body.classList.toggle("tc-spacing-comfortable", spacing === "comfortable");
  body.classList.toggle("tc-spacing-relaxed", spacing === "relaxed");
}
