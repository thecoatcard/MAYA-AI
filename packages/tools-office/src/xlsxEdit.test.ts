import { describe, it, expect } from "vitest";
import ExcelJS from "exceljs";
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

async function loadWithExcelJs(filePath: string): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  const buf = await readFile(filePath);
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  return wb;
}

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

    // Independent second reader (exceljs) validation
    const wbV2 = await loadWithExcelJs(join(cwd, "report.v2.xlsx"));
    const dataV2 = wbV2.getWorksheet("Data")!;
    expect(dataV2.getCell("A1").value).toBe("Item");
    expect(dataV2.getCell("B2").value).toBe(42);
    expect(dataV2.getCell("B3").value).toBeNull();
    const wbV3 = await loadWithExcelJs(join(cwd, "report.v3.xlsx"));
    expect(wbV3.getWorksheet("Data")!.getCell("B2").value).toBe(99);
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

    // Validate output with validateDocument and exceljs
    const val = JSON.parse(await validateDocument.run(validateDocument.schema.parse({ path: "types.out.xlsx" }), { cwd }));
    expect(val.valid, val.errors.join("; ")).toBe(true);

    const wbTypes = await loadWithExcelJs(join(cwd, "types.out.xlsx"));
    const wsTypes = wbTypes.getWorksheet("Data")!;
    expect(wsTypes.getCell("A3").value).toBe("Item");
    expect(wsTypes.getCell("A4").value).toBe("  New Label  ");
    expect(wsTypes.getCell("A2").value).toBe("Updated Inline");
    expect(wsTypes.getCell("C1").value).toBe(123);
    expect(wsTypes.getCell("E2").value).toBe(true);
    expect((wsTypes.getCell("E3").value as Date).toISOString().slice(0, 10)).toBe("2025-03-15");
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
    expect(JSON.parse(res).summary).toContain('fullCalcOnLoad="1"');
    expect(JSON.parse(res).uncachedFormulas).toEqual(["Data!C2"]);
    expect(JSON.parse(res).warning).toBe(
      "Do not quote computed numbers from uncachedFormulas until recalculated in Excel or LibreOffice.",
    );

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

    // Independent second reader (exceljs) validation of formulas
    const wbSf = await loadWithExcelJs(join(cwd, "sf.v2.xlsx"));
    const wsSf = wbSf.getWorksheet("Data")!;
    expect((wsSf.getCell("C2").value as ExcelJS.CellFormulaValue).formula).toBe("SUM(B2:B4)");
    expect((wsSf.getCell("C3").value as ExcelJS.CellFormulaValue).formula).toBe("B3*2");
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

    const wbOps = await loadWithExcelJs(join(cwd, "ops.v2.xlsx"));
    const wsOpsData = wbOps.getWorksheet("Data")!;
    expect(wsOpsData.getCell("A2").value).toBe("Inserted");
    expect(wsOpsData.getCell("B2").value).toBe(50);
    expect(wsOpsData.getCell("B2").numFmt).toBe("0.0%");
    expect(wsOpsData.getCell("B3").value).toBe(10);
    expect(wsOpsData.getCell("B3").numFmt).toBe("0.0%");
    const wsOpsSummary = wbOps.getWorksheet("Summary")!;
    expect(wsOpsSummary.getCell("A1").value).toBe("Metric");
    expect((wsOpsSummary.getCell("B2").value as ExcelJS.CellFormulaValue).formula).toBe("SUM(Data!B2:B5)");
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

  it("updates cross-sheet formulas, definedNames, _xlnm.Print_Area, table refs/autoFilter, sheet autoFilter, conditionalFormatting, hyperlinks, and preserves full-column refs on add_rows", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "xlsx-edit-addrows-all-"));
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
  <Override PartName="/xl/tables/table1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml"/>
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
</Relationships>`,
    );
    zip.file(
      "xl/workbook.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="${SS_NS}" xmlns:r="${R_NS}">
  <sheets>
    <sheet name="Data" sheetId="1" r:id="rId1"/>
    <sheet name="Summary" sheetId="2" r:id="rId2"/>
  </sheets>
  <definedNames>
    <definedName name="SalesRange">Data!$B$2:$B$3</definedName>
    <definedName name="_xlnm.Print_Area" localSheetId="0">Data!$A$1:$C$4</definedName>
    <definedName name="FullCol">Data!$A:$A</definedName>
  </definedNames>
</workbook>`,
    );
    zip.file(
      "xl/tables/table1.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<table xmlns="${SS_NS}" id="1" name="Table1" displayName="Table1" ref="A1:B3">
  <autoFilter ref="A1:B3"/>
  <tableColumns count="2"><tableColumn id="1" name="Item"/><tableColumn id="2" name="Amount"/></tableColumns>
</table>`,
    );
    zip.file(
      "xl/worksheets/_rels/sheet1.xml.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/table1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com" TargetMode="External"/>
</Relationships>`,
    );
    zip.file(
      "xl/worksheets/sheet1.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="${SS_NS}" xmlns:r="${R_NS}">
  <dimension ref="A1:D4"/>
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c><c r="B1" t="inlineStr"><is><t>Amount</t></is></c><c r="C1"><f>SUM(B2:B3)+SUM(B:B)</f><v>30</v></c></row>
    <row r="2"><c r="A2" t="inlineStr"><is><t>A</t></is></c><c r="B2"><v>10</v></c></row>
    <row r="3"><c r="A3" t="inlineStr"><is><t>B</t></is></c><c r="B3"><v>20</v></c><c r="C3"><f>Summary!A2+B3</f><v>25</v></c></row>
    <row r="4"><c r="A4" t="inlineStr"><is><t>Link</t></is></c></row>
  </sheetData>
  <autoFilter ref="A1:B3"/>
  <mergeCells count="1"><mergeCell ref="D2:D3"/></mergeCells>
  <conditionalFormatting sqref="B2:B3 C:C">
    <cfRule type="expression" priority="1"><formula>B2&gt;10</formula></cfRule>
  </conditionalFormatting>
  <hyperlinks>
    <hyperlink ref="A4" r:id="rId2" location="Data!B3"/>
  </hyperlinks>
  <tableParts count="1"><tablePart r:id="rId1"/></tableParts>
</worksheet>`,
    );
    zip.file(
      "xl/worksheets/sheet2.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="${SS_NS}" xmlns:r="${R_NS}">
  <dimension ref="A1:B2"/>
  <sheetData>
    <row r="1"><c r="A1"><f>SUM(Data!B2:B3)+SUM(Data!B:D)</f><v>30</v></c></row>
    <row r="2"><c r="A2"><v>5</v></c><c r="B2"><f>A2+Data!B3</f><v>25</v></c></row>
  </sheetData>
</worksheet>`,
    );
    await writeFile(join(cwd, "ar.xlsx"), await zip.generateAsync({ type: "nodebuffer" }));

    const resRaw = await editXlsx.run(
      editXlsx.schema.parse({
        path: "ar.xlsx",
        operations: [{ op: "add_rows", sheet: "Data", afterRow: 1, rows: [["Inserted1", 99], ["Inserted2", 88]] }],
      }),
      { cwd },
    );
    const res = JSON.parse(resRaw);
    expect(res.uncachedFormulas).toEqual(["Data!C1", "Data!C5", "Summary!A1", "Summary!B2"]);
    expect(res.warning).toBe("Do not quote computed numbers from uncachedFormulas until recalculated in Excel or LibreOffice.");

    const outZip = await JSZip.loadAsync(await readFile(join(cwd, "ar.v2.xlsx")));
    const wbXml = await outZip.files["xl/workbook.xml"]!.async("string");
    expect(wbXml).toContain('<definedName name="SalesRange">Data!$B$4:$B$5</definedName>');
    expect(wbXml).toContain('<definedName name="_xlnm.Print_Area" localSheetId="0">Data!$A$1:$C$6</definedName>');
    expect(wbXml).toContain('<definedName name="FullCol">Data!$A:$A</definedName>');

    const tblXml = await outZip.files["xl/tables/table1.xml"]!.async("string");
    expect(tblXml).toContain('ref="A1:B5"');
    expect(tblXml).toContain('<autoFilter ref="A1:B5"');

    const s1Xml = await outZip.files["xl/worksheets/sheet1.xml"]!.async("string");
    expect(s1Xml).toContain('<autoFilter ref="A1:B5"');
    expect(s1Xml).toContain('mergeCell ref="D4:D5"');
    expect(s1Xml).toContain('sqref="B4:B5 C:C"');
    expect(s1Xml).toContain("<formula>B4&gt;10</formula>");
    expect(s1Xml).toContain('<hyperlink ref="A6" r:id="rId2" location="Data!B5"');
    expect(s1Xml).toContain("SUM(B4:B5)+SUM(B:B)");
    expect(s1Xml).toContain("Summary!A2+B5");

    const s2Xml = await outZip.files["xl/worksheets/sheet2.xml"]!.async("string");
    expect(s2Xml).toContain("SUM(Data!B4:B5)+SUM(Data!B:D)");
    expect(s2Xml).toContain("A2+Data!B5");

    const val = JSON.parse(await validateDocument.run(validateDocument.schema.parse({ path: "ar.v2.xlsx" }), { cwd }));
    expect(val.valid, val.errors.join("; ")).toBe(true);

    // Independent second reader (exceljs) validation
    const wbAr = await loadWithExcelJs(join(cwd, "ar.v2.xlsx"));
    const wsArData = wbAr.getWorksheet("Data")!;
    expect(wsArData.getCell("A2").value).toBe("Inserted1");
    expect(wsArData.getCell("B2").value).toBe(99);
    expect(wsArData.getCell("A3").value).toBe("Inserted2");
    expect(wsArData.getCell("B3").value).toBe(88);
    expect(wsArData.getCell("A4").value).toBe("A");
    expect(wsArData.getCell("B4").value).toBe(10);
    expect((wsArData.getCell("C1").value as ExcelJS.CellFormulaValue).formula).toBe("SUM(B4:B5)+SUM(B:B)");
    expect((wsArData.getCell("C5").value as ExcelJS.CellFormulaValue).formula).toBe("Summary!A2+B5");
    const wsArSummary = wbAr.getWorksheet("Summary")!;
    expect((wsArSummary.getCell("A1").value as ExcelJS.CellFormulaValue).formula).toBe("SUM(Data!B4:B5)+SUM(Data!B:D)");
    expect((wsArSummary.getCell("B2").value as ExcelJS.CellFormulaValue).formula).toBe("A2+Data!B5");
  });

  it("handles 1904 dates, set_cell text safety (=, +, -, @), rich text preservation/refusal, array/dynamic-array refusal, and comments refusal", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "xlsx-edit-edge-"));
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
  <Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
  <Override PartName="/xl/metadata.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheetMetadata+xml"/>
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
  <Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
  <Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sheetMetadata" Target="metadata.xml"/>
