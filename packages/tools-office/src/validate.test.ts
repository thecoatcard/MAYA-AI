import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDocx } from "./docx.js";
import { createXlsx } from "./xlsx.js";
import { createPptx } from "./pptx.js";
import { validateDocument } from "./validate.js";

const req = createRequire(createRequire(import.meta.url).resolve("exceljs"));
const JSZip = req("jszip");

describe("validate_document", () => {
  it("validates well-formed docx, xlsx, and pptx files", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "val-ok-"));
    await createDocx.run(createDocx.schema.parse({ path: "a.docx", blocks: [{ type: "paragraph", text: "Hello" }] }), { cwd });
    await createXlsx.run(createXlsx.schema.parse({ path: "a.xlsx", sheets: [{ name: "S1", rows: [["a", "b"]] }] }), { cwd });
    await createPptx.run(createPptx.schema.parse({ path: "a.pptx", slides: [{ title: "Slide 1" }] }), { cwd });

    for (const file of ["a.docx", "a.xlsx", "a.pptx"]) {
      const res = JSON.parse(await validateDocument.run(validateDocument.schema.parse({ path: file }), { cwd }));
      expect(res.valid, `${file}: ${res.errors.join("; ")}`).toBe(true);
      expect(res.macroFree).toBe(true);
      expect(res.partsCount).toBeGreaterThan(2);
      expect(res.errors).toEqual([]);
    }
  });

  it("reports missing required OOXML parts and malformed XML", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "val-bad-"));
    await createDocx.run(createDocx.schema.parse({ path: "base.docx", blocks: [{ type: "paragraph", text: "Hi" }] }), { cwd });
    const baseBuf = await readFile(join(cwd, "base.docx"));

    // Missing word/document.xml
    const z1 = await JSZip.loadAsync(baseBuf);
    z1.remove("word/document.xml");
    await writeFile(join(cwd, "missing.docx"), await z1.generateAsync({ type: "nodebuffer" }));
    const r1 = JSON.parse(await validateDocument.run(validateDocument.schema.parse({ path: "missing.docx" }), { cwd }));
    expect(r1.valid).toBe(false);
    expect(r1.errors.some((e: string) => e.includes("word/document.xml"))).toBe(true);

    // Malformed XML
    const z2 = await JSZip.loadAsync(baseBuf);
    z2.file("word/document.xml", "<w:document><w:body><w:p></w:document>");
    await writeFile(join(cwd, "malformed.docx"), await z2.generateAsync({ type: "nodebuffer" }));
    const r2 = JSON.parse(await validateDocument.run(validateDocument.schema.parse({ path: "malformed.docx" }), { cwd }));
    expect(r2.valid).toBe(false);
    expect(r2.errors.some((e: string) => /Malformed XML/i.test(e))).toBe(true);
  });

  it("flags .docm macro files and invalid ZIPs, and rejects path escapes", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "val-sec-"));
    await writeFile(join(cwd, "bad.docm"), Buffer.from("not a zip"));
    const rMacro = JSON.parse(await validateDocument.run(validateDocument.schema.parse({ path: "bad.docm" }), { cwd }));
    expect(rMacro.valid).toBe(false);
    expect(rMacro.macroFree).toBe(false);

    await writeFile(join(cwd, "corrupt.docx"), Buffer.from("not a zip"));
    const rCorrupt = JSON.parse(await validateDocument.run(validateDocument.schema.parse({ path: "corrupt.docx" }), { cwd }));
    expect(rCorrupt.valid).toBe(false);

    await expect(validateDocument.run(validateDocument.schema.parse({ path: "../x.docx" }), { cwd })).rejects.toThrow(/escapes/i);
  });

  it("validates xlsx cross-sheet formulas, ignores string literals, and accepts valid calcChain", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "val-xlsx-ok-"));
    await createXlsx.run(
      createXlsx.schema.parse({
        path: "ok.xlsx",
        sheets: [
          { name: "Summary", rows: [["Val", "=SUM('Q1 Data'!A1:A2)"]] },
          { name: "Q1 Data", rows: [[10], [20]] },
        ],
      }),
      { cwd },
    );
    const zip = await JSZip.loadAsync(await readFile(join(cwd, "ok.xlsx")));
    zip.file(
      "xl/worksheets/sheet1.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>Val</t></is></c>
      <c r="B1"><f>SUM('Q1 Data'!A1:A2)</f></c>
      <c r="C1"><f>IF(B1>0,"FakeSheet!A1","#REF!")</f></c>
    </row>
  </sheetData>
</worksheet>`,
    );
    zip.file(
      "xl/calcChain.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<calcChain xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <c r="B1" i="1"/>
  <c r="C1"/>
</calcChain>`,
    );
    await writeFile(join(cwd, "ok.xlsx"), await zip.generateAsync({ type: "nodebuffer" }));

    const res = JSON.parse(await validateDocument.run(validateDocument.schema.parse({ path: "ok.xlsx" }), { cwd }));
    expect(res.valid, res.errors.join("; ")).toBe(true);
    expect(res.errors).toEqual([]);
  });

  it("flags .xlsm, vbaProject.bin, missing sheet refs, #REF! errors, and unresolved calcChain in xlsx", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "val-xlsx-bad-"));
    await createXlsx.run(
      createXlsx.schema.parse({
        path: "base.xlsx",
        sheets: [{ name: "Sheet1", rows: [["A", 1]] }],
      }),
      { cwd },
    );
    const baseBuf = await readFile(join(cwd, "base.xlsx"));

    // .xlsm refusal
    await writeFile(join(cwd, "macro.xlsm"), baseBuf);
    const rXlsm = JSON.parse(await validateDocument.run(validateDocument.schema.parse({ path: "macro.xlsm" }), { cwd }));
    expect(rXlsm.valid).toBe(false);
    expect(rXlsm.macroFree).toBe(false);

    // vbaProject.bin inside .xlsx
    const zVba = await JSZip.loadAsync(baseBuf);
    zVba.file("xl/vbaProject.bin", Buffer.from("vba"));
    await writeFile(join(cwd, "vba.xlsx"), await zVba.generateAsync({ type: "nodebuffer" }));
    const rVba = JSON.parse(await validateDocument.run(validateDocument.schema.parse({ path: "vba.xlsx" }), { cwd }));
    expect(rVba.valid).toBe(false);
    expect(rVba.macroFree).toBe(false);

    // Missing sheet references, #REF! in formula and error cell, and unresolved calcChain
    const zBad = await JSZip.loadAsync(baseBuf);
    zBad.file(
      "xl/worksheets/sheet1.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1"><f>MissingSheet!A1 + 'Bad Sheet'!B2</f></c>
      <c r="B1"><f>SUM(#REF!)</f></c>
      <c r="C1" t="e"><v>#REF!</v></c>
      <c r="D1"><v>42</v></c>
    </row>
  </sheetData>
</worksheet>`,
    );
    zBad.file(
      "xl/calcChain.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<calcChain xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <c r="D1" i="1"/>
  <c r="A1" i="99"/>
</calcChain>`,
    );
    await writeFile(join(cwd, "bad-semantics.xlsx"), await zBad.generateAsync({ type: "nodebuffer" }));
    const rBad = JSON.parse(
      await validateDocument.run(validateDocument.schema.parse({ path: "bad-semantics.xlsx" }), { cwd }),
    );
    expect(rBad.valid).toBe(false);
    expect(rBad.errors.some((e: string) => e.includes('missing sheet "MissingSheet"'))).toBe(true);
    expect(rBad.errors.some((e: string) => e.includes('missing sheet "Bad Sheet"'))).toBe(true);
    expect(rBad.errors.some((e: string) => e.includes("Sheet1!B1 contains #REF!"))).toBe(true);
    expect(rBad.errors.some((e: string) => e.includes("Sheet1!C1 has #REF! error value"))).toBe(true);
    expect(rBad.errors.some((e: string) => e.includes("Unresolved calcChain entry: Sheet1!D1 has no formula"))).toBe(true);
    expect(rBad.errors.some((e: string) => e.includes('missing sheetId "99"'))).toBe(true);
  });
});
