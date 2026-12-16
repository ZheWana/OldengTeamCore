type Change = "context" | "added" | "removed";
export interface DiffLine {
  kind: Change | "hunk";
  oldLine?: number;
  newLine?: number;
  text: string;
}

// Shared LCS walk for lines and tokens. Trim equal edges before budgeting the matrix.
function compare(a: string[], b: string[], emit: (kind: Change, text: string) => void): void {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) emit("context", a[start++]);
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const m = endA - start, n = endB - start;
  let i = start, j = start;
  if (m && n && m * n <= 250_000) {
    const dp = new Uint32Array((m + 1) * (n + 1));
    const index = (x: number, y: number) => (x - start) * (n + 1) + y - start;
    for (let x = endA - 1; x >= start; x--) {
      for (let y = endB - 1; y >= start; y--) {
        dp[index(x, y)] = a[x] === b[y] ? dp[index(x + 1, y + 1)] + 1 : Math.max(dp[index(x + 1, y)], dp[index(x, y + 1)]);
      }
    }
    while (i < endA && j < endB) {
      if (a[i] === b[j]) {
        emit("context", a[i++]);
        j++;
      } else if (dp[index(i + 1, j)] >= dp[index(i, j + 1)]) emit("removed", a[i++]);
      else emit("added", b[j++]);
    }
  }
  while (i < endA) emit("removed", a[i++]);
  while (j < endB) emit("added", b[j++]);
  while (i < a.length) emit("context", a[i++]);
}

export function computeUnifiedDiff(oldText: string, newText: string, contextLines = 3) {
  const split = (text: string) => text ? text.replace(/\r\n?/g, "\n").split("\n") : [];
  const raw: DiffLine[] = [];
  let oldLine = 1, newLine = 1, added = 0, removed = 0;
  compare(split(oldText), split(newText), (kind, text) => {
    const line: DiffLine = { kind, text };
    if (kind !== "added") line.oldLine = oldLine++;
    else added++;
    if (kind !== "removed") line.newLine = newLine++;
    else removed++;
    raw.push(line);
  });
  const lines: DiffLine[] = [];
  let cursor = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i].kind === "context") continue;
    const from = Math.max(0, i - contextLines);
    if (cursor < from) {
      const next = raw[from];
      lines.push({ kind: "hunk", text: `@@ -${next.oldLine ?? "?"} +${next.newLine ?? "?"} @@` });
      cursor = from;
    }
    while (cursor < raw.length && cursor <= i + contextLines) lines.push(raw[cursor++]);
  }
  return { lines, added, removed };
}

export interface DiffFragment { text: string; changed: boolean }

export function highlightPair(before: string, after: string) {
  const removed: DiffFragment[] = [], added: DiffFragment[] = [];
  const tokens = (text: string) => text.match(/[a-zA-Z0-9_]+|\s+|./gu) ?? [];
  const append = (parts: DiffFragment[], text: string, changed: boolean) => {
    const last = parts[parts.length - 1];
    if (last?.changed === changed) last.text += text;
    else parts.push({ text, changed });
  };
  compare(tokens(before), tokens(after), (kind, text) => {
    if (kind !== "added") append(removed, text, kind === "removed");
    if (kind !== "removed") append(added, text, kind === "added");
  });
  return { removed, added };
}
