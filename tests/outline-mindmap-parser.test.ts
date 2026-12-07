import { describe, expect, it } from "vitest";
import {
  OUTLINE_ROOT_ID,
  applyHeadingEditorText,
  composeHeadingEditorText,
  countOutlineStats,
  indentOutlineNode,
  insertOutlineChild,
  insertOutlineSiblingAfter,
  moveOutlineNode,
  moveOutlineNodeByOffset,
  outdentOutlineNode,
  parseOutlineMarkdown,
  removeOutlineNode,
  serializeOutlineMarkdown,
  splitHeadingEditorText,
  type OutlineNode
} from "../src/outline-mindmap-parser";

describe("outline-mindmap-parser", () => {
  it("parses frontmatter, headings, code fences, images, and attached notes losslessly", () => {
    const source = [
      "---",
      "title: 安装教程",
      "tags: [tutorial]",
      "---",
      "",
      "这是一段开头导语。",
      "",
      "## 1. 准备工作",
      "",
      "先下载最新安装包：",
      "",
      "```bash",
      "# 这不是标题，是代码块注释",
      "![[not-an-image.png]]",
      "echo ok",
      "```",
      "",
      "### 1.1 安装截图",
      "",
      "![[assets/tc-sha256-aaa.png]]",
      "",
      "点击右上角绿色按钮。",
      "",
      "![[assets/tc-sha256-bbb.png|第二步]]",
      "",
      "## 2. 完成配置",
      "",
      "大功告成！"
    ].join("\n");

    const doc = parseOutlineMarkdown(source);
    expect(doc.frontmatterLines).toEqual(["---", "title: 安装教程", "tags: [tutorial]", "---"]);
    expect(doc.baseHeadingLevel).toBe(2);
    expect(doc.preambleBody).toBe("这是一段开头导语。");
    expect(doc.children).toHaveLength(2);
    expect(doc.children[0].title).toBe("1. 准备工作");
    expect(doc.children[0].note).toContain("# 这不是标题，是代码块注释");
    expect(doc.children[0].children).toHaveLength(1);

    const sub = doc.children[0].children[0];
    expect(sub.title).toBe("1.1 安装截图");
    expect(sub.children).toHaveLength(2);
    expect(sub.children[0].kind).toBe("image");
    expect(sub.children[0].imageTarget).toBe("assets/tc-sha256-aaa.png");
    expect(sub.children[0].note).toBe("点击右上角绿色按钮。");
    expect(sub.children[1].title).toBe("第二步");

    expect(countOutlineStats(doc)).toEqual({ headings: 3, images: 2 });

    const serialized = serializeOutlineMarkdown(doc);
    expect(serialized).toBe(`${source}\n`);
  });

  it("moves images and headings with automatic heading level adjustment and cycle protection", () => {
    const doc = parseOutlineMarkdown([
      "## 第一章",
      "",
      "![[assets/step1.png]]",
      "",
      "步骤 1 说明",
      "",
      "![[assets/step2.png]]",
      "",
      "步骤 2 说明",
      "",
      "## 第二章",
      "",
      "第二章正文"
    ].join("\n"));

    const ch1 = doc.children[0];
    const ch2 = doc.children[1];
    const img1 = ch1.children[0];
    const img2 = ch1.children[1];

    // Reorder step 2 before step 1: its attached note travels with it!
    expect(moveOutlineNode(doc, img2.id, img1.id, "before")).toBe(true);
    expect(ch1.children.map((n) => n.imageTarget)).toEqual(["assets/step2.png", "assets/step1.png"]);
    expect(ch1.children[0].note).toBe("步骤 2 说明");

    // Drag ch2 inside ch1 -> becomes ### 第二章!
    expect(moveOutlineNode(doc, ch2.id, ch1.id, "inside")).toBe(true);
    // Cannot drop ch1 into its own descendant ch2
    expect(moveOutlineNode(doc, ch1.id, ch2.id, "inside")).toBe(false);

    const out = serializeOutlineMarkdown(doc);
    expect(out).toContain("### 第二章\n\n第二章正文");
    expect(out.indexOf("assets/step2.png")).toBeLessThan(out.indexOf("assets/step1.png"));
  });

  it("supports sibling/child insertion, deletion, and root insertion", () => {
    const doc = parseOutlineMarkdown("");
    const h1: OutlineNode = { id: "h1", kind: "heading", title: "第一步", note: "", children: [] };
    const h2: OutlineNode = { id: "h2", kind: "heading", title: "第二步", note: "", children: [] };
    const sub: OutlineNode = { id: "sub", kind: "heading", title: "细节", note: "补充说明", children: [] };

    expect(insertOutlineChild(doc, OUTLINE_ROOT_ID, h1)).toBe(true);
    expect(insertOutlineSiblingAfter(doc, "h1", h2)).toBe(true);
    expect(insertOutlineChild(doc, "h1", sub)).toBe(true);

    expect(serializeOutlineMarkdown(doc)).toBe(
      "## 第一步\n\n### 细节\n\n补充说明\n\n## 第二步\n"
    );

    expect(removeOutlineNode(doc, "sub")?.id).toBe("sub");
    expect(serializeOutlineMarkdown(doc)).toBe("## 第一步\n\n## 第二步\n");
  });

  it("splits unified heading editor text into title, body note, and extracted image child nodes", () => {
    const raw = [
      "安装插件",
      "先打开设置页",
      "![[assets/tc-sha256-111.png]]",
      "点击启用按钮",
      "![[assets/tc-sha256-222.png|重启界面]]"
    ].join("\n");

    const parsed = splitHeadingEditorText(raw);
    expect(parsed.title).toBe("安装插件");
    expect(parsed.note).toBe("先打开设置页");
    expect(parsed.extractedImages).toHaveLength(2);
    expect(parsed.extractedImages[0].imageTarget).toBe("assets/tc-sha256-111.png");
    expect(parsed.extractedImages[0].note).toBe("点击启用按钮");
    expect(parsed.extractedImages[1].title).toBe("重启界面");
  });

  it("supports keyboard reorder, indent (demote), and outdent (promote)", () => {
    const doc = parseOutlineMarkdown("## A\n\n## B\n\n## C\n");
    const bId = doc.children[1].id;
    const cId = doc.children[2].id;

    expect(moveOutlineNodeByOffset(doc, cId, -1)).toBe(true);
    expect(doc.children.map((n) => n.title)).toEqual(["A", "C", "B"]);

    expect(indentOutlineNode(doc, bId)).toBe(true);
    expect(doc.children.map((n) => n.title)).toEqual(["A", "C"]);
    expect(doc.children[1].children.map((n) => n.title)).toEqual(["B"]);

    expect(outdentOutlineNode(doc, bId)).toBe(true);
    expect(doc.children.map((n) => n.title)).toEqual(["A", "C", "B"]);
  });

  it("round-trips interleaved prose and images via composeHeadingEditorText / applyHeadingEditorText without losing sub-headings", () => {
    const doc = parseOutlineMarkdown([
      "## 安装步骤",
      "",
      "先打开设置页",
      "",
      "![[assets/step1.png]]",
      "",
      "再点这里",
      "",
      "### 子章节"
    ].join("\n"));

    const h = doc.children[0];
    const composed = composeHeadingEditorText(h);
    expect(composed).toBe("安装步骤\n\n先打开设置页\n\n![[assets/step1.png]]\n\n再点这里");

    const edited = `${composed}\n\n![[assets/step2.png]]\n\n最后完成`;
    expect(applyHeadingEditorText(h, edited)).toBe(true);
    expect(h.children.map((c) => c.kind)).toEqual(["image", "image", "heading"]);
    expect(h.children[1].imageTarget).toBe("assets/step2.png");
    expect(h.children[1].note).toBe("最后完成");
    expect(h.children[2].title).toBe("子章节");
  });
});
