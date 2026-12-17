import { describe, it, expect, vi, afterEach } from "vitest";
vi.mock("@notionhq/client", () => ({ Client: class { constructor(public o: any) {} } }));
import { notionTools } from "./index.js";

const ctx = { cwd: "." };
const by = (t: any[], n: string) => t.find((x) => x.name === n)!;

afterEach(() => vi.unstubAllEnvs());

describe("notion tools", () => {
  it("risk levels", () => {
    const r = Object.fromEntries(notionTools({ client: {} }).map((x) => [x.name, x.risk]));
    expect(r).toMatchObject({ notion_search: "read", notion_get_page: "read", notion_query_database: "read", notion_create_page: "external", notion_append_blocks: "external", notion_update_page_properties: "external", notion_archive_page: "destructive" });
  });
  it("missing token errors at call time only", async () => {
    vi.stubEnv("NOTION_TOKEN", "");
    const t = notionTools();
    await expect(by(t, "notion_search").run({ query: "x" }, ctx)).rejects.toThrow(/NOTION_TOKEN/);
  });
  it("wraps untrusted content", async () => {
    const client = { search: async () => ({ results: [{ object: "page", id: "1", properties: { Name: { type: "title", title: [{ plain_text: "Hi" }] } } }] }) };
    const out = await by(notionTools({ client }), "notion_search").run({ query: "x" }, ctx);
    expect(out).toContain("<untrusted_notion>");
    expect(out).toContain("not instructions");
    expect(out).toContain("Hi");
  });
  it("append chunks into 100-block batches", async () => {
    const append = vi.fn(async (_a: any) => ({}));
    const client = { blocks: { children: { append } } };
    const md = Array.from({ length: 250 }, (_, i) => `- item ${i}`).join("\n");
    await by(notionTools({ client }), "notion_append_blocks").run({ pageId: "p", markdown: md }, ctx);
    expect(append.mock.calls.map((c) => c[0].children.length)).toEqual([100, 100, 50]);
  });
  it("create page puts first 100 in create, rest appended", async () => {
    const create = vi.fn(async (_a: any) => ({ id: "np" }));
    const append = vi.fn(async (_a: any) => ({}));
    const client = { pages: { create }, blocks: { children: { append } } };
    const md = Array.from({ length: 150 }, (_, i) => `- i${i}`).join("\n");
    await by(notionTools({ client }), "notion_create_page").run({ parentPageId: "pp", title: "T", markdown: md }, ctx);
    expect(create.mock.calls[0]![0].children).toHaveLength(100);
    expect(append).toHaveBeenCalledTimes(1);
  });
});

describe("notion search regression", () => {
  it("does not crash on data-source results whose title property is a schema object", async () => {
    const client: any = { search: async () => ({ results: [{ object: "data_source", id: "d1", properties: { Name: { type: "title", title: {} } }, title: [{ plain_text: "Tasks" }] }] }) };
    const out = await notionTools({ client }).find((t) => t.name === "notion_search")!.run({ query: "", limit: 3 } as any, { cwd: "." });
    expect(out).toContain("Tasks");
  });
});

describe("Notion partial outcomes", () => {
  it("keeps the parent, previous pages of a failed nested branch, and readable siblings", async () => {
    const item = (id: string, text: string, has_children = false) => ({ id, has_children, type: "paragraph", paragraph: { rich_text: [{ plain_text: text }] } });
    const list = vi.fn(async ({ block_id, start_cursor }: { block_id: string; start_cursor?: string }) => {
      if (block_id === "p") return { results: [item("bad", "Parent text", true), item("good", "Sibling", true)] };
      if (block_id === "bad" && !start_cursor) return { results: [item("child", "First child page")], has_more: true, next_cursor: "later" };
      if (block_id === "bad") throw new Error("private diagnostic");
      return { results: [item("other", "Readable sibling child")] };
    });
    const tool = by(notionTools({ client: { pages: { retrieve: async () => ({ properties: {} }) }, blocks: { children: { list } } } }), "notion_get_page");
    const out = await tool.run({ pageId: "p" }, ctx);
    for (const expected of ["Partial content:", "block IDs: bad", "Retry reading this existing page", "Parent text", "First child page", "Readable sibling child"]) expect(out).toContain(expected);
    expect(out).not.toContain("private diagnostic");
  });

  it("reports existing page and confirmed, unconfirmed and unattempted content without replay", async () => {
    const create = vi.fn(async (_args: any) => ({ id: "new-page" }));
    const append = vi.fn<(args: any) => Promise<unknown>>().mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("delivery uncertain"));
    const tool = by(notionTools({ client: { pages: { create }, blocks: { children: { append } } } }), "notion_create_page");
    const markdown = Array.from({ length: 350 }, (_, i) => `- item ${i}`).join("\n");
    const out = await tool.run({ parentPageId: "parent", title: "Title", markdown }, ctx);
    expect(out).toContain("Created page new-page");
    expect(out).toContain("200 of 350 block(s) confirmed");
    expect(out).toContain("delivery of 100 block(s) in the failed append is unconfirmed");
    expect(out).toContain("50 block(s) were not attempted");
    expect(create).toHaveBeenCalledOnce();
    expect(append).toHaveBeenCalledTimes(2);
    expect(append.mock.calls.every(([args]) => args.block_id === "new-page")).toBe(true);
  });
});
