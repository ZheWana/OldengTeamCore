import { boardSettings, isKanbanBoardFrontmatter, kanbanFooter, type KanbanBoard } from "./kanban-parser";

const openModeKey = "team-core-open-mode";
export type OpenMode = "kanban" | "markdown";
type Fields = Record<string, unknown>;
const marker = "%% kanban:settings";
const object = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);

/** Keep the user's Markdown and other plugins' keys byte-for-byte where possible. */
function split(text:string) {
  if (!isKanbanBoardFrontmatter(text)) return;
  const {body,fields,invalid} = kanbanFooter(text);
  if (invalid) return;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const render = (settings:Fields) => body + (body.endsWith(eol) ? "" : eol) +
    [marker,"```",JSON.stringify(settings),"```","%%",""].join(eol);
  return {body,fields,render};
}

export function boardOpenMode(text:string):OpenMode | undefined {
  const mode = split(text)?.fields[openModeKey];
  return mode === "kanban" || mode === "markdown" ? mode : undefined;
}

const inboxKey = "team-core-inbox";
export interface InboxRoute { section: string; feedback: string; updatedAt: number }

export function boardInbox(text: string): InboxRoute | undefined {
  const value = split(text)?.fields[inboxKey];
  if (value === undefined) return;
  if (!object(value) || typeof value.section !== "string" || typeof value.feedback !== "string" ||
    !Number.isSafeInteger(value.updatedAt) || Number(value.updatedAt) < 0) throw new Error("看板收件箱配置无效");
  return { section: value.section, feedback: value.feedback, updatedAt: Number(value.updatedAt) };
}

export function setBoardInbox(text: string, route?: InboxRoute): string {
  const board = split(text);
  if (!board) throw new Error("看板设置块格式异常，已保留原文");
  if (JSON.stringify(boardInbox(text)) === JSON.stringify(route)) return text;
  if (route) board.fields[inboxKey] = route;
  else delete board.fields[inboxKey];
  return board.render(board.fields);
}

export function setBoardOpenMode(text:string,mode:OpenMode):string {
  const board = split(text);
  if (!board) throw new Error("看板设置块格式异常，请检查原文");
  return board.fields[openModeKey] === mode ? text : board.render({...board.fields,[openModeKey]:mode});
}

export function setBoardLayout(text:string,board:KanbanBoard):string {
  const current = split(text);
  if (!current) throw new Error("看板设置块格式异常，请检查原文");
  const settings = boardSettings(board);
  for (const key of ["lane-widths","list-collapse","team-core-lane-colors"]) {
    if (key in settings) current.fields[key] = settings[key];
    else delete current.fields[key];
  }
  return current.render(current.fields);
}

const equal = (a:unknown,b:unknown) => JSON.stringify(a)===JSON.stringify(b);
const conflict = Symbol("conflict");
function mergeField(a:unknown,b:unknown,c:unknown):unknown {
  if (equal(b,c) || equal(a,c)) return b;
  if (equal(a,b)) return c;
  if (object(b) && object(c) && (a === undefined || object(a))) {
    const base:Fields = object(a) ? a : {};
    const result:Fields = Object.create(null) as Fields;
    for (const key of new Set([...Object.keys(base),...Object.keys(b),...Object.keys(c)])) {
      if (key === inboxKey && !equal(b[key],c[key]) && !equal(base[key],b[key]) && !equal(base[key],c[key])) return conflict;
      const value = mergeField(base[key],b[key],c[key]);
      if (value === conflict) return conflict;
      if (value !== undefined) result[key]=value;
    }
    return result;
  }
  if (Array.isArray(b) && Array.isArray(c) && b.length===c.length && Array.isArray(a) && a.length===b.length) {
    const values:unknown[] = b.map((value,i)=>mergeField(a[i],value,c[i]));
    if (!values.includes(conflict)) return values;
  }
  return conflict;
}

export function mergeBoard(base:string,ours:string,theirs:string):string|undefined {
  const a=split(base), b=split(ours), c=split(theirs);
  if (!a || !b || !c) return;
  const target = b.body===c.body || a.body===c.body ? b : a.body===b.body ? c : undefined;
  if (!target) return;
  // Collapse and color arrays refer to column indices, not stable IDs.
  const lanes = (body:string)=>body.match(/^## .+$/gm);
  if (!equal(lanes(b.body),lanes(c.body))) return;
  const merged = mergeField(a.fields,b.fields,c.fields);
  if (object(merged)) return target.render(merged);
  return;
}

export function layoutOnlyChange(base:string,next:string):boolean {
  const a=split(base), b=split(next);
  if (!a || !b || a.body!==b.body) return false;
  for (const key of [openModeKey,"lane-widths","list-collapse","team-core-lane-colors"]) {
    delete a.fields[key]; delete b.fields[key];
  }
  return equal(a.fields,b.fields);
}
