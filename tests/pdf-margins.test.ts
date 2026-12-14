import { expect, it } from "vitest";
import { detectMargins, stageRect } from "../src/pdf-margins";
import { ReadingState } from "../src/reading-state";
import { SerializedPluginData } from "../src/persistence";

function sheet(left:number, top:number, w:number, h:number, paper=255) {
  const data = new Uint8ClampedArray(100*200*4).fill(paper);
  for (let y=top;y<top+h;y++) data.fill(0,(100*y+left)*4,(100*y+left+w)*4);
  return detectMargins({data,width:100,height:200});
}

it.each([255,232])("keeps breathing space on %i paper",paper=>{
  const crop = sheet(20,30,60,120,paper);
  [.182,.132,.636,.636].forEach((n,i)=>expect(crop[i]).toBeCloseTo(n));
});

it.each([[0,0,0,0],[0,0,100,200],[3,10,94,180],[30,30,15,40],[0,0,80,180],[1,1,98,198]])("leaves ambiguous or narrow page intact (%i,%i,%i,%i)",(x,y,w,h)=>{
  expect(sheet(x,y,w,h)).toEqual([0,0,1,1]);
});

it("maps a mark back to original page coordinates after asymmetric clipping",()=>{
  const [left,top,width,height] = stageRect([.15,.1,.6,.8]);
  const x = (.33-.15)/.6, y = (.54-.1)/.8;
  expect((x-left)/width).toBeCloseTo(.33);
  expect((y-top)/height).toBeCloseTo(.54);
  expect(.18/width).toBeCloseTo(.108);
  expect(.12/height).toBeCloseTo(.096);
});

it("persists both switches independently and ignores invalid legacy data",async()=>{
  let saved: unknown = {readingPreferences:{pdfAutoCrop:"false",pdfDarkFilter:1}};
  const store = new SerializedPluginData(saved,async data=>{ saved=data; });
  const state = new ReadingState(saved,store);
  expect(state.preferences).toMatchObject({pdfAutoCrop:false,pdfDarkFilter:false});
  await state.configure({pdfAutoCrop:true});
  await state.configure({pdfDarkFilter:true});
  const reopened = new ReadingState(saved,store);
  expect(reopened.preferences).toMatchObject({pdfAutoCrop:true,pdfDarkFilter:true});
  await reopened.configure({pdfAutoCrop:false});
  expect(new ReadingState(saved,store).preferences).toMatchObject({pdfAutoCrop:false,pdfDarkFilter:true});
});
