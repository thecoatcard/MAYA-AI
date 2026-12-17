import { describe, it, expect } from "vitest";
import { markdownToBlocks, blocksToMarkdown, chunkText, chunkBlocks } from "./markdown.js";

describe("markdown", () => {
  const md = "# H1\n\nhello\nworld\n\n- a\n- [x] done\n- [ ] todo\n1. one\n2. two\n```ts\nconst a = 1;\n```";
  it("converts to blocks", () => {
    const b = markdownToBlocks(md);
    expect(b.map((x) => x.type)).toEqual(["heading_1", "paragraph", "bulleted_list_item", "to_do", "to_do", "numbered_list_item", "numbered_list_item", "code"]);
    expect(b[3]!.to_do.checked).toBe(true);
    expect(b[7]!.code.language).toBe("ts");
  });
  it("round trips", () => {
    const out = blocksToMarkdown(markdownToBlocks(md));
    expect(out).toContain("# H1");
    expect(out).toContain("- [x] done");
    expect(out).toContain("2. two");
    expect(out).toContain("```ts\nconst a = 1;\n```");
  });
  it("CX01: preserves mixed nested list hierarchy and sibling order", () => {
    const top = markdownToBlocks("- Parent\n  1. First\n    - [x] Inner\n  - Other\n- Sibling");
    expect(top).toHaveLength(2);
    const children = top[0]!.bulleted_list_item.children;
    expect(children.map((b: any) => b.type)).toEqual(["numbered_list_item", "bulleted_list_item"]);
    expect(children[0].numbered_list_item.children[0].to_do.checked).toBe(true);
    expect(blocksToMarkdown(top)).toBe("- Parent\n  1. First\n    - [x] Inner\n  - Other\n- Sibling");
  });
  it("CX02/CX03: imports actual table cells and never promotes a headerless first row", () => {
    const [b] = markdownToBlocks("| A | B |\n| --- | :---: |\n| text \\| with pipe | **bold** |");
    expect(b?.type).toBe("table");
    expect(b?.table.table_width).toBe(2);
    expect(b?.table.has_column_header).toBe(true);
    expect(b?.table.children[1].table_row.cells[0][0].text.content).toBe("text | with pipe");
    expect(b?.table.children[1].table_row.cells[1][0].annotations.bold).toBe(true);
    b!.table.has_column_header = false;
    const exported = blocksToMarkdown([b!]);
    expect(exported).toContain("<tr><td>A</td><td>B</td></tr>");
    expect(exported).not.toContain("<th");
    expect(exported).not.toContain("---");
  });
  it("CX04: parses tilde fences without interpreting inner markup and exports a safe fence", () => {
    const [code, after] = markdownToBlocks("~~~~js\n**literal**\n```\n~~~\n~~~~\nafter");
    expect(code?.type).toBe("code");
    expect(code?.code.language).toBe("js");
    expect(code?.code.rich_text[0].text.content).toBe("**literal**\n```\n~~~");
    expect(after?.type).toBe("paragraph");
    expect(blocksToMarkdown([code!])).toContain("````js");
  });
  it("chunks long text and blocks", () => {
    expect(chunkText("a".repeat(4500)).map((s) => s.length)).toEqual([2000, 2000, 500]);
    const b = markdownToBlocks("x".repeat(4001));
    expect(b[0]!.paragraph.rich_text).toHaveLength(3);
    expect(chunkBlocks(Array(250).fill(0)).map((c) => c.length)).toEqual([100, 100, 50]);
  });
});

it("keeps supplementary Unicode characters intact at the 2,000-unit boundary", () => {
  const text = "x".repeat(1999) + "😀" + "tail";
  const chunks = chunkText(text);
  expect(chunks).toEqual(["x".repeat(1999), "😀tail"]);
  expect(chunks.join("")).toBe(text);
  expect(chunks.every(chunk => chunk.length <= 2000)).toBe(true);
  expect(chunkText("😀😀", 2)).toEqual(["😀", "😀"]);
  expect(() => chunkText("😀", 1)).toThrow(RangeError);
});
