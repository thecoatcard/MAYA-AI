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
      { type: "table", table: { has_column_header: true }, children: [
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

  it("CX06: reports nested read limits and broken cursor before presenting available content", async () => {
    const list = vi.fn(async ({ block_id }: { block_id: string }) => {
      const depth = Number(block_id.slice(1));
      return { results: [{ id: `b${depth + 1}`, type: "paragraph", has_children: true,
        paragraph: { rich_text: [rt(`level-${depth}`)] } }], has_more: depth === 2, next_cursor: null };
    });
    const client = { pages: { retrieve: async () => ({ properties: {} }) }, blocks: { children: { list } } };
    const out = await by(notionTools({ client }), "notion_get_page").run({ pageId: "b0" }, ctx);
    expect(out).toContain("were not read beyond the configured nesting depth");
    expect(out).toContain("branch(es) could not be read completely");
    expect(out).toContain("level-4");
    expect(list).toHaveBeenCalledTimes(5);
  });
  it("CX08: asks for an explicit data source instead of silently querying the first", async () => {
    const query = vi.fn();
    const retrieve = vi.fn().mockResolvedValue({ data_sources: [{ id: "source-a" }, { id: "source-b" }] });
    const client = { databases: { retrieve, query }, dataSources: { query } };
    const t = by(notionTools({ client }), "notion_query_database");
    await expect(t.run({ databaseId: "db" }, ctx)).rejects.toThrow(/Select one.*source-a, source-b/);
    expect(query).not.toHaveBeenCalled();
  });
  it("CX10: stops an unconfirmed append, distinguishes durable and unattempted blocks, never retries", async () => {
    const append = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("fixture receipt lost"));
    const client = { blocks: { children: { append } } };
    const t = by(notionTools({ client }), "notion_append_blocks");
    const out = await t.run({ pageId: "p", markdown: Array.from({ length: 230 }, (_, i) => `- row ${i}`).join("\n") }, ctx);
    expect(out).toContain("100 of 230 block(s) confirmed");
    expect(out).toContain("delivery of 100 block(s) in the failed append is unconfirmed");
    expect(out).toContain("30 block(s) were not attempted");
    expect(out).not.toContain("fixture receipt");
    expect(append).toHaveBeenCalledTimes(2);
    await expect(t.run({ pageId: "p", markdown: "- first\n  - next\n    - too deep" }, ctx)).rejects.toThrow(/Nothing was written/);
    expect(append).toHaveBeenCalledTimes(2);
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
