import { EditorState } from "@codemirror/state";
import { Decoration, drawSelection, EditorView } from "@codemirror/view";
import { parser } from "@lezer/markdown";
import { getAllTags, Platform, type App } from "obsidian";
import { isPrivatePath } from "../vault";

const styles: Record<string,string> = {
  StrongEmphasis:"strong", Emphasis:"em", InlineCode:"code", FencedCode:"code", Link:"link", ListMark:"marker", Blockquote:"quote"
};
const markdown = EditorView.decorations.compute(["doc"],state=>{
  const ranges = [];
  const body = state.doc.toString();
  parser.parse(body).iterate({enter({name,from,to}) {
    const style = name.startsWith("ATXHeading") ? "strong" : styles[name];
    if (style && from < to) ranges.push(Decoration.mark({class:`tc-md-${style}`}).range(from,to));
  }});
  for (const match of body.matchAll(/\[\[[^\]\n]+\]\]|#[\p{L}\d_/-]+/gu)) ranges.push(Decoration.mark({class:"tc-md-link"}).range(match.index,match.index+match[0].length));
  return Decoration.set(ranges,true);
});

export function continuation(line: string): string {
  const list = /^(\s*)([-*+]|(\d+)[.)])\s+(\[[ xX]\]\s+)?/.exec(line);
  if (!list) return "\n";
  const marker = list[3] ? `${Number(list[3])+1}${list[2].slice(-1)}` : list[2];
  return `\n${list[1]}${marker} ${list[4] ? "[ ] " : ""}`;
}

export function thoughtEditor(app: App, parent: HTMLElement, initial: string, shared: boolean, save: (value:string)=>void): EditorView {
  const host = parent.createDiv({cls:"tc-compose"});
  const menu = parent.createDiv({cls:"tc-completions",attr:{role:"listbox"}});
  let options: string[] = [], active = 0, start = 0;
  const hide = () => { options = []; menu.empty(); menu.hidden = true; };
  hide();
  const accept = (index:number) => {
    const head = editor.state.selection.main.head;
    const insert = options[index];
    if (!insert) return;
    hide();
    const to = insert.startsWith("[[") && editor.state.sliceDoc(head,head+2)==="]]" ? head+2 : head;
    editor.dispatch({changes:{from:start,to,insert},selection:{anchor:start+insert.length}});
    hide();editor.focus();
  };
  const complete = (state:EditorState) => {
    hide();
    const cursor = state.selection.main;
    if (!cursor.empty) return;
    const prefix = state.sliceDoc(state.doc.lineAt(cursor.head).from,cursor.head);
    const token = /\[\[([^[\]]*)$|(?:^|\s)#([^\s#]*)$/.exec(prefix);
    if (!token) return;
    const links = token[1]!==undefined;
    const term = (token[1] ?? token[2]).toLowerCase();
    start = cursor.head-term.length-(links ? 2 : 1);
    const seen = new Set<string>();
    for (const file of app.vault.getMarkdownFiles()) {
      if (shared && isPrivatePath(file.path)) continue;
      const cache = app.metadataCache.getFileCache(file);
      if (!cache) continue;
      const values = links ? [`[[${file.path.slice(0,-3)}]]`] : getAllTags(cache) ?? [];
      for (const value of values) if (value.toLowerCase().includes(term)) seen.add(value);
      if (seen.size>=6) break;
    }
    active = 0; options = [...seen].slice(0,6);
    menu.hidden = !options.length;
    options.forEach((text,i)=>{
      const el = menu.createEl("button",{text,attr:{role:"option","aria-selected":String(!i)}});
      el.onmousedown = e=>e.preventDefault();
      el.onclick = ()=>accept(i);
    });
  };
  const editor: EditorView = new EditorView({parent:host, state:EditorState.create({doc:initial,selection:{anchor:initial.length},extensions:[
    // Keep native selection handles on touch devices.
    Platform.isMobile ? [] : drawSelection(),
    EditorView.lineWrapping, markdown, EditorView.contentAttributes.of({"aria-label":"想法"}),
    EditorView.updateListener.of(change=>{if(change.docChanged || change.selectionSet) complete(change.state);}),
    EditorView.domEventHandlers({keydown(event,view) {
      if (event.isComposing || view.composing) return false;
      if (event.key==="Enter" && event.shiftKey) {
        const {state}=view, pos = state.selection.main.from;
            view.dispatch(state.replaceSelection(continuation(state.sliceDoc(state.doc.lineAt(pos).from,pos))),{scrollIntoView:true});
        return true;
      }
      if (options.length) {
        if (event.key==="Escape") {hide();return true;}
        if (event.key==="ArrowUp" || event.key==="ArrowDown") {
          active = (active+options.length+(event.key==="ArrowUp"?-1:1))%options.length;
          menu.querySelectorAll("button").forEach((b,i)=>b.setAttr("aria-selected",String(i===active)));
          return true;
        }
        if (event.key==="Enter" || event.key==="Tab") {accept(active);return true;}
      }
      if (event.key!=="Enter") return false;
      save(view.state.doc.toString());return true;
    }})
  ]})});
  editor.focus();return editor;
}
