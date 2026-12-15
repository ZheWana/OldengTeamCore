import { describe, expect, it, vi } from "vitest";
import { ActiveReading, chapterPosition, durationLabel, immersive, pdfPageText, ReaderJumps, searchBook, type SearchHit } from "../src/reader-tools";

describe("reading time", () => {
  it("keeps partial minutes but never credits idle or hidden time", () => {
    const clock = new ActiveReading();
    clock.sample(0,true,true);
    expect(clock.sample(30000,false)).toBe(0);
    expect(clock.sample(180000,true)).toBe(0);
    expect(clock.sample(300000,true,true)).toBe(0);
    expect(clock.sample(330000,true)).toBe(1);
    expect(clock.sample(550000,true)).toBe(0);
    expect(clock.sample(600000,true,true)).toBe(0);
    expect(clock.sample(630000,true)).toBe(1);
  });
  it("caps a delayed timer and extends the window only on activity", () => {
    const clock = new ActiveReading();
    clock.sample(10,true,true);
    clock.sample(50010,true,true);
    expect(clock.sample(60100,true)).toBe(1);
    expect(clock.sample(900000,true)).toBe(0);
    expect(durationLabel(72)).toBe("1 小时 12 分");
    expect(durationLabel(15)).toBe("15 分钟");
  });
});

describe("reader navigation", () => {
  it("swaps page and offset when comparing two locations", () => {
    const jumps = new ReaderJumps();
    const from = {index:1,ratio:.23,left:44}, to = {index:7,ratio:.75};
    expect(jumps.exchange(from)).toBeUndefined();
    expect(jumps.exchange(to)).toEqual(from);
    expect(jumps.exchange(from)).toEqual(to);
    expect(chapterPosition(.625,4)).toEqual({index:2,ratio:.5});
    expect(chapterPosition(1,4)).toEqual({index:3,ratio:1});
  });
  it("starts compact, ignores edge taps, toggles centrally and clears tools on selection", () => {
    expect(immersive(false,"open")).toBe(false);
    expect(immersive(true,"open")).toBe(true);
    expect(immersive(true,"tap",true,.08)).toBe(true);
    expect(immersive(true,"tap",true,.5)).toBe(false);
    expect(immersive(true,"tap",false,.9)).toBe(false);
    expect(immersive(true,"select",false)).toBe(true);
  });
});

describe("search in a book", () => {
  const resume = () => Promise.resolve();
  it("keeps literal EPUB offsets and streams results in spine order", async () => {
    const hits: SearchHit[] = [];
    await searchBook(2,i=>Promise.resolve(["İ🌊海.A 海.a","海.a"][i]),"海.a",new AbortController().signal,h=>hits.push(h),resume);
    expect(hits.map(h=>[h.index,h.start,h.match])).toEqual([[0,3,"海.A"],[0,7,"海.a"],[1,0,"海.a"]]);
  });
  it("skips PDF structure markers and empty scanned pages", async () => {
    const hits: SearchHit[] = [];
    const text = pdfPageText({items:[{type:"begin"},{str:"The",hasEOL:true},{str:"tide"}]});
    await searchBook(2,i=>Promise.resolve(i?text:""),"the tide",new AbortController().signal,h=>hits.push(h),resume);
    expect(hits).toMatchObject([{index:1,match:"The tide"}]);
  });
  it("discards the in-flight page and stops reading after cancellation", async () => {
    const abort = new AbortController(), emit = vi.fn();
    const load = vi.fn(()=>{abort.abort();return Promise.resolve("old");});
    await searchBook(4,load,"old",abort.signal,emit,resume);
    expect(load).toHaveBeenCalledOnce();
    expect(emit).not.toHaveBeenCalled();
  });
  it("yields and cancels within a long chapter", async () => {
    const abort = new AbortController(), emit = vi.fn();
    await searchBook(1,()=>Promise.resolve("a".repeat(500)),"a",abort.signal,emit,()=>{
      if (emit.mock.calls.length) abort.abort();
      return resume();
    });
    expect(emit.mock.calls.length).toBeGreaterThan(0);
    expect(emit.mock.calls.length).toBeLessThan(500);
  });
});
