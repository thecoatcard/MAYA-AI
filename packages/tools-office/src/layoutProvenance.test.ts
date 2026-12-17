import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import ExcelJS from "exceljs";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { readDocument } from "./read.js";
import { createPptx } from "./pptx.js";
import { parseXmlStrict } from "./validate.js";

const JSZip = createRequire(createRequire(import.meta.url).resolve("exceljs"))("jszip");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==", "base64");
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const P = "http://schemas.openxmlformats.org/presentationml/2006/main";
const A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const PR = "http://schemas.openxmlformats.org/package/2006/relationships";
let cwd: string;
beforeEach(async () => { cwd = await mkdtemp(join(tmpdir(), "coatcard-b5a-")); });
afterEach(async () => {
  if (!cwd || !resolve(cwd).startsWith(join(resolve(tmpdir()), "coatcard-b5a-"))) throw new Error("Unexpected temporary fixture location");
  for (const name of await readdir(cwd)) await unlink(join(cwd, name));
  await rmdir(cwd);
});
const read = (path: string) => readDocument.run({ path }, { cwd });
const deck = (slides: unknown[]) => createPptx.run(createPptx.schema.parse({ path: "out.pptx", slides }), { cwd });
const zipOf = async () => JSZip.loadAsync(await readFile(join(cwd, "out.pptx")));
const slideParts = (zip: any): string[] => Object.keys(zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n));

describe("document reader workbook fidelity", () => {
  it("CX11/CX12/CX13: retains physical rows and sparse columns, doubles quotes, preserves embedded tabs/newlines and Excel error text", async () => {
    const wb = new ExcelJS.Workbook();
    const s = wb.addWorksheet("Synthetic");
    s.getCell("C4").value = 'has\tfields\nnext "line"';
    s.getCell("A9").value = { error: "#REF!" };
    s.getCell("C9").value = { formula: "1/0", result: { error: "#DIV/0!" } };
    s.getCell("D9").value = { formula: "SUM(1, 2)" };
    s.getCell("E9").value = { formula: "1-1", result: 0 };
    const fixture = await JSZip.loadAsync(await wb.xlsx.writeBuffer());
    const sheetName = "xl/worksheets/sheet1.xml";
    const sheet = await fixture.file(sheetName).async("string");
    // ExcelJS's writer can omit a falsy cached formula value; insert a real OOXML zero cache in the fixture.
    fixture.file(sheetName, sheet.replace(/<f>1-1<\/f>(?:<v>0<\/v>)?/, "<f>1-1</f><v>0</v>"));
    await writeFile(join(cwd, "fixture.xlsx"), await fixture.generateAsync({ type: "nodebuffer" }));
    const out = await read("fixture.xlsx");
    expect(out).toContain("original worksheet row number");
    expect(out).toContain('\n4\t\t\t"has\tfields\nnext ""line"""\n9\t#REF!\t\t#DIV/0!\t=SUM(1, 2)\t0');
    expect(out).not.toContain("[object Object]");
  });
  it("CX12: truncation never cuts through a quoted TSV record", async () => {
    const wb = new ExcelJS.Workbook();
    const s = wb.addWorksheet("Budget");
    s.getCell("A2").value = "safe prefix";
    const longCell = ('word\t"').repeat(3600);
    for (let col = 1; col <= 8; col++) s.getRow(8).getCell(col).value = longCell;
    s.getCell("A10").value = "after cap";
    await wb.xlsx.writeFile(join(cwd, "fixture.xlsx"));
    const out = await read("fixture.xlsx");
    expect(out).toContain("\n2\tsafe prefix\n[truncated at a complete worksheet row or sheet boundary]");
    expect(out).not.toContain("\n8\t");
    expect(out).not.toContain("after cap");
  });
});

