import { expect, it } from "vitest";
import { computeUnifiedDiff, highlightPair } from "../src/diff";

it("preserves old and new coordinates across separate replacement hunks", () => {
  const before = "A\r\nB\r\nC\r\nD\r\nE\r\nF\r\nG";
  const result = computeUnifiedDiff(before, "A\nb\nc\nC\nD\nE\nf\nG", 1);
  expect([result.added, result.removed]).toEqual([3, 2]);
  expect(result.lines.map(l => l.kind)).toEqual(["context", "removed", "added", "added", "context", "hunk", "context", "removed", "added", "context"]);
  expect(result.lines[6]).toEqual({ kind: "context", text: "E", oldLine: 5, newLine: 6 });
  expect(computeUnifiedDiff(before, before.replaceAll("\r", "")).lines).toEqual([]);
});

it("handles empty sides and caps LCS work on large replacements", () => {
  expect(computeUnifiedDiff("", "one\ntwo")).toMatchObject({ added: 2, removed: 0 });
  expect(computeUnifiedDiff("one", "")).toMatchObject({ added: 0, removed: 1 });
  expect(computeUnifiedDiff("old\n".repeat(501), "new\n".repeat(501))).toMatchObject({ added: 501, removed: 501 });
});

it("retains shared Chinese characters and highlights distinct words without splitting emoji", () => {
  const old = "频率越高，波形就越密。 slow 🌗", updated = "频率越高，周期就越短。 fast 🌕";
  const { removed, added } = highlightPair(old, updated);
  expect(removed.map(p => p.text).join("")).toBe(old);
  expect(added.map(p => p.text).join("")).toBe(updated);
  expect(removed.filter(p => p.changed).map(p => p.text)).toEqual(["波形", "密", "slow", "🌗"]);
  expect(added.filter(p => p.changed).map(p => p.text)).toEqual(["周期", "短", "fast", "🌕"]);
});