</Relationships>`,
    );
    zip.file(
      "xl/workbook.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="${SS_NS}" xmlns:r="${R_NS}">
  <workbookPr date1904="1"/>
  <sheets>
    <sheet name="Main" sheetId="1" r:id="rId1"/>
    <sheet name="Commented" sheetId="2" r:id="rId2"/>
    <sheet name="Threaded" sheetId="3" r:id="rId3"/>
  </sheets>
</workbook>`,
    );
    zip.file(
      "xl/metadata.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<metadata xmlns="${SS_NS}"><metadataTypes count="1"><metadataType name="XLDAPR" minSupportedVersion="120000" copy="1" pasteAll="1" pasteValues="1" merge="1" splitFirst="1" rowColShift="1" clearFormats="1" clearComments="1" assign="1" coerce="1"/></metadataTypes></metadata>`,
    );
    zip.file(
      "xl/sharedStrings.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="${SS_NS}" count="1" uniqueCount="1">
  <si><r><rPr><b/></rPr><t>Bold</t></r><r><t> Text</t></r></si>
</sst>`,
    );
    zip.file(
      "xl/worksheets/sheet1.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="${SS_NS}" xmlns:r="${R_NS}">
  <dimension ref="A1:E4"/>
  <sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><r><t>InlineRich</t></r></is></c></row>
    <row r="2"><c r="C2"><f t="array" ref="C2:C3">B2:B3*2</f><v>10</v></c><c r="D2" cm="1"><f>UNIQUE(A1:A1)</f><v>1</v></c></row>
  </sheetData>
</worksheet>`,
    );
    zip.file(
      "xl/worksheets/_rels/sheet2.xml.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="../comments1.xml"/>
</Relationships>`,
    );
    zip.file(
      "xl/worksheets/sheet2.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="${SS_NS}"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`,
    );
    zip.file(
      "xl/worksheets/_rels/sheet3.xml.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.microsoft.com/office/2017/10/relationships/threadedComment" Target="../threadedComments/threadedComment1.xml"/>
</Relationships>`,
    );
    zip.file(
      "xl/worksheets/sheet3.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="${SS_NS}"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`,
    );
    zip.file(
      "xl/comments1.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<comments xmlns="${SS_NS}"><authors><author>Author</author></authors><commentList><comment ref="A1" authorId="0"><text><t>Note</t></text></comment></commentList></comments>`,
    );
    zip.file(
      "xl/threadedComments/threadedComment1.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<ThreadedComments xmlns="http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments"><threadedComment ref="A1" id="{1}"/></ThreadedComments>`,
    );
    await writeFile(join(cwd, "edge.xlsx"), await zip.generateAsync({ type: "nodebuffer" }));

    // 1. 1904 dates + set_cell text safety (=, +, -, @) + untouched rich text preservation
    const okRes = JSON.parse(
      await editXlsx.run(
        editXlsx.schema.parse({
          path: "edge.xlsx",
          operations: [
            { op: "set_cell", sheet: "Main", cell: "E1", value: "1904-01-01" },
            { op: "set_cell", sheet: "Main", cell: "E2", value: "2025-03-15" },
            { op: "set_cell", sheet: "Main", cell: "A4", value: "=1+1" },
            { op: "set_cell", sheet: "Main", cell: "B4", value: "+SUM(A1:A2)" },
            { op: "set_cell", sheet: "Main", cell: "C4", value: "-100" },
            { op: "set_cell", sheet: "Main", cell: "D4", value: "@SUM(A1)" },
          ],
        }),
        { cwd },
      ),
    );
    expect(okRes.uncachedFormulas).toEqual([]);
    expect(okRes.warning).toBeUndefined();

    const outZip = await JSZip.loadAsync(await readFile(join(cwd, "edge.v2.xlsx")));
    const ssXml = await outZip.files["xl/sharedStrings.xml"]!.async("string");
    expect(ssXml).toContain("<r><rPr><b/></rPr><t>Bold</t></r>");
    const s1Doc = new DOMParser().parseFromString(await outZip.files["xl/worksheets/sheet1.xml"]!.async("string"), "text/xml");
    const byRef = new Map<string, any>();
    const cells = s1Doc.getElementsByTagNameNS(SS_NS, "c");
    for (let i = 0; i < cells.length; i++) byRef.set(cells.item(i).getAttribute("r"), cells.item(i));
    expect(byRef.get("E1").getElementsByTagNameNS(SS_NS, "v").item(0).textContent).toBe("0");
    expect(byRef.get("E2").getElementsByTagNameNS(SS_NS, "v").item(0).textContent).toBe("44269");
    for (const ref of ["A4", "B4", "C4", "D4"]) {
      expect(byRef.get(ref).getAttribute("t")).toBe("s");
      expect(byRef.get(ref).getElementsByTagNameNS(SS_NS, "f").length).toBe(0);
    }

    // Independent second reader (exceljs) validation of 1904 dates & text safety
    const wbEdge = await loadWithExcelJs(join(cwd, "edge.v2.xlsx"));
    const wsEdge = wbEdge.getWorksheet("Main")!;
    expect((wsEdge.getCell("E1").value as Date).toISOString().slice(0, 10)).toBe("1904-01-01");
    expect((wsEdge.getCell("E2").value as Date).toISOString().slice(0, 10)).toBe("2025-03-15");
    expect(wsEdge.getCell("A4").value).toBe("=1+1");
    expect(wsEdge.getCell("B4").value).toBe("+SUM(A1:A2)");
    expect(wsEdge.getCell("C4").value).toBe("-100");
    expect(wsEdge.getCell("D4").value).toBe("@SUM(A1)");

    // 2. Rich text cell overwrite refused (sharedStrings rich & inlineStr rich)
    await expect(
      editXlsx.run(editXlsx.schema.parse({ path: "edge.xlsx", operations: [{ op: "set_cell", sheet: "Main", cell: "A1", value: "plain" }] }), { cwd }),
    ).rejects.toThrow(/rich text/i);
    await expect(
      editXlsx.run(editXlsx.schema.parse({ path: "edge.xlsx", operations: [{ op: "set_cell", sheet: "Main", cell: "B1", value: "plain" }] }), { cwd }),
    ).rejects.toThrow(/rich text/i);

    // 3. Array & dynamic-array formula overlap/shift refused
    await expect(
      editXlsx.run(editXlsx.schema.parse({ path: "edge.xlsx", operations: [{ op: "set_cell", sheet: "Main", cell: "C3", value: 1 }] }), { cwd }),
    ).rejects.toThrow(/array/i);
    await expect(
      editXlsx.run(editXlsx.schema.parse({ path: "edge.xlsx", operations: [{ op: "set_cell", sheet: "Main", cell: "D2", value: 1 }] }), { cwd }),
    ).rejects.toThrow(/array/i);
    await expect(
      editXlsx.run(editXlsx.schema.parse({ path: "edge.xlsx", operations: [{ op: "add_rows", sheet: "Main", afterRow: 1, rows: [["x"]] }] }), { cwd }),
    ).rejects.toThrow(/array/i);

    // 4. Comments & threaded comments refused
    await expect(
      editXlsx.run(editXlsx.schema.parse({ path: "edge.xlsx", operations: [{ op: "set_cell", sheet: "Commented", cell: "A1", value: 2 }] }), { cwd }),
    ).rejects.toThrow(/comments/i);
    await expect(
      editXlsx.run(editXlsx.schema.parse({ path: "edge.xlsx", operations: [{ op: "add_rows", sheet: "Threaded", rows: [["x"]] }] }), { cwd }),
    ).rejects.toThrow(/threaded comments/i);
  });

  it("enforces set_cell text safety (=SUM(A1:A2), +1+1, -1+1, @SUM(A1)) in both sharedStrings and inlineStr", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "xlsx-edit-textsafe-"));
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
<workbook xmlns="${SS_NS}" xmlns:r="${R_NS}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    );
    zip.file(
      "xl/worksheets/sheet1.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="${SS_NS}">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>orig1</t></is></c>
      <c r="B1" t="inlineStr"><is><t>orig2</t></is></c>
      <c r="C1" t="inlineStr"><is><t>orig3</t></is></c>
      <c r="D1" t="inlineStr"><is><t>orig4</t></is></c>
    </row>
  </sheetData>
</worksheet>`,
    );
    await writeFile(join(cwd, "safe.xlsx"), await zip.generateAsync({ type: "nodebuffer" }));

    const payloads = ["=SUM(A1:A2)", "+1+1", "-1+1", "@SUM(A1)"];
    const res = JSON.parse(
      await editXlsx.run(
        editXlsx.schema.parse({
          path: "safe.xlsx",
          operations: [
            // Overwrite inlineStr cells -> stay t="inlineStr"
            { op: "set_cell", sheet: "Sheet1", cell: "A1", value: payloads[0]! },
            { op: "set_cell", sheet: "Sheet1", cell: "B1", value: payloads[1]! },
            { op: "set_cell", sheet: "Sheet1", cell: "C1", value: payloads[2]! },
            { op: "set_cell", sheet: "Sheet1", cell: "D1", value: payloads[3]! },
            // New cells -> stored in sharedStrings with t="s"
            { op: "set_cell", sheet: "Sheet1", cell: "A2", value: payloads[0]! },
            { op: "set_cell", sheet: "Sheet1", cell: "B2", value: payloads[1]! },
            { op: "set_cell", sheet: "Sheet1", cell: "C2", value: payloads[2]! },
            { op: "set_cell", sheet: "Sheet1", cell: "D2", value: payloads[3]! },
          ],
        }),
        { cwd },
      ),
    );
    expect(res.uncachedFormulas).toEqual([]);
    expect(res.warning).toBeUndefined();

    const outZip = await JSZip.loadAsync(await readFile(join(cwd, "safe.v2.xlsx")));
    const s1Doc = new DOMParser().parseFromString(await outZip.files["xl/worksheets/sheet1.xml"]!.async("string"), "text/xml");
    const byRef = new Map<string, any>();
    const list = s1Doc.getElementsByTagNameNS(SS_NS, "c");
    for (let i = 0; i < list.length; i++) byRef.set(list.item(i).getAttribute("r"), list.item(i));

    for (const ref of ["A1", "B1", "C1", "D1"]) {
      expect(byRef.get(ref).getAttribute("t")).toBe("inlineStr");
      expect(byRef.get(ref).getElementsByTagNameNS(SS_NS, "f").length).toBe(0);
    }
    for (const ref of ["A2", "B2", "C2", "D2"]) {
      expect(byRef.get(ref).getAttribute("t")).toBe("s");
      expect(byRef.get(ref).getElementsByTagNameNS(SS_NS, "f").length).toBe(0);
    }

    const wb = await loadWithExcelJs(join(cwd, "safe.v2.xlsx"));
    const ws = wb.getWorksheet("Sheet1")!;
    payloads.forEach((expected, idx) => {
      const col = String.fromCharCode(65 + idx);
      expect(ws.getCell(`${col}1`).value).toBe(expected);
      expect(ws.getCell(`${col}2`).value).toBe(expected);
    });
  });

  it("keeps unrelated sheet2.xml byte-identical (SHA-256) when editing Sheet1 and reports uncachedFormulas", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "xlsx-edit-hash-"));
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
</Relationships>`,
    );
    zip.file(
      "xl/workbook.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="${SS_NS}" xmlns:r="${R_NS}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/><sheet name="Sheet2" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    );
    zip.file(
      "xl/worksheets/sheet1.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="${SS_NS}"><sheetData><row r="1"><c r="A1"><v>10</v></c><c r="B1"><v>20</v></c></row></sheetData></worksheet>`,
    );
    zip.file(
      "xl/worksheets/sheet2.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="${SS_NS}"><sheetData><row r="1"><c r="A1"><v>999</v></c></row></sheetData></worksheet>`,
    );
    await writeFile(join(cwd, "two.xlsx"), await zip.generateAsync({ type: "nodebuffer" }));

    const origZip = await JSZip.loadAsync(await readFile(join(cwd, "two.xlsx")));
    const sheet2Before = sha256(await origZip.files["xl/worksheets/sheet2.xml"]!.async("nodebuffer"));

    const res = JSON.parse(
      await editXlsx.run(
        editXlsx.schema.parse({
          path: "two.xlsx",
          operations: [{ op: "set_formula", sheet: "Sheet1", cell: "C2", formula: "A1+B1" }],
        }),
        { cwd },
      ),
    );
    expect(res.uncachedFormulas).toEqual(["Sheet1!C2"]);
    expect(res.warning).toContain("Do not quote computed numbers from uncachedFormulas");

    const outZip = await JSZip.loadAsync(await readFile(join(cwd, "two.v2.xlsx")));
    const sheet2After = sha256(await outZip.files["xl/worksheets/sheet2.xml"]!.async("nodebuffer"));
    expect(sheet2After).toBe(sheet2Before);

    const wb = await loadWithExcelJs(join(cwd, "two.v2.xlsx"));
    expect((wb.getWorksheet("Sheet1")!.getCell("C2").value as ExcelJS.CellFormulaValue).formula).toBe("A1+B1");
    expect(wb.getWorksheet("Sheet2")!.getCell("A1").value).toBe(999);
  });
});

