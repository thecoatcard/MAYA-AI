import { describe, it, expect } from "vitest";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import ExcelJS from "exceljs";
import { officeTools } from "./index.js";

const tool = (n: string) => officeTools.find((t) => t.name === n)!;
const call = (n: string, a: unknown, cwd: string) => tool(n).run(tool(n).schema.parse(a), { cwd });
const tmp = () => mkdtemp(join(tmpdir(), "office-q-"));
const JSZip = createRequire(createRequire(import.meta.url).resolve("exceljs"))("jszip");
const zipOf = async (p: string) => JSZip.loadAsync(await readFile(p));
const slideNames = (z: any) => Object.keys(z.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n));

describe("pptx quality", () => {
  it("title/section/content/two-column/chart slides are all non-empty with notes and numbers", async () => {
    const d = await tmp();
    await call("create_pptx", {
      path: "a.pptx",
      slides: [
        { title: "Deck Title", subtitle: "Sub" },
        { title: "Agenda", bullets: ["- one", "* two", "  nested", "**bold** three"], notes: "NOTE-ONE" },
        { title: "Divider" },
        { title: "Compare", columns: [{ heading: "L", bullets: ["l1"] }, { heading: "R", text: "r1" }] },
        { title: "Chart", chart: { type: "bar", labels: ["a", "b"], series: [{ name: "s", values: [1, 2] }] } },
      ],
    }, d);
    const z = await zipOf(join(d, "a.pptx"));
    expect(slideNames(z)).toHaveLength(5);
    const s2: string = await z.files["ppt/slides/slide2.xml"].async("string");
    expect(s2).not.toContain("- one"); // markers stripped, real bullets used
    expect(s2).toContain("buChar");
    expect(s2).toContain('b="1"'); // inline bold
    expect(Object.keys(z.files).some((n) => n.startsWith("ppt/notesSlides/notesSlide"))).toBe(true);
    expect(Object.keys(z.files).some((n) => /^ppt\/charts\/chart\d+\.xml$/.test(n))).toBe(true);
    const out = await call("read_document", { path: "a.pptx" }, d);
    expect(out).toContain("Deck Title");
    expect(out).toContain("nested");
  });

  it("paginates overflowing bullets and tables instead of clipping", async () => {
    const d = await tmp();
    const bullets = Array.from({ length: 30 }, (_, i) => `Bullet ${i} ` + "word ".repeat(30));
    const table = [["h1", "h2"], ...Array.from({ length: 60 }, (_, i) => [`r${i}`, `v${i}`])];
    await call("create_pptx", { path: "b.pptx", slides: [{ title: "Long", bullets }, { title: "Big", table }] }, d);
    const z = await zipOf(join(d, "b.pptx"));
    expect(slideNames(z).length).toBeGreaterThan(4);
    const text = await call("read_document", { path: "b.pptx" }, d);
    expect(text).toContain("Bullet 29");
    expect(text).toContain("r59");
    expect(text).toContain("Long (cont.)");
    // header repeats on continuation slides
    expect(text.match(/h1/g)!.length).toBeGreaterThan(1);
  });

  it("rejects a missing image with a clear error", async () => {
    const d = await tmp();
    await expect(call("create_pptx", { path: "c.pptx", slides: [{ title: "x", bullets: ["y"], imagePath: "nope.png" }] }, d)).rejects.toThrow(/Image not found/);
  });
});

describe("docx quality", () => {
  it("has title, TOC, page-number footer, styled table header and numbered lists", async () => {
    const d = await tmp();
    await call("create_docx", {
      path: "a.docx", title: "My Report", toc: true, header: "Draft",
      blocks: [
        { type: "heading", text: "H" }, { type: "numbered", items: ["n1", "n2"] },
        { type: "table", rows: [["a", "b"], ["1", "2"]] }, { type: "code", text: "x = 1" }, { type: "pagebreak" },
      ],
    }, d);
    const z = await zipOf(join(d, "a.docx"));
    const doc: string = await z.files["word/document.xml"].async("string");
    expect(doc).toContain("TOC");
    expect(doc).toContain("w:tblHeader");
    expect(doc).toContain("w:numPr");
    expect(doc).toContain("Title");
    const footer = Object.keys(z.files).find((n) => /footer\d*\.xml$/.test(n))!;
    expect(await z.files[footer].async("string")).toContain("PAGE");
    expect(await call("read_document", { path: "a.docx" }, d)).toContain("My Report");
  });
});

describe("xlsx quality", () => {
  it("styles header, freezes, sizes columns, applies number formats, sanitises sheet names", async () => {
    const d = await tmp();
    await call("create_xlsx", {
      path: "a.xlsx",
      sheets: [
        { name: "Sales/2026?", header: true, rows: [["Name", "Amount"], ["a-very-long-name-for-width-test", 1234.5], ["t", "=B2*2"]], formats: ["", "#,##0.00"] },
        { name: "Sales-2026-", rows: [["x"]] },
      ],
    }, d);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(join(d, "a.xlsx"));
    const ws = wb.worksheets[0]!;
    expect(wb.worksheets.map((w) => w.name)).toEqual(["Sales-2026-", "Sales-2026-_2"]);
    expect(ws.getCell("A1").font?.bold).toBe(true);
    expect(ws.views[0]).toMatchObject({ state: "frozen", ySplit: 1 });
    expect(ws.getColumn(1).width!).toBeGreaterThan(25);
    expect(ws.getCell("B2").numFmt).toBe("#,##0.00");
    expect(ws.autoFilter).toBeTruthy();
    expect((ws.getCell("B3").value as any).formula).toBe("B2*2");
  });
});

describe("pdf quality", () => {
  it("paginates, numbers pages, repeats table headers and reports unsupported characters", async () => {
    const d = await tmp();
    const rows = [["Col A", "Col B"], ...Array.from({ length: 120 }, (_, i) => [`row${i}`, "value ".repeat(8)])];
    const msg = await call("create_pdf", {
      path: "a.pdf", title: "Big",
      blocks: [{ type: "paragraph", text: "café 日本 • “q”" }, { type: "table", rows }, { type: "code", text: "  indented\n    more" }],
    }, d);
    expect(msg).toMatch(/Warning: 2 character/);
    const text = await call("read_document", { path: "a.pdf" }, d);
    expect(text).toContain("Page 1 of");
    expect(text).toContain("row119");
    expect(text).toContain("café");
    expect(text.match(/Col A/g)!.length).toBeGreaterThan(1);
  });
});
