import { describe, expect, it, vi } from "vitest";
import { groupNotes, peerThreads, type Note } from "../src/book-annotations";
import { paperStyle, ReadingState } from "../src/reading-state";
import type { SerializedPluginData } from "../src/persistence";

describe("reading comfort",()=>{
  it.each(["white","paper","green","night"])("restores %s and the matching PDF filter",async value=>{
    const update = vi.fn().mockResolvedValue(undefined);
    const storage = {update} as unknown as SerializedPluginData;
    const state = new ReadingState({},storage);
    await state.configure({paper:paperStyle(value).paper,font:"serif",indent:true,margin:22});
    const saved = new ReadingState(update.mock.calls[0][0],storage);
    expect(saved.preferences).toMatchObject({paper:value,pdfDarkFilter:value==="night",font:"serif",indent:true,margin:22});
  });
  it("migrates legacy dark mode and rejects arbitrary style values",()=>{
    const state = new ReadingState({readingPreferences:{font:"bad",pdfDarkFilter:true,margin:300,indent:"false"}},{} as SerializedPluginData);
    expect(state.preferences).toMatchObject({paper:"night",font:"default",margin:40,indent:false});
  });
});

const base:Note = {spine:1,start:0,end:2,quote:"海岸",thought:"潮水",author:"乙",scope:"public",chapter:"第一章",path:"乙.md",id:"a",created:"",color:"green"};
describe("reading together",()=>{
  it("groups peer thoughts by anchor without counting my notes, private notes or blank highlights",()=>{
    const threads = peerThreads([base,{...base,author:"丙"},{...base,author:"我"},{...base,scope:"private"},{...base,thought:""},{...base,start:8,end:10}],"我");
    expect([...threads.values()].map(g=>g.length)).toEqual([2,1]);
  });
  it("orders chapters and offsets, preserves personal notes and filters thoughts",()=>{
    const notes:Note[] = [{...base,start:9,end:11,thought:""},base,{...base,spine:0,author:"我",scope:"private"}];
    expect([...groupNotes(notes,"我",false,false,false).keys()]).toEqual([0]);
    const all = groupNotes(notes,"我",true,false,false);
    expect([...all.keys()]).toEqual([0,1]);
    expect(all.get(1)).toEqual([base,notes[0]]);
    expect(groupNotes(notes,"我",true,true,false).get(1)).toEqual([base]);
  });
  it("orders PDF notes by page and then by original vertical position",()=>{
    const pdf = (page:number,y:number):Note=>({...base,kind:"pdf-text",page,rects:[[.1,y,.3,.05]]});
    const groups = groupNotes([pdf(4,.8),pdf(1,.2),pdf(4,.3),base],"我",true,false,true);
    expect([...groups.keys()]).toEqual([1,4]);
    expect(groups.get(4)).toEqual([pdf(4,.3),pdf(4,.8)]);
    expect([...peerThreads([pdf(1,.201),pdf(1,.202),pdf(1,.6),pdf(2,.2)],"我").values()].map(t=>t.length)).toEqual([2,1,1]);
  });
});
