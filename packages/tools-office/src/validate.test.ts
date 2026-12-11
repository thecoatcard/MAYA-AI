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
});
