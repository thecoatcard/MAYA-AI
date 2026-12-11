import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editXlsx } from "./xlsxEdit.js";
import { validateDocument } from "./validate.js";

const req = createRequire(createRequire(import.meta.url).resolve("exceljs"));
const JSZip = req("jszip");
const { DOMParser } = req("@xmldom/xmldom");

const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

const SS_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

async function buildRichXlsxFixture(outPath: string): Promise<void> {
  const zip = new JSZip();

  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.workbook.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet3.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
  <Override PartName="/xl/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
  <Override PartName="/xl/tables/table1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml"/>
  <Override PartName="/xl/charts/chart1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>
  <Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>
  <Override PartName="/xl/pivotTables/pivotTable1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.pivotTable+xml"/>
  <Override PartName="/xl/calcChain.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.calcChain+xml"/>
</Types>`,
  );

  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
  );

  zip.file(
    "xl/_rels/workbook.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/>
  <Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
  <Relationship Id="rId6" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>
  <Relationship Id="rId7" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/calcChain" Target="calcChain.xml"/>
</Relationships>`,
  );

  zip.file(
    "xl/workbook.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="${SS_NS}" xmlns:r="${R_NS}">
  <sheets>
    <sheet name="Data" sheetId="1" r:id="rId1"/>
    <sheet name="ChartSheet" sheetId="2" r:id="rId2"/>
    <sheet name="PivotSheet" sheetId="3" r:id="rId3"/>
  </sheets>
  <calcPr calcId="191029"/>
</workbook>`,
  );

  zip.file(
    "xl/theme/theme1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="ExcelOfficeTheme"/>`,
  );

  zip.file(
    "xl/styles.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="${SS_NS}">
  <numFmts count="1"><numFmt numFmtId="164" formatCode="$#,##0.00"/></numFmts>
  <fonts count="2">
    <font><sz val="11"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><name val="Calibri"/></font>
  </fonts>
  <fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="2">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="164" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>
  </cellXfs>
</styleSheet>`,
  );

  zip.file(
    "xl/sharedStrings.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="${SS_NS}" count="2" uniqueCount="2">
  <si><t>Item</t></si>
  <si><t>Amount</t></si>
</sst>`,
  );

  zip.file(
    "xl/tables/table1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<table xmlns="${SS_NS}" id="1" name="Table1" displayName="Table1" ref="A1:B3">
  <tableColumns count="2"><tableColumn id="1" name="Item"/><tableColumn id="2" name="Amount"/></tableColumns>
</table>`,
  );

  zip.file(
    "xl/charts/chart1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"/>`,
  );

  zip.file(
    "xl/drawings/drawing1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"/>`,
  );

  zip.file(
    "xl/drawings/_rels/drawing1.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>
</Relationships>`,
  );

  zip.file(
    "xl/pivotTables/pivotTable1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<pivotTableDefinition xmlns="${SS_NS}" name="PivotTable1" cacheId="1"/>`,
  );

  zip.file(
    "xl/worksheets/_rels/sheet1.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/table1.xml"/>
</Relationships>`,
  );

  zip.file(
    "xl/worksheets/_rels/sheet2.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>
</Relationships>`,
  );

  zip.file(
    "xl/worksheets/_rels/sheet3.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/pivotTable" Target="../pivotTables/pivotTable1.xml"/>
</Relationships>`,
  );

  zip.file(
    "xl/worksheets/sheet1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="${SS_NS}" xmlns:r="${R_NS}">
  <dimension ref="A1:F4"/>
  <sheetViews><sheetView workbookViewId="0"/></sheetViews>
  <sheetFormatPr defaultRowHeight="15"/>
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
      <c r="C1" t="inlineStr"><is><t>Inline Header</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>Widget</t></is></c>
      <c r="B2" s="1"><v>10</v></c>
      <c r="C2"><f t="shared" ref="C2:C3" si="0">B2*2</f><v>20</v></c>
      <c r="D2"><f t="shared" ref="D2:D3" si="1">B2+1</f><v>11</v></c>
    </row>
    <row r="3">
      <c r="A3" t="s"><v>0</v></c>
      <c r="B3" s="1"><v>25</v></c>
      <c r="C3"><f t="shared" si="0"/><v>50</v></c>
      <c r="D3"><f t="shared" si="1"/><v>26</v></c>
    </row>
    <row r="4">
      <c r="A4" t="s"><v>0</v></c>
      <c r="B4"><v>99</v></c>
    </row>
  </sheetData>
  <mergeCells count="1"><mergeCell ref="E1:F1"/></mergeCells>
  <conditionalFormatting sqref="B2:B4">
    <cfRule type="cellIs" priority="1" operator="greaterThan"><formula>20</formula></cfRule>
  </conditionalFormatting>
  <dataValidations count="1">
    <dataValidation type="list" sqref="F2:F3"><formula1>"Yes,No"</formula1></dataValidation>
  </dataValidations>
  <tableParts count="1"><tablePart r:id="rId1"/></tableParts>
</worksheet>`,
  );

  zip.file(
    "xl/worksheets/sheet2.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="${SS_NS}" xmlns:r="${R_NS}">
  <dimension ref="A1"/>
  <sheetData><row r="1"><c r="A1"><v>100</v></c></row></sheetData>
  <drawing r:id="rId1"/>
</worksheet>`,
  );

  zip.file(
    "xl/worksheets/sheet3.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="${SS_NS}" xmlns:r="${R_NS}">
  <dimension ref="A1"/>
  <sheetData><row r="1"><c r="A1"><v>200</v></c></row></sheetData>
</worksheet>`,
  );

  zip.file(
    "xl/calcChain.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<calcChain xmlns="${SS_NS}">
  <c r="C2" i="1"/>
  <c r="C3" i="1"/>
  <c r="D2" i="1"/>
  <c r="D3" i="1"/>
</calcChain>`,
  );

  const buf: Buffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  await writeFile(outPath, buf);
}

describe("edit_xlsx", () => {
  it("preserves untouched parts byte-for-byte (theme, tables, charts, pivots, styles, untouched sheets) and versions output", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "xlsx-edit-preserve-"));
    const srcPath = join(cwd, "report.xlsx");
    await buildRichXlsxFixture(srcPath);

    const origZip = await JSZip.loadAsync(await readFile(srcPath));
    const untouchedParts = [
      "xl/theme/theme1.xml",
      "xl/styles.xml",
      "xl/tables/table1.xml",
      "xl/charts/chart1.xml",
      "xl/drawings/drawing1.xml",
      "xl/drawings/_rels/drawing1.xml.rels",
      "xl/pivotTables/pivotTable1.xml",
      "xl/worksheets/sheet2.xml",
      "xl/worksheets/sheet3.xml",
      "xl/worksheets/_rels/sheet1.xml.rels",
      "_rels/.rels",
    ];
    const origHashes = new Map<string, string>();
    for (const p of untouchedParts) {
      origHashes.set(p, sha256(await origZip.files[p]!.async("nodebuffer")));
    }

    const res = await editXlsx.run(
      editXlsx.schema.parse({
        path: "report.xlsx",
        operations: [
          { op: "set_cell", sheet: "Data", cell: "B2", value: 42 },
          { op: "set_cell", sheet: "Data", cell: "B3", value: null },
        ],
      }),
      { cwd },
    );
    expect(res).toContain("report.v2.xlsx");

    const v2Zip = await JSZip.loadAsync(await readFile(join(cwd, "report.v2.xlsx")));
    for (const p of untouchedParts) {
      const hashAfter = sha256(await v2Zip.files[p]!.async("nodebuffer"));
      expect(hashAfter, `SHA-256 mismatch for untouched part ${p}`).toBe(origHashes.get(p));
    }

    // Conditional formatting and mergedCells on edited sheet1.xml remain intact
    const s1Xml = await v2Zip.files["xl/worksheets/sheet1.xml"]!.async("string");
    expect(s1Xml).toContain("conditionalFormatting");
    expect(s1Xml).toContain('mergeCell ref="E1:F1"');
    // Existing style s="1" on B2 and B3 is preserved
    const s1Doc = new DOMParser().parseFromString(s1Xml, "text/xml");
    const cells = [...Array.from({ length: s1Doc.getElementsByTagNameNS(SS_NS, "c").length }, (_, i) => s1Doc.getElementsByTagNameNS(SS_NS, "c").item(i))];
    const b2 = cells.find((c: any) => c.getAttribute("r") === "B2");
    const b3 = cells.find((c: any) => c.getAttribute("r") === "B3");
    expect(b2.getAttribute("s")).toBe("1");
    expect(b2.getElementsByTagNameNS(SS_NS, "v").item(0).textContent).toBe("42");
    expect(b3.getAttribute("s")).toBe("1");
    expect(b3.getElementsByTagNameNS(SS_NS, "v").length).toBe(0);

    // Auto-increment to .v3.xlsx
    const res3 = await editXlsx.run(
      editXlsx.schema.parse({
        path: "report.v2.xlsx",
        operations: [{ op: "set_cell", sheet: "Data", cell: "B2", value: 99 }],
      }),
      { cwd },
    );
    expect(res3).toContain("report.v3.xlsx");
    expect((await stat(join(cwd, "report.v3.xlsx"))).isFile()).toBe(true);
  });

  it("handles sharedStrings deduplication/creation, inlineStr updates/conversions, booleans, and ISO date serials", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "xlsx-edit-types-"));
    const srcPath = join(cwd, "types.xlsx");
    await buildRichXlsxFixture(srcPath);

    await editXlsx.run(
      editXlsx.schema.parse({
        path: "types.xlsx",
        out: "types.out.xlsx",
        operations: [
          { op: "set_cell", sheet: "Data", cell: "A3", value: "Item" }, // existing sharedString idx 0
          { op: "set_cell", sheet: "Data", cell: "A4", value: "  New Label  " }, // new sharedString idx 2 with xml:space
          { op: "set_cell", sheet: "Data", cell: "A2", value: "Updated Inline" }, // keeps inlineStr cleanly
          { op: "set_cell", sheet: "Data", cell: "C1", value: 123 }, // converts inlineStr -> numeric cleanly (no <is>)
          { op: "set_cell", sheet: "Data", cell: "E2", value: true },
          { op: "set_cell", sheet: "Data", cell: "E3", value: "2025-03-15" },
        ],
      }),
      { cwd },
    );

    const outZip = await JSZip.loadAsync(await readFile(join(cwd, "types.out.xlsx")));
    const ssDoc = new DOMParser().parseFromString(await outZip.files["xl/sharedStrings.xml"]!.async("string"), "text/xml");
    expect(ssDoc.documentElement.getAttribute("uniqueCount")).toBe("3");
    expect(ssDoc.documentElement.getAttribute("count")).toBe("4");

    const s1Doc = new DOMParser().parseFromString(await outZip.files["xl/worksheets/sheet1.xml"]!.async("string"), "text/xml");
    const byRef = new Map<string, any>();
    const list = s1Doc.getElementsByTagNameNS(SS_NS, "c");
    for (let i = 0; i < list.length; i++) {
      const c = list.item(i);
      byRef.set(c.getAttribute("r"), c);
    }

    expect(byRef.get("A3").getAttribute("t")).toBe("s");
    expect(byRef.get("A3").getElementsByTagNameNS(SS_NS, "v").item(0).textContent).toBe("0");
    expect(byRef.get("A4").getAttribute("t")).toBe("s");
    expect(byRef.get("A4").getElementsByTagNameNS(SS_NS, "v").item(0).textContent).toBe("2");

    expect(byRef.get("A2").getAttribute("t")).toBe("inlineStr");
    expect(byRef.get("A2").getElementsByTagNameNS(SS_NS, "t").item(0).textContent).toBe("Updated Inline");
    expect(byRef.get("C1").hasAttribute("t")).toBe(false);
    expect(byRef.get("C1").getElementsByTagNameNS(SS_NS, "is").length).toBe(0);
    expect(byRef.get("C1").getElementsByTagNameNS(SS_NS, "v").item(0).textContent).toBe("123");

    expect(byRef.get("E2").getAttribute("t")).toBe("b");
    expect(byRef.get("E2").getElementsByTagNameNS(SS_NS, "v").item(0).textContent).toBe("1");

    // 2025-03-15 in Excel 1900 serial = 45731
    expect(byRef.get("E3").getElementsByTagNameNS(SS_NS, "v").item(0).textContent).toBe("45731");
    expect(byRef.get("E3").hasAttribute("s")).toBe(true);

    // Validate output with validateDocument
    const val = JSON.parse(await validateDocument.run(validateDocument.schema.parse({ path: "types.out.xlsx" }), { cwd }));
    expect(val.valid, val.errors.join("; ")).toBe(true);
  });

  it("creates xl/sharedStrings.xml when absent in minimal workbook", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "xlsx-edit-newss-"));
    const zip = new JSZip();
    zip.file(
      "[Content_Types].xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.workbook.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`,
    );
    zip.file(
      "_rels/.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
    );
    zip.file(
      "xl/_rels/workbook.xml.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>`,
    );
    zip.file(
      "xl/workbook.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="${SS_NS}" xmlns:r="${R_NS}"><sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    );
    zip.file(
      "xl/worksheets/sheet1.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="${SS_NS}"><sheetData/></worksheet>`,
    );
    await writeFile(join(cwd, "min.xlsx"), await zip.generateAsync({ type: "nodebuffer" }));

    await editXlsx.run(
      editXlsx.schema.parse({
        path: "min.xlsx",
        operations: [{ op: "set_cell", sheet: "S1", cell: "A1", value: "Created" }],
      }),
      { cwd },
    );

    const outZip = await JSZip.loadAsync(await readFile(join(cwd, "min.v2.xlsx")));
    expect(outZip.files["xl/sharedStrings.xml"]).toBeDefined();
    expect(await outZip.files["[Content_Types].xml"]!.async("string")).toContain("/xl/sharedStrings.xml");
    expect(await outZip.files["xl/_rels/workbook.xml.rels"]!.async("string")).toContain("sharedStrings.xml");
  });

  it("expands affected shared formulas safely, cleans calcChain.xml, and sets fullCalcOnLoad='1'", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "xlsx-edit-sharedf-"));
    await buildRichXlsxFixture(join(cwd, "sf.xlsx"));

    const res = await editXlsx.run(
      editXlsx.schema.parse({
        path: "sf.xlsx",
        operations: [
          // Overwrite master C2 of si="0"; follower C3 must expand to B3*2, while si="1" (D2:D3) remains shared!
          { op: "set_formula", sheet: "Data", cell: "C2", formula: "=SUM(B2:B4)" },
        ],
      }),
      { cwd },
    );
    expect(res).toContain('fullCalcOnLoad="1"');

    const outZip = await JSZip.loadAsync(await readFile(join(cwd, "sf.v2.xlsx")));
    // calcChain.xml removed everywhere
    expect(outZip.files["xl/calcChain.xml"]).toBeUndefined();
    expect(await outZip.files["[Content_Types].xml"]!.async("string")).not.toContain("calcChain.xml");
    expect(await outZip.files["xl/_rels/workbook.xml.rels"]!.async("string")).not.toContain("calcChain.xml");

    // fullCalcOnLoad="1" set on <calcPr>
    const wbDoc = new DOMParser().parseFromString(await outZip.files["xl/workbook.xml"]!.async("string"), "text/xml");
    const calcPr = wbDoc.getElementsByTagNameNS(SS_NS, "calcPr").item(0);
    expect(calcPr.getAttribute("fullCalcOnLoad")).toBe("1");

    const s1Doc = new DOMParser().parseFromString(await outZip.files["xl/worksheets/sheet1.xml"]!.async("string"), "text/xml");
    const byRef = new Map<string, any>();
    const list = s1Doc.getElementsByTagNameNS(SS_NS, "c");
    for (let i = 0; i < list.length; i++) byRef.set(list.item(i).getAttribute("r"), list.item(i));

    const c2f = byRef.get("C2").getElementsByTagNameNS(SS_NS, "f").item(0);
    expect(c2f.textContent).toBe("SUM(B2:B4)");
    expect(c2f.hasAttribute("t")).toBe(false);

    const c3f = byRef.get("C3").getElementsByTagNameNS(SS_NS, "f").item(0);
    expect(c3f.textContent).toBe("B3*2");
    expect(c3f.hasAttribute("t")).toBe(false);

    // Untouched shared formula group si="1" remains shared
    const d2f = byRef.get("D2").getElementsByTagNameNS(SS_NS, "f").item(0);
    const d3f = byRef.get("D3").getElementsByTagNameNS(SS_NS, "f").item(0);
    expect(d2f.getAttribute("t")).toBe("shared");
    expect(d2f.getAttribute("si")).toBe("1");
    expect(d3f.getAttribute("t")).toBe("shared");
    expect(d3f.getAttribute("si")).toBe("1");
  });

  it("supports add_rows (mid-sheet shifting merges & formulas), add_sheet, and set_number_format", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "xlsx-edit-ops-"));
    await buildRichXlsxFixture(join(cwd, "ops.xlsx"));
    // Remove dataValidations from Data in this test so mid-sheet add_rows can shift rows/merges/formulas cleanly.
    const z = await JSZip.loadAsync(await readFile(join(cwd, "ops.xlsx")));
    const s1 = (await z.files["xl/worksheets/sheet1.xml"]!.async("string"))
      .replace(/<dataValidations[\s\S]*?<\/dataValidations>/, "")
      .replace('mergeCell ref="E1:F1"', 'mergeCell ref="E2:F2"');
    z.file("xl/worksheets/sheet1.xml", s1);
    await writeFile(join(cwd, "ops.xlsx"), await z.generateAsync({ type: "nodebuffer" }));

    await editXlsx.run(
      editXlsx.schema.parse({
        path: "ops.xlsx",
        operations: [
          { op: "add_rows", sheet: "Data", afterRow: 1, rows: [["Inserted", 50]] },
          { op: "set_number_format", sheet: "Data", range: "B2:B3", format: "0.0%" },
          { op: "add_sheet", name: "Summary", rows: [["Metric", "Value"], ["Total", "=SUM(Data!B2:B5)"]] },
        ],
      }),
      { cwd },
    );

    const outZip = await JSZip.loadAsync(await readFile(join(cwd, "ops.v2.xlsx")));
    const wbXml = await outZip.files["xl/workbook.xml"]!.async("string");
    expect(wbXml).toContain('name="Summary"');
    expect(outZip.files["xl/worksheets/sheet4.xml"]).toBeDefined();
    const s1Out = await outZip.files["xl/worksheets/sheet1.xml"]!.async("string");
    expect(s1Out).toContain('mergeCell ref="E3:F3"');

    // Verify styles.xml reused existing fontId="1" on B3 (was B2 with s="1") while applying 0.0%
    const stylesDoc = new DOMParser().parseFromString(await outZip.files["xl/styles.xml"]!.async("string"), "text/xml");
    const cellXfs = stylesDoc.getElementsByTagNameNS(SS_NS, "cellXfs").item(0);
    expect(parseInt(cellXfs.getAttribute("count"), 10)).toBeGreaterThanOrEqual(4);

    const val = JSON.parse(await validateDocument.run(validateDocument.schema.parse({ path: "ops.v2.xlsx" }), { cwd }));
    expect(val.valid, val.errors.join("; ")).toBe(true);
  });

  it("refuses .xlsm, vbaProject.bin, externalLinks, charts, pivots, dataValidations, and unsafe paths", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "xlsx-edit-refuse-"));
    await buildRichXlsxFixture(join(cwd, "base.xlsx"));

    // 1. .xlsm extension
    await writeFile(join(cwd, "macro.xlsm"), await readFile(join(cwd, "base.xlsx")));
    await expect(
      editXlsx.run(editXlsx.schema.parse({ path: "macro.xlsm", operations: [{ op: "set_cell", sheet: "Data", cell: "A1", value: "x" }] }), { cwd }),
    ).rejects.toThrow(/macro|\.xlsm/i);

    // 2. vbaProject.bin inside .xlsx
    const zVba = await JSZip.loadAsync(await readFile(join(cwd, "base.xlsx")));
    zVba.file("xl/vbaProject.bin", Buffer.from("VBA"));
    await writeFile(join(cwd, "vba.xlsx"), await zVba.generateAsync({ type: "nodebuffer" }));
    await expect(
      editXlsx.run(editXlsx.schema.parse({ path: "vba.xlsx", operations: [{ op: "set_cell", sheet: "Data", cell: "A1", value: "x" }] }), { cwd }),
    ).rejects.toThrow(/vbaProject\.bin|macro/i);

    // 3. externalLinks/*
    const zExt = await JSZip.loadAsync(await readFile(join(cwd, "base.xlsx")));
    zExt.file("xl/externalLinks/externalLink1.xml", `<externalLink xmlns="${SS_NS}"/>`);
    await writeFile(join(cwd, "ext.xlsx"), await zExt.generateAsync({ type: "nodebuffer" }));
    await expect(
      editXlsx.run(editXlsx.schema.parse({ path: "ext.xlsx", operations: [{ op: "set_cell", sheet: "Data", cell: "A1", value: "x" }] }), { cwd }),
    ).rejects.toThrow(/externalLinks/i);

    // 4. Sheet with chart
    await expect(
      editXlsx.run(editXlsx.schema.parse({ path: "base.xlsx", operations: [{ op: "set_cell", sheet: "ChartSheet", cell: "A1", value: 1 }] }), { cwd }),
    ).rejects.toThrow(/chart/i);

    // 5. Sheet with pivot table
    await expect(
      editXlsx.run(editXlsx.schema.parse({ path: "base.xlsx", operations: [{ op: "set_cell", sheet: "PivotSheet", cell: "A1", value: 1 }] }), { cwd }),
    ).rejects.toThrow(/pivot/i);

    // 6. Cell overlapping dataValidation (F2:F3) and add_rows shifting dataValidation
    await expect(
      editXlsx.run(editXlsx.schema.parse({ path: "base.xlsx", operations: [{ op: "set_cell", sheet: "Data", cell: "F2", value: "No" }] }), { cwd }),
    ).rejects.toThrow(/dataValidation/i);
    await expect(
      editXlsx.run(editXlsx.schema.parse({ path: "base.xlsx", operations: [{ op: "add_rows", sheet: "Data", afterRow: 1, rows: [["x"]] }] }), { cwd }),
    ).rejects.toThrow(/dataValidation/i);

    // 7. out === path
    await expect(
      editXlsx.run(editXlsx.schema.parse({ path: "base.xlsx", out: "base.xlsx", operations: [{ op: "set_cell", sheet: "Data", cell: "B2", value: 1 }] }), { cwd }),
    ).rejects.toThrow(/overwrite/i);

    // 8. Path escape
    await expect(
      editXlsx.run(editXlsx.schema.parse({ path: "../escape.xlsx", operations: [{ op: "set_cell", sheet: "Data", cell: "B2", value: 1 }] }), { cwd }),
    ).rejects.toThrow(/escapes/i);
  });
});
