import { describe, it, expect } from "vitest";
import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { officeTools } from "./index.js";

const tool = (n: string) => officeTools.find((t) => t.name === n)!;
const call = (n: string, a: unknown, cwd: string) => tool(n).run(tool(n).schema.parse(a), { cwd });
const blocks = [
  { type: "heading", level: 1, text: "Quarterly Report" },
  { type: "paragraph", text: "Alpha paragraph with “smart quotes” and 日本 chars." },
  { type: "bullets", items: ["bullet-one", "bullet-two"] },
  { type: "table", rows: [["h1", "h2"], ["c1", "c2"]] },
];

describe("office tools", () => {
  it("round-trips all formats", async () => {
    const d = await mkdtemp(join(tmpdir(), "office-"));
    await call("create_pptx", { path: "a.pptx", slides: [{ title: "SlideTitleX", bullets: ["pptbullet"], notes: "n", table: [["t1", "t2"]] }] }, d);
    await call("create_docx", { path: "a.docx", blocks }, d);
    await call("create_xlsx", { path: "a.xlsx", sheets: [{ name: "S", header: true, rows: [["name", "n"], ["foo", 2], ["sum", "=B2+1"]] }] }, d);
    await call("create_pdf", { path: "a.pdf", blocks }, d);
    await call("create_pdf", { path: "b.pdf", blocks: [{ type: "paragraph", text: "second pdf" }] }, d);
    await call("merge_pdf", { paths: ["a.pdf", "b.pdf"], out: "m.pdf" }, d);
    for (const f of ["a.pptx", "a.docx", "a.xlsx", "a.pdf", "m.pdf"]) expect((await stat(join(d, f))).size).toBeGreaterThan(0);
    const p = await call("read_document", { path: "a.pptx" }, d);
    expect(p).toContain("SlideTitleX");
    expect(p).toContain("pptbullet");
    expect(await call("read_document", { path: "a.docx" }, d)).toContain("bullet-two");
    expect(await call("read_document", { path: "a.xlsx" }, d)).toContain("foo\t2");
    expect(await call("read_document", { path: "a.pdf" }, d)).toContain("Quarterly Report");
    const m = await call("read_document", { path: "m.pdf" }, d);
    expect(m).toContain("second pdf");
    expect(m).toContain("Alpha");
  });
  it("rejects path escape", async () => {
    const d = await mkdtemp(join(tmpdir(), "office-"));
    await expect(call("create_docx", { path: "../x.docx", blocks: [] }, d)).rejects.toThrow(/escapes/);
  });
});
