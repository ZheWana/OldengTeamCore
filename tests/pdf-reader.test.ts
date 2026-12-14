import { describe, expect, it, vi } from "vitest";
import { annotationDraft, appendAnnotation, changeAnnotation, parseAnnotations, type Annotation } from "../src/book-annotations";
import { normalizedRect } from "../src/pdf-reader";
import { ReadingState, progressLabel } from "../src/reading-state";
import type { SerializedPluginData } from "../src/persistence";

const text: Annotation = {kind:"pdf-text",page:2,rects:[[0,.3,.8,.1],[0,.4,.5,.1]],chapter:"第 2 页",quote:"潮汐\n记录",id:"a",color:"green",created:"2026-12-14",thought:"读后感"};
const box: Annotation = {kind:"pdf-rect",page:6,rect:[.1,.2,.9,.8],chapter:"第 6 页",quote:"框选区域",id:"b",color:"blue",created:"2026-12-14",thought:"看图"};
const epub: Annotation = {spine:0,start:2,end:4,chapter:"序",quote:"起航",id:"c",color:"yellow",created:"",thought:""};

describe("PDF annotations",()=>{
  it("keeps private screenshots separate from thoughts and removes the embed with its note",()=>{
    const clip=`私人笔记/读书批注/assets/${"a".repeat(64)}.png`;
    const note={...box,clip};
    const md=appendAnnotation("手写正文\r\n",note);
    expect(parseAnnotations(md)[0]).toMatchObject(note);
    const changed=changeAnnotation(md,note,"新想法");
    const updated=parseAnnotations(changed)[0];
    expect(updated).toMatchObject({clip,thought:"新想法"});
    expect(changeAnnotation(changed,updated,null)).toBe("手写正文\r\n\r\n");
  });
  it("persists custom zoom, bounds damaged data and defaults old preferences to fit",async()=>{
    const update = vi.fn().mockResolvedValue(undefined);
    const storage = {update} as unknown as SerializedPluginData;
    const local = (prefs: unknown)=>new ReadingState({readingPreferences:prefs},storage);
    expect(local({}).preferences).toMatchObject({pdfZoom:1,pdfZoomMode:"fit"});
    await local({}).configure({pdfZoomMode:"custom",pdfZoom:1.1});
    expect(new ReadingState(update.mock.calls[0][0],storage).preferences).toMatchObject({pdfZoomMode:"custom",pdfZoom:1.1});
    expect(local({pdfZoom:8}).preferences.pdfZoom).toBe(3);
    expect(local({pdfZoom:0}).preferences.pdfZoom).toBe(.5);
  });
  it("round trips both PDF formats alongside legacy EPUB notes without leaking other fields",()=>{
    const md = [box,epub,text].reduce(appendAnnotation,"前言\r\n");
    expect(parseAnnotations(md)).toMatchObject([box,epub,text]);
    expect(md.match(/"spine"/g)).toHaveLength(1);
    const edited = changeAnnotation(md,box,"新想法");
    expect(parseAnnotations(changeAnnotation(edited,epub,null))).toMatchObject([{...box,thought:"新想法"},text]);
  });
  it("skips malformed pages and invalid normalized coordinates without losing adjacent entries",()=>{
    for (const bad of [{page:0},{page:1.1},{kind:"other"},{rect:[0,1,1,1]},{rect:[-.1,0,1,1]},
      {rect:[0,0,0,1]},{rect:[0,0,1]},{rect:[0,0,"1",1]},{rect:[.1,0,1,.5]},
      {kind:"pdf-text",rects:[]},{kind:"pdf-text",rects:[[0,0,1,1],null]}]) {
      const note = {...box,...bad} as Annotation;
      expect(()=>appendAnnotation("",note)).toThrow();
      expect(parseAnnotations(appendAnnotation(`> 失效\n<!-- team-core-loc: ${JSON.stringify(note)} -->\n`,text))).toMatchObject([text]);
    }
  });
  it("clips selections to the page and is independent of zoom and screen position",()=>{
    const r = (x:number,y:number,w:number,h:number)=>({left:x,top:y,width:w,height:h,right:x+w,bottom:y+h} as DOMRectReadOnly);
    expect(normalizedRect(r(10,-50,100,200),r(0,0,60,170))).toEqual([0,.25,.5,.75]);
    expect(normalizedRect(r(0,0,200,400),r(0,100,100,300))).toEqual([0,.25,.5,.75]);
    expect(normalizedRect(r(0,0,200,400),r(200,0,2,2))).toBeUndefined();
  });
  it("groups only my excerpts by page and reading order",()=>{
    const me = {author:"Alice",scope:"private" as const,path:"mine.md"};
    const draft = annotationDraft([{...me,...box},{...me,...text},{...me,...box,page:2},{...me,...box,author:"Bob",thought:"他人"}],"Alice");
    expect(draft).toBe("## 第 2 页\n\n> 框选区域\n\n看图\n\n> 潮汐\n> 记录\n\n读后感\n\n## 第 6 页\n\n> 框选区域\n\n看图\n");
  });
  it("persists page and in-page offset alongside EPUB progress, notifying live subscribers",async()=>{
    const update = vi.fn().mockResolvedValue(undefined);
    const storage = {update} as unknown as SerializedPluginData;
    const state = new ReadingState({readingProgress:{"a.epub":{spineIndex:1,ratio:.5,spineCount:4}}},storage);
    const listener = vi.fn();
    state.subscribe(listener);
    await state.savePdf("b.PDF",3,.15,12);
    expect(listener).toHaveBeenCalledWith("b.PDF");
    const restored = new ReadingState(update.mock.calls[0][0],storage);
    expect(restored.get("b.PDF")).toMatchObject({page:3,ratio:.15,pageCount:12});
    expect(progressLabel(restored.get("b.PDF"))).toBe("25%");
    expect(progressLabel(restored.get("a.epub"))).toBe("38%");
  });
});
