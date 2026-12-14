import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BookLookup } from "../src/book-lookup";
import { DOMParser } from "linkedom";
import { bookQueries,cleanEbookFilename } from "../src/book-title";

const response = (json: unknown, status = 200) => ({json,status,headers:{"content-type":"image/jpeg"},arrayBuffer:new Uint8Array([1,2,3]).buffer});
const suggestion = {id:"123",title:"海岸",type:"b",author_name:"林一 / 林二",pic:"https://img9.doubanio.com/cover.jpg"};
const fallback = {docs:[{key:"/works/OL73W",title:"海岸",subject:["随笔","航海"],author_name:["甲"],cover_i:73}]};

describe("book lookup",()=>{
  beforeEach(()=>{ vi.stubGlobal("window",globalThis); });
  afterEach(()=>vi.unstubAllGlobals());
  it("selects an exact book, keeps Douban authors, uses a File and fills missing categories",async()=>{
    const request=vi.fn(async (url:string)=>url.includes("subject_suggest") ? response([{...suggestion,title:"其他"},suggestion]) :
      url===suggestion.pic ? response(null) : response(fallback));
    const book=await new BookLookup(request).find("《海岸》",true);
    expect(book).toMatchObject({title:"海岸",authors:["林一","林二"],categories:["随笔","航海"],sourceUrl:"https://book.douban.com/subject/123/"});
    expect(book.cover).toBeInstanceOf(File);
    expect(book.cover?.name).toBe("cover.jpg");
    expect(request.mock.calls[0][0]).toContain(encodeURIComponent("海岸"));
  });
  it("falls back by ISBN on a blocked suggestion service and skips an unneeded cover",async()=>{
    const request=vi.fn(async (url:string)=>url.includes("subject_suggest") ? response(null,403) : response(fallback));
    const book=await new BookLookup(request).find("978-0-306-40615-7",false);
    expect(book).toMatchObject({sourceUrl:"https://openlibrary.org/works/OL73W",authors:["甲"]});
    expect(request.mock.calls.map(([url])=>new URL(url).hostname)).toEqual(["book.douban.com","openlibrary.org","www.googleapis.com"]);
    expect(request.mock.calls[1][0]).toContain("isbn=9780306406157");
  });
  it("rejects unrelated enrichment and does not fetch third-party image URLs",async()=>{
    const request=vi.fn(async (url:string)=>url.includes("subject_suggest") ? response([{...suggestion,pic:"https://other.invalid/x"}]) :
      response({docs:[{...fallback.docs[0],title:"另一部书"}]}));
    const result=await new BookLookup(request).find("海岸",true);
    expect(result.categories).toEqual([]);
    expect(result.cover).toBeUndefined();
    expect(request.mock.calls.map(([url])=>new URL(url).hostname)).toEqual(["book.douban.com","book.douban.com","openlibrary.org","www.googleapis.com"]);
  });
  it("does not invent an ISBN match or merge a different edition's rating on title fallback",async()=>{
    vi.stubGlobal("DOMParser",DOMParser);
    const request=vi.fn(async(url:string)=>{
      if(url.includes("subject_suggest")) return response([suggestion]);
      if(url.includes("/subject/")) return {...response(null),text:'<div id="info">ISBN: 9780000000002</div><span class="rating_num">9.1</span>'};
      if(url.includes("title=")) return response(fallback);
      return response(null);
    });
    const book=await new BookLookup(request).find("海岸",false,"9780306406157");
    expect(book.sourceUrl).toContain("openlibrary.org");
    expect(book.rating).toBeUndefined();
    expect(request.mock.calls.filter(([url])=>url.includes("/subject/"))).toHaveLength(1);
  });
  it("preserves book edition in title while removing nationality/download noise and generating ordered queries",()=>{
    expect(cleanEbookFilename("以交易为生（原书第2版）（【美】亚历山大·埃尔德）_(Z-Library, 1lib.sk).pdf")).toEqual({title:"以交易为生（原书第2版）",authors:["亚历山大·埃尔德"]});
    expect(bookQueries("[美]海岸：旅行与随笔_(第六版)_高清扫描版_完整版_z-lib.epub","978-0-306-40615-7")).toEqual(["9780306406157","海岸：旅行与随笔 (第六版)","海岸：旅行与随笔","海岸"]);
  });
  it("extracts Douban detail rows, rating, long intro and tags",async()=>{
    vi.stubGlobal("DOMParser",DOMParser);
    const html='<div id="info"><span>出版社:</span> 海洋<br>出版年：2026-03<br>ISBN: 9780306406157<br>页数: 213</div><div id="link-report"><div class="intro">短</div><div class="all"><p class="intro">长简介</p></div></div><span class="rating_num">8.6</span><div id="db-tags-section"><a class="tag">旅行</a></div>';
    const request=vi.fn(async(url:string)=>url.includes("subject_suggest")?response([suggestion]):{...response(null),text:html});
    expect(await new BookLookup(request).find("海岸",false)).toMatchObject({rating:"8.6",publisher:"海洋",pubdate:"2026-03",pages:"213",isbn:"9780306406157",summary:"长简介",categories:["旅行"]});
    expect(request.mock.calls[1][0]).toBe("https://book.douban.com/subject/123/");
  });
  it("uses Google Books after misses for both ISBN and full title",async()=>{
    const request=vi.fn(async(url:string)=>response(decodeURIComponent(url).includes("intitle:海岸&")?{items:[{id:"water",volumeInfo:{title:"海岸",authors:["海生"],pageCount:100,publishedDate:"2007",publisher:"海洋",description:"简介",categories:["旅行"]}}]}:null));
    const result=await new BookLookup(request).find("海岸：旅行",false,"9780306406157");
    expect(result).toMatchObject({title:"海岸",authors:["海生"],pages:"100",sourceUrl:"https://books.google.com/books?id=water"});
    expect(request.mock.calls.filter(([url])=>url.includes("subject_suggest")).map(([url])=>new URL(url).searchParams.get("q"))).toEqual(["9780306406157","海岸：旅行","海岸"]);
  });
  it("matches Douban edition-suffixed titles and prefers matching edition when querying '以交易为生（原书第2版）'",async()=>{
    vi.stubGlobal("DOMParser",DOMParser);
    const html='<div id="info"><span>出版社:</span> 机械工业出版社<br>出版年: 2017-8<br>页数: 372<br>ISBN: 9787111569725</div><span class="rating_num">8.6</span>';
    const request=vi.fn(async(url:string)=>url.includes("subject_suggest")
      ? response([
          {id:"11111111",title:"以交易为生 (第1版)",type:"b",author_name:"[美] 亚历山大·埃尔德"},
          {id:"27093851",title:"以交易为生 (第2版)",type:"b",author_name:"[美] 亚历山大·埃尔德",pic:"https://img3.doubanio.com/cover.jpg"},
          {id:"36924845",title:"以交易为生 II",type:"b",author_name:"[美] 亚历山大·埃尔德"}
        ])
      : url.includes("/subject/27093851/") ? {...response(null),text:html} : response(null));
    const book=await new BookLookup(request).find("以交易为生（原书第2版）",false);
    expect(book).toMatchObject({title:"以交易为生 (第2版)",isbn:"9787111569725",rating:"8.6",pages:"372",publisher:"机械工业出版社",sourceUrl:"https://book.douban.com/subject/27093851/"});
  });
  it("handles offline and malformed responses without losing partial matches",async()=>{
    const request=vi.fn(async (url:string)=>{if(url.includes("subject_suggest")) return response([suggestion]);throw new Error("offline");});
    expect((await new BookLookup(request).find("海岸",true)).title).toBe("海岸");
    await expect(new BookLookup(async()=>response({docs:null})).find("海岸",true)).rejects.toThrow("未查到书目");
    await expect(new BookLookup(request).find(" ",false)).rejects.toThrow("请先填写");
  });
});
