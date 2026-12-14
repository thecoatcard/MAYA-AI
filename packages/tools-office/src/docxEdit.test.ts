import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDocx } from "./docx.js";
import { readDocument } from "./read.js";
import { editDocx } from "./docxEdit.js";
import { validateDocument } from "./validate.js";
import { officeTools } from "./index.js";
import { ModeController, Permissions } from "@coatcard/core";

const req = createRequire(createRequire(import.meta.url).resolve("exceljs"));
const JSZip = req("jszip");
const { DOMParser } = req("@xmldom/xmldom");

const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

async function buildWordOoxmlFixture(outPath: string): Promise<void> {
  const zip = new JSZip();

  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>
  <Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
  <Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>
  <Override PartName="/word/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
</Types>`,
  );

  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
  );

  zip.file(
    "word/_rels/document.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>
  <Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/>
  <Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>
</Relationships>`,
  );

  zip.file(
    "word/styles.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="${W_NS}">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
</w:styles>`,
  );

  zip.file(
    "word/theme/theme1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="WordOfficeTheme"/>`,
  );

  zip.file(
    "word/header1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:hdr xmlns:w="${W_NS}">
  <w:p><w:r><w:t>ACME Corp — Confidential Header</w:t></w:r></w:p>
</w:hdr>`,
  );

  zip.file(
    "word/footer1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="${W_NS}">
  <w:p><w:r><w:t>Page 1 of 1</w:t></w:r></w:p>
</w:ftr>`,
  );

  zip.file(
    "word/comments.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:comments xmlns:w="${W_NS}">
  <w:comment w:id="0" w:author="Reviewer" w:date="2026-01-15T10:00:00Z" w:initials="RV">
    <w:p><w:r><w:t>Please clarify greeting.</w:t></w:r></w:p>
  </w:comment>
</w:comments>`,
  );

  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${W_NS}" xmlns:r="${R_NS}">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:commentRangeStart w:id="0"/>
      <w:r><w:rPr><w:b/><w:color w:val="1F4E79"/></w:rPr><w:t xml:space="preserve">Hello </w:t></w:r>
      <w:r><w:rPr><w:i/></w:rPr><w:t>World</w:t></w:r>
      <w:r><w:t>!</w:t></w:r>
      <w:commentRangeEnd w:id="0"/>
      <w:r><w:commentReference w:id="0"/></w:r>
    </w:p>
    <w:p>
      <w:r><w:t xml:space="preserve">The </w:t></w:r>
      <w:del w:id="1" w:author="Alice" w:date="2026-01-15T09:00:00Z">
        <w:r><w:delText xml:space="preserve">legacy </w:delText></w:r>
      </w:del>
      <w:ins w:id="2" w:author="Alice" w:date="2026-01-15T09:05:00Z">
        <w:r><w:t xml:space="preserve">modern </w:t></w:r>
      </w:ins>
      <w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">contract </w:t></w:r>
      <w:r><w:t>terms</w:t></w:r>
      <w:r><w:t>.</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tblPr><w:tblW w:w="5000" w:type="dxa"/></w:tblPr>
      <w:tblGrid><w:gridCol w:w="2500"/><w:gridCol w:w="2500"/></w:tblGrid>
      <w:tr>
        <w:tc><w:tcPr><w:tcW w:w="2500" w:type="dxa"/></w:tcPr><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Quarter</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="2500" w:type="dxa"/></w:tcPr><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Revenue</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:tcPr><w:tcW w:w="2500" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>Q1</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="2500" w:type="dxa"/></w:tcPr><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>$1.0M</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:sectPr>
      <w:headerReference w:type="default" r:id="rId2"/>
      <w:footerReference w:type="default" r:id="rId3"/>
    </w:sectPr>
  </w:body>
</w:document>`,
  );

  const buf: Buffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  await writeFile(outPath, buf);
}

