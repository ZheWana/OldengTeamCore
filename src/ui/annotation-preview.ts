import { Decoration, ViewPlugin, WidgetType, type EditorView, type ViewUpdate } from "@codemirror/view";
import { editorInfoField, editorLivePreviewField, Notice, type Plugin, type TFile } from "obsidian";
import { parseAnnotations, type Annotation, type BookAnnotations } from "../book-annotations";
import { openBookReader } from "./book-reader-view";

class Anchor extends WidgetType {
  constructor(private note:Annotation,private jump:()=>void) {super();}
  toDOM(view:EditorView):HTMLElement {return badge(view.dom.ownerDocument,this.note,this.jump);}
}

function badge(doc:Document,n:Annotation,jump:()=>void) {
  const el = doc.adoptNode(createEl("button"));
  el.className=`tc-anchor tc-ink-${n.color}`;
  el.setText(`${n.chapter || (!n.kind ? `第 ${n.spine+1} 章` : "")} · 回到原文 ↗`);
  el.onmousedown=e=>e.preventDefault();
  el.onclick=e=>{e.preventDefault();e.stopPropagation();jump();};
  return el;
}

export function annotationPreview(plugin:Plugin,service:BookAnnotations):void {
  const jump = (file:TFile,text:string,offset:number)=>{
    try {
      const {book,note}=service.atCursor(file,text,offset);
      void openBookReader(plugin.app,book,note).catch(()=>new Notice("无法打开原文"));
    } catch {new Notice("找不到对应书籍或批注");}
  };
  const decorate = (view:EditorView)=>{
    const {state}=view;
    if (!state.field(editorLivePreviewField,false)) return Decoration.none;
    const file=state.field(editorInfoField,false)?.file;
    if (!file || !/^type:\s*["']?book-annotation["']?\s*$/m.test(state.sliceDoc(0,2048))) return Decoration.none;
    const text=state.doc.toString();
    const ranges=[];
    const selected=(from:number,to:number)=>state.selection.ranges.some(r=>r.from<=to && r.to>=from);
    for (const n of parseAnnotations(text)) {
      const offset=n.marker;
      const line=state.doc.lineAt(offset);
      const end=state.doc.lineAt(n.to);
      if (!selected(line.from,line.to) && line.text.trim().startsWith("<!-- team-core-loc:")) {
        const widget=new Anchor(n,()=>jump(file,text,offset));
        ranges.push(Decoration.replace({widget}).range(line.from,line.to));
      }
      if (end.text.trim()==="<!-- team-core-end -->" && !selected(end.from,end.to)) ranges.push(Decoration.replace({}).range(end.from,end.to));
    }
    return Decoration.set(ranges,true);
  };
  plugin.registerEditorExtension(ViewPlugin.fromClass(class {
    decorations;
    constructor(view:EditorView){this.decorations=decorate(view);}
    update(u:ViewUpdate){if(u.docChanged || u.selectionSet || u.startState.field(editorLivePreviewField,false)!==u.state.field(editorLivePreviewField,false)) this.decorations=decorate(u.view);}
  },{decorations:v=>v.decorations}));
  plugin.registerMarkdownPostProcessor((el,ctx)=>{
    const fm = ctx.frontmatter as Record<string,unknown> | undefined;
    if (fm?.type!=="book-annotation" || el.querySelector(".tc-anchor")) return;
    const file=plugin.app.vault.getFileByPath(ctx.sourcePath), section=ctx.getSectionInfo(el);
    if (!file || !section) return;
    const {text,lineStart,lineEnd}=section;
    const lines=text.split("\n");
    const start=lines.slice(0,lineStart).reduce((sum,l)=>sum+l.length+1,0);
    const end=start+lines.slice(lineStart,lineEnd+1).reduce((sum,l)=>sum+l.length+1,0);
    for (const n of parseAnnotations(text)) {
      const offset = text.indexOf(">",n.from);
      if (offset>=start && offset<end) el.append(badge(el.ownerDocument,n,()=>jump(file,text,offset)));
    }
  });
}