describe("document reader presentation and PDF provenance", () => {
  it("CX14: follows slide IDs in presentation order, preserves missing slide position, ignores unordered and external targets", async () => {
    const zip = new JSZip();
    zip.file("ppt/presentation.xml", `<alt:presentation xmlns:alt="${P}" xmlns:ref="${R}"><alt:sldIdLst><alt:sldId id="256" ref:id="rId2"/><alt:sldId id="257" ref:id="rId3"/><alt:sldId id="258" ref:id="rId1"/></alt:sldIdLst></alt:presentation>`);
    zip.file("ppt/_rels/presentation.xml.rels", `<Relationships xmlns="${PR}"><Relationship Id="rId1" Type="${R}/slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="${R}/slide" Target="/ppt/slides/slide8.xml"/><Relationship Id="rId3" Type="${R}/slide" Target="https://not-contacted.invalid/not-a-slide" TargetMode="External"/></Relationships>`);
    const part = (text: string) => `<p:sld xmlns:p="${P}" xmlns:r="${A}"><p:cSld><r:p><r:r><r:t>${text}</r:t></r:r></r:p></p:cSld></p:sld>`;
    zip.file("ppt/slides/slide1.xml", part("Third"));
    zip.file("ppt/slides/slide8.xml", part("First &amp; shown"));
    zip.file("ppt/slides/slide99.xml", part("Unlinked slide"));
    await writeFile(join(cwd, "fixture.pptx"), await zip.generateAsync({ type: "nodebuffer" }));
    const out = await read("fixture.pptx");
    expect(out).toContain("## Slide 1\nFirst & shown");
    expect(out).toContain("## Slide 2\n(Slide content could not be read");
    expect(out).toContain("## Slide 3\nThird");
    expect(out).not.toContain("Unlinked slide");
    expect(out).not.toContain("not-contacted.invalid");
  });

  it("CX14: does not invent ordering when presentation metadata is missing", async () => {
    const zip = new JSZip();
    zip.file("ppt/slides/slide1.xml", `<p:sld xmlns:p="${P}" />`);
    await writeFile(join(cwd, "fixture.pptx"), await zip.generateAsync({ type: "nodebuffer" }));
    expect(await read("fixture.pptx")).toContain("Could not determine slide order");
  });

  it("CX15/CX16: labels text, scanned image and blank pages without claiming OCR", async () => {
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    const image = await pdf.embedPng(PNG);
    pdf.addPage().drawText("First page text", { x: 24, y: 30, font });
    pdf.addPage().drawImage(image, { x: 4, y: 5, width: 120, height: 80 });
    pdf.addPage();
    pdf.addPage().drawText("Fourth page text", { x: 24, y: 30, font });
    await writeFile(join(cwd, "fixture.pdf"), await pdf.save());
    const out = await read("fixture.pdf");
    expect(out).toContain("## Page 1 of 4\nFirst page text");
    expect(out).toContain("## Page 2 of 4\n(No extractable text; this page contains images. OCR was not performed.)");
    expect(out).toContain("## Page 3 of 4\n(No extractable text on this page. OCR was not performed.)");
    expect(out).toContain("## Page 4 of 4\nFourth page text");
  });
});

describe("PowerPoint content-safe layout", () => {
  const chart = { labels: ["January"], series: [{ name: "Measure", values: [0] }] };
  it("CX18: separates image and chart into slide parts instead of overlaying them", async () => {
    await writeFile(join(cwd, "fixture.png"), PNG);
    await deck([{ title: "Both visuals", text: "Body visual context", chart, imagePath: "fixture.png" }]);
    const zip = await zipOf();
    const parts = slideParts(zip);
    expect(parts).toHaveLength(2);
    const [one, two] = await Promise.all(parts.map((p) => zip.file(p).async("string")));
    expect(one).toContain("<p:pic>");
    expect(one).not.toContain("<c:chart");
    expect(two).toContain("<c:chart");
    expect(two).not.toContain("<p:pic>");
    expect(await read("out.pptx")).toContain("Both visuals (cont.)");
  });

  it("CX19: explicit title and divider retain subtitle plus text, table, columns and chart", async () => {
    await deck([
      { title: "Opening", layout: "title", subtitle: "Fixture subtitle", text: "Opening body text", table: [["Cells"], ["Retained value"]] },
      { title: "Divider", layout: "section", chart, columns: [{ text: "Left fixture" }, { text: "Right fixture" }] },
    ]);
    const out = await read("out.pptx");
    for (const text of ["Fixture subtitle", "Opening body text", "Retained value", "Left fixture", "Right fixture"]) expect(out).toContain(text);
    expect(slideParts(await zipOf()).length).toBeGreaterThanOrEqual(5);
    expect(Object.keys((await zipOf()).files).some((part) => /^ppt\/charts\/chart\d+\.xml$/.test(part))).toBe(true);
  });

  it("CX20: one oversized styled paragraph spans slides with text order preserved, even for a long single word", async () => {
    const words = Array.from({ length: 420 }, (_, i) => `fixtureword${i}`).join(" ");
    const longWord = "x".repeat(7100);
    await deck([{ title: "Paragraph fixture", text: `**${words} ${longWord} final marker**` }]);
    const zip = await zipOf();
    const parts = slideParts(zip).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    expect(parts.length).toBeGreaterThan(3);
    const texts: string[] = [];
    for (const path of parts) {
      const xml: string = await zip.file(path).async("string");
      const doc = parseXmlStrict(xml, path);
      const nodes = Array.from(doc.getElementsByTagNameNS(A, "t")) as Element[];
      texts.push(nodes.map((el) => el.textContent ?? "").filter((v) => !/^Paragraph fixture(?: \(cont\.\))?$|^\d+$/.test(v)).join(""));
      expect(xml).toContain('b="1"');
    }
    expect(texts.join("")).toBe(`${words} ${longWord} final marker`);
  });
});
