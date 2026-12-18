import { ItemView, Notice, Platform, setIcon, type App, type WorkspaceLeaf } from "obsidian";
import { desktopModule, pdfFilename, pdfProtocolPath } from "../external-pdf";
import { progressLabel, type ReadingState } from "../reading-state";
import { openExternalReader } from "./book-reader-view";

export const EXTERNAL_PDF_VIEW = "team-core-external-pdf";
export const READER_FORMATS = "PDF / EPUB";
export const EXTERNAL_PDF_LABEL = `打开本机 ${READER_FORMATS} 临时阅读`;

function showError(error:unknown):void {
  new Notice(error instanceof Error ? error.message : "无法打开本机电子书");
}

export async function openPdfStart(app:App):Promise<void> {
  const existing=app.workspace.getLeavesOfType(EXTERNAL_PDF_VIEW)[0];
  if (existing) return app.workspace.revealLeaf(existing);
  await app.workspace.getLeaf("tab").setViewState({type:EXTERNAL_PDF_VIEW,active:true});
}

export function openLocalPdf(app:App,path:unknown):void {
  try {
    if (!Platform.isDesktopApp) throw new Error("请在桌面端打开本机电子书");
    void openExternalReader(app,pdfProtocolPath(path,Platform.isWin)).catch(showError);
  } catch (error) { showError(error); }
}

export class ExternalPdfView extends ItemView {
  constructor(leaf:WorkspaceLeaf,private reading:ReadingState) { super(leaf); }
  getViewType():string { return EXTERNAL_PDF_VIEW; }
  getDisplayText():string { return `临时阅读 ${READER_FORMATS}`; }
  getIcon():string { return "file-text"; }

  onOpen():Promise<void> {
    const root=this.contentEl;
    root.empty();
    root.addClass("tc-external-pdf");
    const body=root.createDiv();
    const drop=body.createEl("button",{cls:"tc-pdf-drop",attr:{"aria-label":EXTERNAL_PDF_LABEL}});
    setIcon(drop.createSpan(),"file-up");
    drop.createEl("strong",{text:`拖入 ${READER_FORMATS} 或点击选择文件`});
    drop.createEl("small",{text:"临时阅读 · 不复制进知识库 · 进度仅保存在本机"});
    const choose=(files:FileList|null)=>{
      if (!files?.length) return;
      if (files.length!==1) { new Notice("请每次选择一个文件"); return; }
      try {
        const file=files[0] as File & {path?:string};
        const {webUtils}=desktopModule<{webUtils?:{getPathForFile(file:File):string}}>("electron");
        openLocalPdf(this.app,webUtils?.getPathForFile(file) || file.path);
      } catch (error) { showError(error); }
    };
    const picker=body.createEl("input",{type:"file",attr:{accept:".pdf,.epub"}});
    picker.hidden=true;
    picker.onchange=()=>{ choose(picker.files); picker.value=""; };
    drop.onclick=()=>picker.click();
    for (const type of ["dragenter","dragover","drop"] as const) {
      this.registerDomEvent(root,type,event=>{
        event.preventDefault();
        event.stopPropagation();
        drop.toggleClass("is-dragging",type!=="drop");
        if (type==="drop") choose(event.dataTransfer?.files ?? null);
      },true);
    }
    this.registerDomEvent(root,"dragleave",event=>{
      if (!root.contains(event.relatedTarget as Node|null)) drop.removeClass("is-dragging");
    });
    const list=body.createDiv({cls:"tc-pdf-recents"});
    const refresh=()=>{
      list.empty();
      if (!this.reading.recentExternalPdfs.length) return;
      list.createEl("h4",{text:"最近临时读过"});
      for (const path of this.reading.recentExternalPdfs) {
        const row=list.createDiv(), name=pdfFilename(path);
        const resume=row.createEl("button",{cls:"clickable-icon tc-pdf-resume",attr:{title:path}});
        resume.createSpan({text:name});
        const saved=this.reading.externalProgress(path);
        resume.createEl("small",{text:saved?.spineIndex!==undefined
          ? `第 ${saved.spineIndex+1} 章 · ${progressLabel(saved)}`
          : `第 ${saved?.page ?? 1} 页`});
        resume.onclick=()=>openLocalPdf(this.app,path);
        const remove=row.createEl("button",{cls:"clickable-icon",attr:{"aria-label":`移除记录：${name}`}});
        setIcon(remove,"x");
        remove.onclick=()=>void this.reading.removeExternal(path).then(refresh).catch(showError);
      }
    };
    refresh();
    this.registerEvent(this.app.workspace.on("active-leaf-change",leaf=>{if (leaf===this.leaf) refresh();}));
    return Promise.resolve();
  }
}
