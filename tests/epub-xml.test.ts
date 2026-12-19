import { describe, expect, it, vi } from "vitest";
import { DOMParser } from "linkedom";
import { Parser } from "htmlparser2";
import { parseEpubXml, repairEpubXml } from "../src/epub-xml";

// linkedom tolerates malformed XML unlike the native reader. Exercise the
// recovery pass directly here and the strict/retry path in desktop E2E.
const repaired = (xml: string) => new DOMParser().parseFromString(repairEpubXml(xml), "application/xml");

describe("EPUB character recovery", () => {
  it.each([
    ["A & B < 3 > 1", "A & B < 3 > 1"],
    ["a<b && c>d; x<=y; 1 < 2 < 3", "a<b && c>d; x<=y; 1 < 2 < 3"],
    ["<a reader's note] <中文说明]", "<a reader's note] <中文说明]"],
    ["&nbsp;&mdash;&hellip;&copy;&NotEqualTilde;", "\u00a0—…©≂̸"],
    ["&notDefined; &amp;lt; &gt; &#65; &#x1F680;", "&notDefined; &lt; > A 🚀"],
    ["&lt;tag&gt; ]]> &amp;#60;", "<tag> ]]> &#60;"],
    ["A\u0000B\u000bC&#0;&#xD800;&#1114112;", "A�B�C���"],
  ])("retains prose: %s", (input, expected) => {
    expect(repaired(`<p>${input}</p>`).documentElement.textContent).toBe(expected);
  });

  it("preserves quoted attributes, namespace prefixes, anchors and mixed content", () => {
    const xml = `<body xmlns:x="urn:note"><p id='one'>R&D <em>红 & 蓝</em><a x:href="a?x=1&y=2" title='1 < 2 > 0 &apos;&quot;'>next</a></p></body>`;
    const doc = repaired(xml);
    expect(doc.querySelector("p")?.getAttribute("id")).toBe("one");
    expect(doc.querySelector("em")?.textContent).toBe("红 & 蓝");
    // linkedom's XML getAttribute returns escaped strings. Check decoded attributes at the tokenizer.
    const links: Record<string, string>[] = [];
    new Parser({ onopentag(name, attrs) { if (name === "a") links.push(attrs); } }, { xmlMode: true }).end(repairEpubXml(xml));
    expect(links).toEqual([{ "x:href": "a?x=1&y=2", title: `1 < 2 > 0 '"` }]);
  });

  it("leaves comments, processing instructions and CDATA literal", () => {
    const prefix = `<?xml version="1.0"?><!DOCTYPE html><html><!-- A & < --><?test ok?><![CDATA[<b>&nbsp;</b>]]>`;
    expect(repairEpubXml(`${prefix}R&D</html>`)).toBe(`${prefix}R&amp;D</html>`);
  });

  it("does not introduce markup from named or numeric references", () => {
    const root = repaired(`<p title="&quot; onclick=&quot;bad">&LT;img src=x&GT; &#60;script&#62;</p>`).documentElement;
    expect(root.children.length).toBe(0);
    expect(root.hasAttribute("onclick")).toBe(false);
    expect(root.textContent).toBe("<img src=x> <script>");
  });

  it("blocks entity declarations before parsing and never retries well-formed XML", () => {
    vi.stubGlobal("DOMParser", DOMParser);
    const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
    try {
      expect(() => parseEpubXml('<!DOCTYPE p [<!ENTITY custom "text">]><p>&custom;</p>', "c.xhtml")).toThrow("自定义实体");
      expect(parse).not.toHaveBeenCalled();
      const valid = "<p><![CDATA[&nbsp;]]>a &amp; b</p>";
      parseEpubXml(valid, "c.xhtml");
      expect(parse).toHaveBeenCalledExactlyOnceWith(valid, "application/xml");
    } finally { parse.mockRestore(); vi.unstubAllGlobals(); }
  });
});
