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
  it("chunks long text and blocks", () => {
    expect(chunkText("a".repeat(4500)).map((s) => s.length)).toEqual([2000, 2000, 500]);
    const b = markdownToBlocks("x".repeat(4001));
    expect(b[0]!.paragraph.rich_text).toHaveLength(3);
    expect(chunkBlocks(Array(250).fill(0)).map((c) => c.length)).toEqual([100, 100, 50]);
  });
});