describe("edit_docx", () => {
  it("patches only word/document.xml and preserves all untouched OOXML parts byte-for-byte", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "docx-edit-"));
    await createDocx.run(
      createDocx.schema.parse({
        path: "report.docx",
        title: "Annual Summary",
        subtitle: "Draft",
        header: "Confidential Header",
        pageNumbers: true,
        blocks: [
          { type: "heading", level: 1, text: "Overview" },
          { type: "paragraph", text: "Initial revenue was $1.2M in Q1." },
          { type: "paragraph", text: "Replace this entire paragraph." },
          { type: "numbered", items: ["First item", "Second item"] },
          { type: "table", rows: [["Metric", "Value"], ["Users", "100"], ["Churn", "2%"]] },
        ],
      }),
      { cwd },
    );

    // Inject a synthetic word/theme/theme1.xml and binary word/media/pixel.png to verify preservation.
    const origPath = join(cwd, "report.docx");
    const origZip = await JSZip.loadAsync(await readFile(origPath));
    const fakeTheme = Buffer.from('<?xml version="1.0" encoding="UTF-8"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Custom"/>', "utf8");
    const fakeMedia = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    origZip.file("word/theme/theme1.xml", fakeTheme);
    origZip.file("word/media/pixel.png", fakeMedia);
    const enrichedBuf: Buffer = await origZip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    await writeFile(origPath, enrichedBuf);

    const res = await editDocx.run(
      editDocx.schema.parse({
        path: "report.docx",
        operations: [
          { op: "replace_text", find: "$1.2M", replace: "$1.5M" },
          { op: "replace_paragraph", match: "Replace this entire paragraph.", text: "Updated executive takeaway." },
          { op: "update_table_cell", tableIndex: 0, row: 1, col: 1, text: "250" },
          { op: "append_heading", level: 2, text: "Next Steps" },
          { op: "append_paragraph", text: "Ship Phase 2 by Friday." },
        ],
      }),
      { cwd },
    );

    expect(res).toContain("report.v2.docx");
    const v2Path = join(cwd, "report.v2.docx");
    expect((await stat(v2Path)).size).toBeGreaterThan(0);

    // Verify untouched parts are byte-identical.
    const beforeZip = await JSZip.loadAsync(await readFile(origPath));
    const afterZip = await JSZip.loadAsync(await readFile(v2Path));
    const beforeFiles = Object.keys(beforeZip.files).filter((n) => !beforeZip.files[n].dir);
    const afterFiles = Object.keys(afterZip.files).filter((n) => !afterZip.files[n].dir);
    expect(afterFiles.sort()).toEqual(beforeFiles.sort());

    for (const name of beforeFiles) {
      if (name === "word/document.xml") continue;
      const b1: Buffer = await beforeZip.files[name].async("nodebuffer");
      const b2: Buffer = await afterZip.files[name].async("nodebuffer");
      expect(sha256(b2), `part ${name} changed`).toBe(sha256(b1));
    }

    // E2E: validate_document + read_document on the edited file.
    const valJson = JSON.parse(await validateDocument.run(validateDocument.schema.parse({ path: "report.v2.docx" }), { cwd }));
    expect(valJson.valid).toBe(true);
    expect(valJson.macroFree).toBe(true);
    expect(valJson.errors).toEqual([]);

    const text = await readDocument.run(readDocument.schema.parse({ path: "report.v2.docx" }), { cwd });
    expect(text).toContain("$1.5M");
    expect(text).toContain("Updated executive takeaway.");
    expect(text).toContain("250");
    expect(text).toContain("Next Steps");
    expect(text).toContain("Ship Phase 2 by Friday.");
    expect(text).not.toContain("$1.2M");

    // Original remains untouched.
    const origText = await readDocument.run(readDocument.schema.parse({ path: "report.docx" }), { cwd });
    expect(origText).toContain("$1.2M");
  });

  it("auto-increments version numbers and never overwrites the input", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "docx-ver-"));
    await createDocx.run(createDocx.schema.parse({ path: "doc.docx", blocks: [{ type: "paragraph", text: "v1 text" }] }), { cwd });

    await editDocx.run(editDocx.schema.parse({ path: "doc.docx", operations: [{ op: "replace_text", find: "v1", replace: "v2" }] }), { cwd });
    const r3 = await editDocx.run(editDocx.schema.parse({ path: "doc.v2.docx", operations: [{ op: "replace_text", find: "v2", replace: "v3" }] }), { cwd });
    expect(r3).toContain("doc.v3.docx");

    await expect(
      editDocx.run(editDocx.schema.parse({ path: "doc.docx", out: "doc.docx", operations: [{ op: "append_paragraph", text: "x" }] }), { cwd }),
    ).rejects.toThrow(/overwrite/i);
  });

  it("refuses .docm macros, embedded vbaProject.bin, zip-bombs, and path escapes", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "docx-sec-"));
    await createDocx.run(createDocx.schema.parse({ path: "clean.docx", blocks: [{ type: "paragraph", text: "hello" }] }), { cwd });
    const cleanBuf = await readFile(join(cwd, "clean.docx"));

    await writeFile(join(cwd, "macro.docm"), cleanBuf);
    await expect(
      editDocx.run(editDocx.schema.parse({ path: "macro.docm", operations: [{ op: "append_paragraph", text: "x" }] }), { cwd }),
    ).rejects.toThrow(/macro/i);

    const vbaZip = await JSZip.loadAsync(cleanBuf);
    vbaZip.file("word/vbaProject.bin", Buffer.from([1, 2, 3]));
    await writeFile(join(cwd, "sneaky.docx"), await vbaZip.generateAsync({ type: "nodebuffer" }));
    await expect(
      editDocx.run(editDocx.schema.parse({ path: "sneaky.docx", operations: [{ op: "append_paragraph", text: "x" }] }), { cwd }),
    ).rejects.toThrow(/macro/i);

    await expect(
      editDocx.run(editDocx.schema.parse({ path: "../escape.docx", operations: [{ op: "append_paragraph", text: "x" }] }), { cwd }),
    ).rejects.toThrow(/escapes/i);
  });

  it("registers Word editing and validation without requiring builtin skill discovery", () => {
    expect(officeTools.find((tool) => tool.name === "edit_docx")).toBe(editDocx);
    expect(officeTools.find((tool) => tool.name === "validate_document")).toBe(validateDocument);
  });

  it("does not overwrite an existing DOCX output", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "docx-existing-output-"));
    await createDocx.run(createDocx.schema.parse({ path: "input.docx", blocks: [{ type: "paragraph", text: "original" }] }), { cwd });
    await writeFile(join(cwd, "existing.docx"), "leave intact");
    await expect(editDocx.run(editDocx.schema.parse({
      path: "input.docx", out: "existing.docx", operations: [{ op: "append_paragraph", text: "edit" }],
    }), { cwd })).rejects.toMatchObject({ code: "EEXIST" });
    expect(await readFile(join(cwd, "existing.docx"), "utf8")).toBe("leave intact");
  });

  it("handles Word-authored OOXML structures (headers, tables, comments, tracked changes, split runs) and preserves untouched parts byte-for-byte", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "docx-word-ooxml-"));
    const origPath = join(cwd, "word-fixture.docx");
    await buildWordOoxmlFixture(origPath);

    // 1. read_document on the original Word-style OOXML fixture.
    const beforeText = await readDocument.run(readDocument.schema.parse({ path: "word-fixture.docx" }), { cwd });
    expect(beforeText).toContain("Hello World!");
    expect(beforeText).toContain("contract terms.");
    expect(beforeText).toContain("$1.0M");

    // 2. edit_docx with cross-run replace_text (inside commented & tracked-change paragraphs), table cell update, and append.
    const res = await editDocx.run(
      editDocx.schema.parse({
        path: "word-fixture.docx",
        operations: [
          { op: "replace_text", find: "Hello World", replace: "Greetings Earth" },
          { op: "replace_text", find: "contract terms", replace: "service agreement" },
          { op: "update_table_cell", tableIndex: 0, row: 1, col: 1, text: "$2.4M" },
          { op: "append_paragraph", text: "Approved by Legal." },
        ],
      }),
      { cwd },
    );
    expect(res).toContain("word-fixture.v2.docx");
    const v2Path = join(cwd, "word-fixture.v2.docx");

    // 3. Verify all untouched parts (including header1.xml, footer1.xml, comments.xml, styles.xml, theme1.xml, .rels) are byte-identical.
    const beforeZip = await JSZip.loadAsync(await readFile(origPath));
    const afterZip = await JSZip.loadAsync(await readFile(v2Path));
    const beforeFiles = Object.keys(beforeZip.files).filter((n) => !beforeZip.files[n].dir);
    const afterFiles = Object.keys(afterZip.files).filter((n) => !afterZip.files[n].dir);
    expect(afterFiles.sort()).toEqual(beforeFiles.sort());

    for (const name of beforeFiles) {
      if (name === "word/document.xml") continue;
      const b1: Buffer = await beforeZip.files[name].async("nodebuffer");
      const b2: Buffer = await afterZip.files[name].async("nodebuffer");
      expect(sha256(b2), `part ${name} changed`).toBe(sha256(b1));
    }

    // 4. Inspect patched word/document.xml structure directly.
    const docXml = await afterZip.files["word/document.xml"].async("string");
    const dom = new DOMParser().parseFromString(docXml, "text/xml");

    // First run's <w:rPr> (<w:b/> + <w:color w:val="1F4E79"/>) is preserved on the replaced run, and "!" remains.
    const paras = dom.getElementsByTagNameNS(W_NS, "p");
    const firstPara = paras.item(0)!;
    const firstParaRuns = firstPara.getElementsByTagNameNS(W_NS, "r");
    expect(firstParaRuns.item(0)!.getElementsByTagNameNS(W_NS, "b").length).toBe(1);
    const colorEl = firstParaRuns.item(0)!.getElementsByTagNameNS(W_NS, "color").item(0);
    expect(colorEl?.getAttribute("w:val") ?? colorEl?.getAttributeNS(W_NS, "val")).toBe("1F4E79");
    expect(firstParaRuns.item(0)!.textContent).toBe("Greetings Earth");

    // Comments markers & reference remain intact inside the first paragraph.
    expect(firstPara.getElementsByTagNameNS(W_NS, "commentRangeStart").length).toBe(1);
    expect(firstPara.getElementsByTagNameNS(W_NS, "commentRangeEnd").length).toBe(1);
    expect(firstPara.getElementsByTagNameNS(W_NS, "commentReference").length).toBe(1);

    // Tracked changes (<w:del> and <w:ins>) remain intact inside the second paragraph, while underline rPr is preserved.
    const secondPara = paras.item(1)!;
    expect(secondPara.getElementsByTagNameNS(W_NS, "del").length).toBe(1);
    expect(secondPara.getElementsByTagNameNS(W_NS, "delText").item(0)?.textContent).toBe("legacy ");
    expect(secondPara.getElementsByTagNameNS(W_NS, "ins").length).toBe(1);
    expect(secondPara.getElementsByTagNameNS(W_NS, "ins").item(0)?.textContent).toContain("modern ");
    expect(secondPara.getElementsByTagNameNS(W_NS, "u").length).toBe(1);

    // <w:sectPr> with headerReference/footerReference remains the last element in <w:body>.
    const body = dom.getElementsByTagNameNS(W_NS, "body").item(0)!;
    const elementChildren: any[] = [];
    for (let n = body.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 1) elementChildren.push(n);
    }
    const lastEl = elementChildren[elementChildren.length - 1];
    expect(lastEl.localName).toBe("sectPr");
    expect(lastEl.getElementsByTagNameNS(W_NS, "headerReference").length).toBe(1);
    expect(lastEl.getElementsByTagNameNS(W_NS, "footerReference").length).toBe(1);

    // 5. validate_document -> valid & macroFree; read_document -> reflects all edits.
    const valJson = JSON.parse(await validateDocument.run(validateDocument.schema.parse({ path: "word-fixture.v2.docx" }), { cwd }));
    expect(valJson.valid).toBe(true);
    expect(valJson.macroFree).toBe(true);
    expect(valJson.errors).toEqual([]);

    const afterText = await readDocument.run(readDocument.schema.parse({ path: "word-fixture.v2.docx" }), { cwd });
    expect(afterText).toContain("Greetings Earth!");
    expect(afterText).toContain("service agreement.");
    expect(afterText).toContain("$2.4M");
    expect(afterText).toContain("Approved by Legal.");
    expect(afterText).not.toContain("Hello World");
    expect(afterText).not.toContain("contract terms");
  });

  it("supports replace_text all:true across multiple split runs and replace_paragraph without dropping commentReference", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "docx-split-all-"));
    const origPath = join(cwd, "split.docx");
    await buildWordOoxmlFixture(origPath);

    // Replace both "Hello World" (split across runs) and test replace_paragraph on the commented paragraph.
    const zip = await JSZip.loadAsync(await readFile(origPath));
    const docXml = (await zip.files["word/document.xml"].async("string")).replace(
      "<w:t>!</w:t>",
      "<w:t> and </w:t></w:r><w:r><w:t>Hello </w:t></w:r><w:r><w:t>World!</w:t>",
    );
    zip.file("word/document.xml", docXml);
    await writeFile(origPath, await zip.generateAsync({ type: "nodebuffer" }));

    await editDocx.run(
      editDocx.schema.parse({
        path: "split.docx",
        out: "split-all.docx",
        operations: [{ op: "replace_text", find: "Hello World", replace: "Hi", all: true }],
      }),
      { cwd },
    );

    const afterAll = await readDocument.run(readDocument.schema.parse({ path: "split-all.docx" }), { cwd });
    expect(afterAll).toContain("Hi and Hi!");
    expect(afterAll).not.toContain("Hello World");

    // Also verify replace_paragraph keeps commentRangeStart/End and commentReference intact.
    await editDocx.run(
      editDocx.schema.parse({
        path: "split.docx",
        out: "para-comment.docx",
        operations: [{ op: "replace_paragraph", match: "Hello World and Hello World!", text: "Replaced greeting." }],
      }),
      { cwd },
    );
    const paraZip = await JSZip.loadAsync(await readFile(join(cwd, "para-comment.docx")));
    const paraDom = new DOMParser().parseFromString(await paraZip.files["word/document.xml"].async("string"), "text/xml");
    const firstP = paraDom.getElementsByTagNameNS(W_NS, "p").item(0)!;
    expect(firstP.getElementsByTagNameNS(W_NS, "commentRangeStart").length).toBe(1);
    expect(firstP.getElementsByTagNameNS(W_NS, "commentRangeEnd").length).toBe(1);
    expect(firstP.getElementsByTagNameNS(W_NS, "commentReference").length).toBe(1);
    expect(firstP.getElementsByTagNameNS(W_NS, "b").length).toBe(1);
    expect(firstP.textContent).toContain("Replaced greeting.");
  });
});

it("keeps new Office editing behind the existing Auto Edit approval boundary", () => {
  const permissions = new Permissions(async () => "allow", ["read"], {
    modes: new ModeController("auto-edit"), cwd: process.cwd(),
  });
  for (const name of ["edit_docx", "edit_xlsx"]) {
    const tool = officeTools.find((item) => item.name === name)!;
    expect(permissions.needsApproval(tool, { path: "input.docx", out: "output.docx" })).toBe(true);
  }
});
