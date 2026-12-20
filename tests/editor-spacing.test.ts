import { parseHTML } from "linkedom";
import { expect, it, vi } from "vitest";
import { exportPrivateSettings, exportSettings, importPrivateSettings, importSettings, mergeSettings } from "../src/config";
import { applyParagraphSpacing } from "../src/editor-spacing";

it("migrates missing and invalid spacing to comfortable and keeps legal preferences", () => {
  expect(mergeSettings({}).editorParagraphSpacing).toBe("comfortable");
  expect(mergeSettings({editorParagraphSpacing:"unknown"} as never).editorParagraphSpacing).toBe("comfortable");
  for (const editorParagraphSpacing of ["default", "comfortable", "relaxed"] as const) {
    expect(mergeSettings({editorParagraphSpacing}).editorParagraphSpacing).toBe(editorParagraphSpacing);
  }
});

it("excludes spacing from team and private transfers and retains the receiving preference", () => {
  const local = mergeSettings({editorParagraphSpacing:"relaxed"});
  const other = mergeSettings({editorParagraphSpacing:"default"});
  expect(exportSettings(local)).toBe(exportSettings(other));
  expect(exportPrivateSettings(local)).toBe(exportPrivateSettings(other));
  expect(importSettings(exportSettings(other),local).editorParagraphSpacing).toBe("relaxed");
  expect(importPrivateSettings(exportPrivateSettings(other),local).editorParagraphSpacing).toBe("relaxed");
});

it("keeps both settings exports byte-identical across a timestamp boundary", () => {
  const settings = mergeSettings({});
  vi.useFakeTimers({toFake:["Date"]});
  try {
    vi.setSystemTime(1700000000999);
    const before = [exportSettings(settings), exportPrivateSettings(settings)];
    vi.setSystemTime(1700000001000);
    expect([exportSettings(settings), exportPrivateSettings(settings)]).toEqual(before);
  } finally { vi.useRealTimers(); }
});

it("switches spacing exclusively and restores existing body classes on unload", () => {
  const {body} = parseHTML('<html><body class="theme-dark"></body></html>').document;
  applyParagraphSpacing(body,"comfortable");
  expect(body.classList.contains("tc-spacing-comfortable")).toBe(true);
  applyParagraphSpacing(body,"relaxed");
  expect(body.className).toBe("theme-dark tc-spacing-relaxed");
  applyParagraphSpacing(body,"default");
  expect(body.className).toBe("theme-dark");
});