describe("add_rows 9-item hardening suite", () => {
  async function buildTwoSheetAddRowsFixture(
    dir: string,
    opts?: {
      definedNamesXml?: string;
      tableXml?: string;
      sheet1ExtraXml?: string;
      sheet1RelsXml?: string;
      sheet2RowsXml?: string;
    },
  ): Promise<string> {
    const zip = new JSZip();
    const hasTable = Boolean(opts?.tableXml);
    zip.file(
      "[Content_Types].xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.workbook.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>${
    hasTable
      ? `\n  <Override PartName="/xl/tables/table1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml"/>`
      : ""
  }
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
</Relationships>`,
    );
    zip.file(
      "xl/workbook.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="${SS_NS}" xmlns:r="${R_NS}">
  <sheets>
    <sheet name="Sheet1" sheetId="1" r:id="rId1"/>
    <sheet name="Sheet2" sheetId="2" r:id="rId2"/>
  </sheets>${opts?.definedNamesXml ? `\n  ${opts.definedNamesXml}` : ""}
</workbook>`,
    );
    if (opts?.tableXml) {
      zip.file("xl/tables/table1.xml", opts.tableXml);
    }
    if (opts?.sheet1RelsXml) {
      zip.file("xl/worksheets/_rels/sheet1.xml.rels", opts.sheet1RelsXml);
    }
    zip.file(
      "xl/worksheets/sheet1.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="${SS_NS}" xmlns:r="${R_NS}">
  <dimension ref="A1:D4"/>
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c><c r="B1" t="inlineStr"><is><t>Val</t></is></c></row>
    <row r="2"><c r="A2" t="inlineStr"><is><t>Row2</t></is></c><c r="B2"><v>10</v></c></row>
    <row r="3"><c r="A3" t="inlineStr"><is><t>Row3</t></is></c><c r="B3"><v>20</v></c></row>
    <row r="4"><c r="A4" t="inlineStr"><is><t>Row4</t></is></c><c r="B4"><v>30</v></c></row>
  </sheetData>${opts?.sheet1ExtraXml ? `\n  ${opts.sheet1ExtraXml}` : ""}
</worksheet>`,
    );
    zip.file(
      "xl/worksheets/sheet2.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="${SS_NS}" xmlns:r="${R_NS}">
  <dimension ref="A1:B2"/>
  <sheetData>${
    opts?.sheet2RowsXml ??
    `<row r="1"><c r="A1"><v>1</v></c></row>`
  }</sheetData>
</worksheet>`,
    );
    const outPath = join(dir, "fixture.xlsx");
    await writeFile(outPath, await zip.generateAsync({ type: "nodebuffer" }));
    return outPath;
  }

  it("1. updates cross-sheet formulas on Sheet2 referencing Sheet1!A3 when rows inserted on Sheet1", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "xlsx-9-xsheet-"));
    await buildTwoSheetAddRowsFixture(cwd, {
      sheet2RowsXml: `<row r="1"><c r="A1"><f>Sheet1!B3+1</f><v>21</v></c><c r="B1"><f>SUM(Sheet1!B2:B4)</f><v>60</v></c></row>`,
    });
    const res = JSON.parse(
      await editXlsx.run(
        editXlsx.schema.parse({ path: "fixture.xlsx", operations: [{ op: "add_rows", sheet: "Sheet1", afterRow: 1, rows: [["New", 5]] }] }),
        { cwd },
      ),
    );
    expect(res.uncachedFormulas).toEqual(["Sheet2!A1", "Sheet2!B1"]);
    const wb = await loadWithExcelJs(join(cwd, "fixture.v2.xlsx"));
    const s2 = wb.getWorksheet("Sheet2")!;
    expect((s2.getCell("A1").value as ExcelJS.CellFormulaValue).formula).toBe("Sheet1!B4+1");
    expect((s2.getCell("B1").value as ExcelJS.CellFormulaValue).formula).toBe("SUM(Sheet1!B3:B5)");
  });

  it("2. updates definedNames in xl/workbook.xml when rows inserted on target sheet", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "xlsx-9-defnames-"));
    await buildTwoSheetAddRowsFixture(cwd, {
      definedNamesXml: `<definedNames><definedName name="TargetRange">Sheet1!$B$2:$B$4</definedName><definedName name="OtherSheet">Sheet2!$A$1</definedName></definedNames>`,
    });
    await editXlsx.run(
      editXlsx.schema.parse({ path: "fixture.xlsx", operations: [{ op: "add_rows", sheet: "Sheet1", afterRow: 1, rows: [["New1", 5], ["New2", 6]] }] }),
      { cwd },
    );
    const outZip = await JSZip.loadAsync(await readFile(join(cwd, "fixture.v2.xlsx")));
    const wbXml = await outZip.files["xl/workbook.xml"]!.async("string");
    expect(wbXml).toContain('<definedName name="TargetRange">Sheet1!$B$4:$B$6</definedName>');
    expect(wbXml).toContain('<definedName name="OtherSheet">Sheet2!$A$1</definedName>');
  });

  it("3. updates table refs and table autoFilter in xl/tables/table1.xml", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "xlsx-9-table-"));
    await buildTwoSheetAddRowsFixture(cwd, {
      tableXml: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><table xmlns="${SS_NS}" id="1" name="Table1" displayName="Table1" ref="A1:B4"><autoFilter ref="A1:B4"/><tableColumns count="2"><tableColumn id="1" name="Item"/><tableColumn id="2" name="Val"/></tableColumns></table>`,
      sheet1RelsXml: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/table1.xml"/></Relationships>`,
      sheet1ExtraXml: `<tableParts count="1"><tablePart r:id="rId1"/></tableParts>`,
    });
    await editXlsx.run(
      editXlsx.schema.parse({ path: "fixture.xlsx", operations: [{ op: "add_rows", sheet: "Sheet1", afterRow: 2, rows: [["Mid", 15]] }] }),
      { cwd },
    );
    const outZip = await JSZip.loadAsync(await readFile(join(cwd, "fixture.v2.xlsx")));
    const tblXml = await outZip.files["xl/tables/table1.xml"]!.async("string");
    expect(tblXml).toContain('ref="A1:B5"');
    expect(tblXml).toContain('<autoFilter ref="A1:B5"');
  });

  it("4. updates sheet <autoFilter ref='...'> on add_rows", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "xlsx-9-autofilter-"));
    await buildTwoSheetAddRowsFixture(cwd, {
      sheet1ExtraXml: `<autoFilter ref="A1:B4"/>`,
    });
    await editXlsx.run(
      editXlsx.schema.parse({ path: "fixture.xlsx", operations: [{ op: "add_rows", sheet: "Sheet1", afterRow: 1, rows: [["A", 1], ["B", 2]] }] }),
      { cwd },
    );
    const outZip = await JSZip.loadAsync(await readFile(join(cwd, "fixture.v2.xlsx")));
    const s1Xml = await outZip.files["xl/worksheets/sheet1.xml"]!.async("string");
    expect(s1Xml).toContain('<autoFilter ref="A1:B6"');
  });

  it("5. updates conditionalFormatting sqref and formula on add_rows", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "xlsx-9-cf-"));
    await buildTwoSheetAddRowsFixture(cwd, {
      sheet1ExtraXml: `<conditionalFormatting sqref="B2:B4"><cfRule type="expression" priority="1"><formula>B2&gt;10</formula></cfRule></conditionalFormatting>`,
    });
    await editXlsx.run(
      editXlsx.schema.parse({ path: "fixture.xlsx", operations: [{ op: "add_rows", sheet: "Sheet1", afterRow: 1, rows: [["X", 9]] }] }),
      { cwd },
    );
    const outZip = await JSZip.loadAsync(await readFile(join(cwd, "fixture.v2.xlsx")));
    const s1Xml = await outZip.files["xl/worksheets/sheet1.xml"]!.async("string");
    expect(s1Xml).toContain('sqref="B3:B5"');
    expect(s1Xml).toContain("<formula>B3&gt;10</formula>");
  });

  it("6. refuses add_rows clearly when dataValidation sqref would be shifted", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "xlsx-9-dv-"));
    await buildTwoSheetAddRowsFixture(cwd, {
      sheet1ExtraXml: `<dataValidations count="1"><dataValidation type="list" sqref="C2:C4"><formula1>"A,B"</formula1></dataValidation></dataValidations>`,
    });
    await expect(
      editXlsx.run(
        editXlsx.schema.parse({ path: "fixture.xlsx", operations: [{ op: "add_rows", sheet: "Sheet1", afterRow: 1, rows: [["X", 1]] }] }),
        { cwd },
      ),
    ).rejects.toThrow(/dataValidation/i);
  });

  it("7. updates hyperlinks ref and location on add_rows", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "xlsx-9-link-"));
    await buildTwoSheetAddRowsFixture(cwd, {
      sheet1RelsXml: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com" TargetMode="External"/></Relationships>`,
      sheet1ExtraXml: `<hyperlinks><hyperlink ref="A4" r:id="rId1" location="Sheet1!B3"/></hyperlinks>`,
    });
    await editXlsx.run(
      editXlsx.schema.parse({ path: "fixture.xlsx", operations: [{ op: "add_rows", sheet: "Sheet1", afterRow: 1, rows: [["X", 1]] }] }),
      { cwd },
    );
    const outZip = await JSZip.loadAsync(await readFile(join(cwd, "fixture.v2.xlsx")));
    const s1Xml = await outZip.files["xl/worksheets/sheet1.xml"]!.async("string");
    expect(s1Xml).toContain('<hyperlink ref="A5" r:id="rId1" location="Sheet1!B4"');
  });

  it("8. updates _xlnm.Print_Area in definedNames on add_rows", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "xlsx-9-print-"));
    await buildTwoSheetAddRowsFixture(cwd, {
      definedNamesXml: `<definedNames><definedName name="_xlnm.Print_Area" localSheetId="0">Sheet1!$A$1:$B$4</definedName></definedNames>`,
    });
    await editXlsx.run(
      editXlsx.schema.parse({ path: "fixture.xlsx", operations: [{ op: "add_rows", sheet: "Sheet1", afterRow: 1, rows: [["X", 1], ["Y", 2]] }] }),
      { cwd },
    );
    const outZip = await JSZip.loadAsync(await readFile(join(cwd, "fixture.v2.xlsx")));
    const wbXml = await outZip.files["xl/workbook.xml"]!.async("string");
    expect(wbXml).toContain('<definedName name="_xlnm.Print_Area" localSheetId="0">Sheet1!$A$1:$B$6</definedName>');
  });

  it("9. updates merged cells (<mergeCell ref='...'>) on add_rows", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "xlsx-9-merge-"));
    await buildTwoSheetAddRowsFixture(cwd, {
      sheet1ExtraXml: `<mergeCells count="1"><mergeCell ref="C2:D3"/></mergeCells>`,
    });
    await editXlsx.run(
      editXlsx.schema.parse({ path: "fixture.xlsx", operations: [{ op: "add_rows", sheet: "Sheet1", afterRow: 1, rows: [["X", 1]] }] }),
      { cwd },
    );
    const outZip = await JSZip.loadAsync(await readFile(join(cwd, "fixture.v2.xlsx")));
    const s1Xml = await outZip.files["xl/worksheets/sheet1.xml"]!.async("string");
    expect(s1Xml).toContain('<mergeCell ref="C3:D4"/>');
  });
});

it("does not overwrite an existing XLSX output", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "xlsx-existing-output-"));
  await buildRichXlsxFixture(join(cwd, "input.xlsx"));
  await writeFile(join(cwd, "existing.xlsx"), "leave intact");
  await expect(editXlsx.run(editXlsx.schema.parse({
    path: "input.xlsx", out: "existing.xlsx", operations: [{ op: "set_cell", sheet: "Data", cell: "B2", value: 99 }],
  }), { cwd })).rejects.toMatchObject({ code: "EEXIST" });
  expect(await readFile(join(cwd, "existing.xlsx"), "utf8")).toBe("leave intact");
});
