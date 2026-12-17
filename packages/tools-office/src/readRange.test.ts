import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Document, Packer, Paragraph } from "docx";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { readDocument } from "./read.js";

let cwd: string;
beforeEach(async () => { cwd = await mkdtemp(join(tmpdir(), "coatcard-read-range-")); });
afterEach(async () => {
  if (!cwd || !resolve(cwd).startsWith(join(resolve(tmpdir()), "coatcard-read-range-"))) throw new Error("Unexpected temporary fixture");
  for (const item of await readdir(cwd)) await unlink(join(cwd, item));
  await rmdir(cwd);
});
const read = (path: string, range?: { unit: "page" | "paragraph"; start: number; end?: number; offset?: number }) =>
  readDocument.run(readDocument.schema.parse({ path, range }), { cwd });

it("reads only the requested PDF middle pages and reports their actual page numbers and file byte length", async () => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const label of ["Intro-only", "Middle-only", "Closing-only", "Appendix-only"]) {
    pdf.addPage().drawText(label, { font });
  }
  const bytes = await pdf.save();
  await writeFile(join(cwd, "fixture.pdf"), bytes);
  const result = await read("fixture.pdf", { unit: "page", start: 2, end: 3 });
  expect(result).toContain(`page 2–3 of 4; source file ${bytes.length} bytes`);
  expect(result).toContain("## Page 2 of 4");
  expect(result).toContain("Middle-only");
  expect(result).toContain("Closing-only");
  expect(result).not.toContain("Intro-only");
  expect(result).not.toContain("Appendix-only");
  expect(result).toContain("No visual rendering or OCR");
  await expect(read("fixture.pdf", { unit: "page", start: 4, end: 5 })).rejects.toThrow(/outside this document/);
  await expect(read("fixture.pdf", { unit: "paragraph", start: 1 })).rejects.toThrow(/page for PDF/);
});

it("finds a DOCX middle text block beyond default clipping and returns bounded follow-up offsets", async () => {
  const longIntro = "a".repeat(205_000);
  const longMiddle = "Middle chapter: " + "b".repeat(9_000) + " Final middle marker.";
  const bytes = await Packer.toBuffer(new Document({ sections: [{ children: [
    new Paragraph(longIntro), new Paragraph(longMiddle), new Paragraph("Closing-only"),
  ] }] }));
  await writeFile(join(cwd, "fixture.docx"), bytes);
  const defaultRead = await read("fixture.docx");
  expect(defaultRead).not.toContain("Middle chapter");
  const range = { unit: "paragraph" as const, start: 2 };
  const markUntrusted = vi.fn();
  const first = await readDocument.run(readDocument.schema.parse({ path: "fixture.docx", range }), { cwd, markUntrusted });
  expect(first).toContain(`paragraph 2–2 of 3; source file ${bytes.length} bytes`);
  expect(first).toContain("Middle chapter:");
  expect(first).not.toContain("Final middle marker");
  expect(first).not.toContain("Closing-only");
  expect(first).toContain("offsets [0, 8000)");
  expect(first).toContain("same range and offset 8000");
  expect(first.length).toBeLessThan(12_000);
  expect(markUntrusted).toHaveBeenCalledWith("document");
  const rest = await read("fixture.docx", { ...range, offset: 8000 });
  expect(rest).toContain("Final middle marker.");
  expect(rest).not.toContain("Closing-only");
  expect(rest).not.toContain("same range and offset");
});

it("rejects reversed or oversize selections rather than silently widening or clipping the range", () => {
  expect(readDocument.schema.safeParse({ path: "fixture.pdf", range: { unit: "page", start: 5, end: 4 } }).success).toBe(false);
  expect(readDocument.schema.safeParse({ path: "fixture.pdf", range: { unit: "page", start: 1, end: 11 } }).success).toBe(false);
});