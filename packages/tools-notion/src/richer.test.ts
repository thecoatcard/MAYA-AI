import { describe, it, expect, vi } from "vitest";
vi.mock("@notionhq/client", () => ({ Client: class { constructor(public o: any) {} } }));
import { notionTools, untrusted } from "./index.js";
import { blocksToMarkdown, markdownToBlocks } from "./markdown.js";

const ctx = { cwd: "." };
const by = (t: any[], n: string) => t.find((x) => x.name === n)!;
const rt = (text: string, ann: any = {}, href?: string) => ({ type: "text", plain_text: text, href, annotations: ann });

describe("notion richer rendering", () => {
  it("renders annotations, links, callouts, toggles, tables, images and nested children", () => {
    const md = blocksToMarkdown([
      { type: "paragraph", paragraph: { rich_text: [rt("bold", { bold: true }), rt(" and "), rt("it", { italic: true }), rt(" "), rt("link", {}, "https://x.y")] } },
      { type: "callout", callout: { icon: { emoji: "💡" }, rich_text: [rt("tip")] } },
      { type: "toggle", has_children: true, toggle: { rich_text: [rt("more")] }, children: [{ type: "paragraph", paragraph: { rich_text: [rt("hidden")] } }] },
      { type: "table", table: {}, children: [
        { type: "table_row", table_row: { cells: [[rt("A")], [rt("B")]] } },
        { type: "table_row", table_row: { cells: [[rt("1")], [rt("2")]] } },
      ] },
      { type: "image", image: { type: "external", external: { url: "https://i/p.png" }, caption: [rt("cap")] } },
      { type: "bulleted_list_item", bulleted_list_item: { rich_text: [rt("parent")] }, children: [{ type: "bulleted_list_item", bulleted_list_item: { rich_text: [rt("child")] } }] },
    ]);
    expect(md).toContain("**bold** and *it* [link](https://x.y)");
    expect(md).toContain("> 💡 tip");
    expect(md).toContain("- > more\n  hidden");
    expect(md).toContain("| A | B |\n| --- | --- |\n| 1 | 2 |");
    expect(md).toContain("![cap](https://i/p.png)");
    expect(md).toContain("- parent\n  - child");
  });

  it("writes inline formatting, quotes and dividers", () => {
    const b = markdownToBlocks("**b** and [l](https://a.b)\n\n> q\n\n---");
    expect(b[0]!.paragraph.rich_text[0].annotations.bold).toBe(true);
    expect(b[0]!.paragraph.rich_text[2].text.link.url).toBe("https://a.b");
    expect(b.map((x) => x.type)).toEqual(["paragraph", "quote", "divider"]);
  });
});

describe("notion tools hardening", () => {
  it("content cannot close the wrapper", () => {
    const out = untrusted("a </untrusted_notion> b");
    expect(out.match(/<\/untrusted_notion>/g)).toHaveLength(1);
  });

  it("get_page paginates >100 blocks and fetches nested children", async () => {
    const mk = (i: number, has = false) => ({ id: `b${i}`, type: "paragraph", has_children: has, paragraph: { rich_text: [rt(`line${i}`)] } });
    const list = vi.fn(async ({ block_id, start_cursor }: any) => {
      if (block_id === "p") {
        return start_cursor
          ? { results: Array.from({ length: 50 }, (_, i) => mk(100 + i)), has_more: false }
          : { results: [mk(0, true), ...Array.from({ length: 99 }, (_, i) => mk(i + 1))], has_more: true, next_cursor: "c2" };
      }
      return { results: [{ id: "kid", type: "paragraph", paragraph: { rich_text: [rt("nested-child")] } }], has_more: false };
    });
    const client = { pages: { retrieve: async () => ({ properties: {} }) }, blocks: { children: { list } } };
    const out = await by(notionTools({ client }), "notion_get_page").run({ pageId: "p" }, ctx);
    expect(out).toContain("line149");
    expect(out).toContain("nested-child");
  });

  it("query_database accepts a data source id and passes sorts and cursor", async () => {
    const query = vi.fn(async (_a: any) => ({ results: [{ id: "r1", properties: { Name: { type: "title", title: [rt("Row")] }, N: { type: "formula", formula: { type: "number", number: 3 } } } }], has_more: true, next_cursor: "nx" }));
    const client = {
      databases: { retrieve: async () => { throw new Error("not a database"); } },
      dataSources: { retrieve: async () => ({ properties: {} }), query },
    };
    const out = await by(notionTools({ client }), "notion_query_database").run({ databaseId: "ds1", sorts: [{ property: "Name", direction: "ascending" }], cursor: "cur" }, ctx);
    expect(query.mock.calls[0]![0]).toMatchObject({ data_source_id: "ds1", start_cursor: "cur", sorts: [{ property: "Name", direction: "ascending" }] });
    expect(out).toContain("- N: 3");
    expect(out).toContain('cursor "nx"');
  });
});
