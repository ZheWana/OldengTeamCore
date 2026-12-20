import { existsSync, readFileSync } from 'node:fs';

export function readingRecord(desktop, ebook) {
  const path = desktop.path('私人笔记/阅读记录.md');
  if (!existsSync(path)) return;
  const text = readFileSync(path,'utf8');
  const data = text.match(/<!-- team-core:reading-ledger-data:v1\s+([\s\S]*?)\s+-->/);
  return data ? JSON.parse(data[1])[ebook] : undefined;
}
