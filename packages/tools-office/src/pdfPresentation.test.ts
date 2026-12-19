import { describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDFDocument, PDFPage } from "pdf-lib";
import { createPdf, mergePdf } from "./pdf.js";
import { readDocument } from "./read.js";

async function fixture(run: (cwd: string) => Promise<void>) {
  const cwd = await mkdtemp(join(tmpdir(), "coatcard-presentation-"));
  try { await run(cwd); }
  finally {
    await unlink(join(cwd, "guide.pdf")).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; });
    await rmdir(cwd);
  }
}

describe("PDF code panels and list presentation", () => {
  it("never overwrites an input when a PDF merge reuses its output filename", () => fixture(async cwd => {
    const path = "guide.pdf";
    const merged = join(cwd, "merged.pdf");
    await createPdf.run(createPdf.schema.parse({ path, blocks: [{ type: "paragraph", text: "Original" }] }), { cwd });
    const before = await readFile(join(cwd, path));
    await expect(mergePdf.run({ paths: [path, path], out: path }, { cwd })).rejects.toThrow(/already exists/);
    expect(await readFile(join(cwd, path))).toEqual(before);
    try {
      await mergePdf.run({ paths: [path, path], out: "merged.pdf" }, { cwd });
      expect((await PDFDocument.load(await readFile(merged))).getPageCount()).toBe(2);
      await expect(mergePdf.run({ paths: [path], out: "merged.pdf" }, { cwd })).rejects.toThrow(/already exists/);
    } finally { await unlink(merged).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; }); }
  }));

  it("renders only one opening title and one number per item without removing real numbered text", () => fixture(async cwd => {
    const path = "guide.pdf";
    await createPdf.run(createPdf.schema.parse({ path, title: "Java 21 Cheat Sheet", blocks: [
      { type: "heading", level: 1, text: "Java 21 Quick Reference Cheat Sheet" },
      { type: "heading", level: 2, text: "Compile and run" },
      { type: "numbered", items: ["1. Save HelloWorld.java", "2) Run javac HelloWorld.java", "Java 21 is installed", "2024. Keep this date as text"] },
      { type: "heading", level: 2, text: "Java 21 Cheat Sheet: troubleshooting" },
    ] }), { cwd });
    const text = await readDocument.run(readDocument.schema.parse({ path }), { cwd });
    expect(text).toContain("Java 21 Cheat Sheet");
    expect(text).not.toContain("Quick Reference Cheat Sheet");
    expect(text).toContain("Java 21 Cheat Sheet: troubleshooting");
    expect(text.match(/\b1\./g)).toHaveLength(1);
    expect(text.match(/\b2\./g)).toHaveLength(1);
    expect(text).toContain("2024. Keep this date as text");
  }));

  it("rejects a table row too tall to fit rather than writing a clipped PDF", () => fixture(async cwd => {
    const path = "guide.pdf";
    const args = createPdf.schema.parse({ path, blocks: [{ type: "table", rows: [["Heading"], ["long text ".repeat(1200)]] }] });
    await expect(createPdf.run(args, { cwd })).rejects.toThrow(/table row is too tall.*No PDF was written/);
    await expect(readFile(join(cwd, path))).rejects.toMatchObject({ code: "ENOENT" });
  }));

  it("paints one code background before any glyphs on each page, keeping all baselines inside", () => fixture(async cwd => {
    const background = vi.spyOn(PDFPage.prototype, "drawRectangle");
    const glyph = vi.spyOn(PDFPage.prototype, "drawText");
    try {
      const lines = Array.from({ length: 125 }, (_, n) => "    System.out.println(" + n + ");");
      const path = "guide.pdf";
      await createPdf.run(createPdf.schema.parse({ path, blocks: [
        { type: "code", text: lines.join("\n") },
      ] }), { cwd });
      const panels = background.mock.calls.map(([options], i) => ({
        options, page: background.mock.contexts[i], order: background.mock.invocationCallOrder[i]!,
      }));
      expect(panels.length).toBeGreaterThan(1);
      expect(new Set(panels.map(panel => panel.page)).size).toBe(panels.length);
      const code = glyph.mock.calls.flatMap(([text, options], i) =>
        text.includes("System.out.println") ? [{ text, y: options?.y ?? 0, page: glyph.mock.contexts[i], order: glyph.mock.invocationCallOrder[i]! }] : []);
      expect(code.map(line => line.text)).toEqual(lines);
      for (const line of code) {
        const panel = panels.find(p => p.page === line.page)!;
        expect(panel.order).toBeLessThan(line.order);
        expect(line.y).toBeGreaterThan(panel.options!.y! + 2);
        expect(line.y).toBeLessThan(panel.options!.y! + panel.options!.height! - 9);
      }
    } finally {
      background.mockRestore();
      glyph.mockRestore();
    }
  }));
});
