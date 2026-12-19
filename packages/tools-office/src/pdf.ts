import { z } from "zod";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import type { Tool } from "@coatcard/core";
import { inside, blockSchema, stripInlineMd, rectangular, resolveSafeDocumentPath, type Block } from "./util.js";
import { hexToRgbTuple, resolveDocTheme } from "./theme.js";

/**
 * Text is rendered with the standard Helvetica/Courier fonts (WinAnsi / Latin-1 + typographic punctuation).
 * Characters outside that set (CJK, emoji, Cyrillic, ...) cannot be drawn without embedding a Unicode TTF
 * (needs @pdf-lib/fontkit, which is not installed); they are transliterated when possible (accents stripped)
 * and otherwise replaced with "?". create_pdf reports how many were replaced. Use create_docx for such text.
 */
export function makeSanitizer(font: PDFFont) {
  const ok = new Set<number>(font.getCharacterSet());
  const stats = { replaced: 0 };
  const fn = (s: string): string => {
    let out = "";
    for (const ch of s.replace(/\t/g, "    ").replace(/\r\n?/g, "\n")) {
      const cp = ch.codePointAt(0)!;
      if (ch === "\n") { out += ch; continue; }
      if (ok.has(cp)) { out += ch; continue; }
      const base = ch.normalize("NFKD").replace(/[̀-ͯ]/g, "");
      if (base && [...base].every((c) => ok.has(c.codePointAt(0)!))) { out += base; continue; }
      if (/[​-‏️⁠]/.test(ch)) continue; // zero-width / variation selectors
      stats.replaced++;
      out += "?";
    }
    return out;
  };
  return Object.assign(fn, { stats });
}

/** Word-wrap already-sanitised text; over-long words are split. */
export function wrapText(text: string, font: PDFFont, size: number, width: number): string[] {
  const out: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (let w of para.split(" ")) {
      while (w && font.widthOfTextAtSize(w, size) > width) {
        let n = w.length;
        while (n > 1 && font.widthOfTextAtSize(w.slice(0, n), size) > width) n--;
        if (line) { out.push(line); line = ""; }
        out.push(w.slice(0, n));
        w = w.slice(n);
      }
      const t = line ? `${line} ${w}` : w;
      if (font.widthOfTextAtSize(t, size) > width && line) { out.push(line); line = w; } else line = t;
    }
    out.push(line);
  }
  return out;
}

/** Hard wrap by characters, preserving whitespace (code blocks). */
function hardWrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const out: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const ch of para) {
      if (font.widthOfTextAtSize(line + ch, size) > width && line) { out.push(line); line = ""; }
      line += ch;
    }
    out.push(line);
  }
  return out;
}

// Compare just the opening title, not chapter or section headings later in the document.
function titleKey(text: string): string {
  return stripInlineMd(text).normalize("NFKC").toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim()
    .replace(/\bquick reference\b/g, " ").replace(/\s+/g, " ").trim();
}

function numberedText(text: string, number: number): string {
  const prefix = new RegExp("^\\s*" + number + "[.)][ \\t]+(?=\\S)");
  return text.replace(prefix, "");
}

const PW = 595, PH = 842, M = 54;
const INK = rgb(0.1, 0.1, 0.12);

export const createPdf: Tool = {
  name: "create_pdf",
  description:
    "Create a PDF (A4, auto-paginated, wrapped text, page numbers). blocks (in order): heading {level 1-6,text}, paragraph {text}, bullets {items}, numbered {items}, " +
    "table {rows (string[][]), header? default true} drawn as a bordered grid with wrapped cells, code {text}, pagebreak. Optional: title (large title on first page + metadata), pageNumbers (default true). " +
    "Numbered items are plain strings without number prefixes. If title is provided, start blocks with content, not the same title again. " +
    "For a book or study guide, supply real chapter content, examples, and practice at the requested depth; a write receipt only reports pages produced. Set studyBook for a technical teaching manuscript to catch outline-only input. " +
    "Limitation: only Latin-1 text renders (accents OK, smart quotes/bullets OK); CJK, emoji and other scripts become '?' - use create_docx for those.",
  risk: "write",
  schema: z.object({
    path: z.string().describe("Output .pdf path inside the working directory."),
    blocks: z.array(blockSchema),
    title: z.string().optional(),
    pageNumbers: z.boolean().optional(),
    studyBook: z.boolean().optional().describe("For a technical study book, require developed chapters and a worked code block before writing. Does not assess semantic quality."),
  }),
  async run(args, { cwd }) { return renderPdf(args, cwd); },
};

export async function renderPdf(
  { path, blocks, title, pageNumbers, studyBook }: { path: string; blocks: Block[]; title?: string; pageNumbers?: boolean; studyBook?: boolean },
  cwd: string, exclusive = false,
): Promise<string> {
    if (studyBook) {
      let developedChapters = 0;
      let chapter = false, prose = false, workedCode = false;
      for (const block of blocks as Block[]) {
        if (block.type === "heading" && block.level === 1) {
          if (chapter && prose) developedChapters++;
          chapter = true;
          prose = false;
        } else if (chapter && block.type === "paragraph" && block.text.trim()) prose = true;
        else if (chapter && block.type === "code" && block.text.trim()) workedCode = true;
      }
      if (chapter && prose) developedChapters++;
      if (developedChapters < 2 || !workedCode) {
        const missing = [
          developedChapters < 2 ? "need at least two level-1 chapter headings, each followed by a nonempty paragraph before the next level-1 heading (found " + developedChapters + ")" : "",
          !workedCode ? "need a nonempty code block under a chapter" : "",
        ].filter(Boolean).join("; ");
        throw new Error("The study-book draft is still an outline: " + missing + ". List blocks require items. For a long book, use draft_pdf_chapter then assemble_pdf_book; repair only the affected chapter. No PDF was written.");
      }
    }
    const abs = exclusive ? await resolveSafeDocumentPath(cwd, path) : inside(cwd, path);
    const docTheme = await resolveDocTheme(cwd);
    const accentColor = rgb(...hexToRgbTuple(docTheme.colors.primary));
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    const mono = await doc.embedFont(StandardFonts.Courier);
    const clean = makeSanitizer(font);
    if (title) { doc.setTitle(clean(title)); }
    doc.setCreator("Coatcard");
    let page: PDFPage = doc.addPage([PW, PH]);
    let y = PH - M;
    const newPage = () => { page = doc.addPage([PW, PH]); y = PH - M; };
    const ensure = (h: number) => { if (y - h < M) newPage(); };
    const line = (txt: string, f: PDFFont, size: number, x: number, color = INK) => {
      if (txt) page.drawText(txt, { x, y, size, font: f, color });
    };
    /** Draw wrapped text; returns nothing. lead = hanging label drawn on the first line. */
    const draw = (raw: string, f: PDFFont, size: number, indent = 0, lead?: string, color = INK) => {
      const lines = wrapText(clean(stripInlineMd(raw)), f, size, PW - 2 * M - indent);
      lines.forEach((l, i) => {
        ensure(size * 1.35);
        y -= size * 1.35;
        if (i === 0 && lead) line(lead, f, size, M + indent - 14);
        line(l, f, size, M + indent, color);
      });
    };
    const sizes = [22, 17, 14, 12.5, 11.5, 11];

    if (title) { draw(title, bold, 26, 0, undefined, accentColor); y -= 6; page.drawLine({ start: { x: M, y }, end: { x: PW - M, y }, thickness: 1.2, color: accentColor }); y -= 10; }

    const opening = blocks[0];
    const key = title ? titleKey(title) : "";
    const start = !studyBook && !exclusive && key && opening?.type === "heading" && opening.level <= 2 &&
      titleKey(opening.text) === key ? 1 : 0;
    for (let index = start; index < blocks.length; index++) {
      const b = blocks[index]!;
      if (b.type === "heading") {
        const sz = sizes[b.level - 1] ?? 11;
        ensure(sz * 1.35 + 60); // keep with next lines
        y -= b.level <= 2 ? 10 : 6;
        draw(b.text, bold, sz, 0, undefined, accentColor);
        y -= 2;
      } else if (b.type === "paragraph") { draw(b.text, font, 11); y -= 6; }
      else if (b.type === "bullets") { for (const i of b.items) draw(i, font, 11, 18, "•"); y -= 6; }
      else if (b.type === "numbered") { b.items.forEach((i, n) => draw(numberedText(i, n + 1), font, 11, 22, `${n + 1}.`)); y -= 6; }
      else if (b.type === "pagebreak") newPage();
      else if (b.type === "code") {
        const sz = 9, lh = 13, pad = 4;
        const lines = hardWrap(clean(b.text), mono, sz, PW - 2 * M - 12);
        let offset = 0;
        while (offset < lines.length) {
          ensure(lh + 2 * pad);
          const count = Math.min(lines.length - offset, Math.floor((y - M - 2 * pad) / lh));
          const top = y;
          const height = count * lh + 2 * pad;
          // Paint the panel once per page, BEFORE the glyphs. Another row's
          // rectangle must never paint over the previous row's baseline.
          page.drawRectangle({ x: M, y: top - height, width: PW - 2 * M, height, color: rgb(0.95, 0.95, 0.96) });
          for (let i = 0; i < count; i++) {
            y = top - pad - sz - i * lh;
            line(lines[offset + i]!, mono, sz, M + 6);
          }
          y = top - height;
          offset += count;
        }
        y -= 8;
      } else {
        const rows = rectangular(b.rows).map((r) => r.map((c) => clean(stripInlineMd(c))));
        const hasHeader = b.header !== false && rows.length > 1;
        const sz = 9.5, pad = 4, lh = sz * 1.3, avail = PW - 2 * M;
        const cols = rows[0]!.length;
        const word = (c: string) => Math.max(...c.split(/\s+/).map((w) => font.widthOfTextAtSize(w, sz)), 0);
        const mins = Array.from({ length: cols }, (_, i) => Math.min(Math.max(...rows.map((r) => word(r[i]!))) + 2 * pad, avail * 0.4));
        const wants = Array.from({ length: cols }, (_, i) => Math.max(...rows.map((r) => font.widthOfTextAtSize(r[i]!.replace(/\n/g, " "), sz))) + 2 * pad);
        let widths: number[];
        const sumWant = wants.reduce((a, c) => a + c, 0);
        if (sumWant <= avail) widths = wants.map((w) => w * (avail / sumWant));
        else {
          const sumMin = mins.reduce((a, c) => a + c, 0);
          const extra = Math.max(0, avail - sumMin);
          const growth = wants.map((w, i) => Math.max(0, w - mins[i]!));
          const g = growth.reduce((a, c) => a + c, 0) || 1;
          widths = mins.map((m, i) => m + (extra * growth[i]!) / g);
          const tot = widths.reduce((a, c) => a + c, 0);
          widths = widths.map((w) => (w * avail) / tot);
        }
        if (widths.some(width => width <= 2 * pad + sz)) {
          throw new Error("This table has columns too narrow to render legibly. Split it into fewer columns. No PDF was written.");
        }
        const rowHeight = (lines: string[][]) => Math.max(...lines.map(w => w.length)) * lh + 2 * pad;
        const wrapRow = (r: string[], f: PDFFont) => r.map((c, i) => wrapText(c, f, sz, widths[i]! - 2 * pad));
        const headerHeight = hasHeader ? rowHeight(wrapRow(rows[0]!, bold)) : 0;
        const drawRow = (r: string[], isHeader: boolean) => {
          const f = isHeader ? bold : font;
          const wrapped = wrapRow(r, f);
          const h = rowHeight(wrapped);
          if (h + (!isHeader ? headerHeight : 0) > PH - 2 * M) {
            throw new Error("A table row is too tall to fit on a page. Split its content into shorter rows. No PDF was written.");
          }
          if (y - h < M) { newPage(); if (hasHeader && !isHeader) drawRow(rows[0]!, true); }
          let x = M;
          const top = y;
          wrapped.forEach((ls, i) => {
            page.drawRectangle({ x, y: top - h, width: widths[i]!, height: h, borderColor: rgb(0.75, 0.75, 0.78), borderWidth: 0.6, color: isHeader ? accentColor : undefined });
            ls.forEach((l, k) => { if (l) page.drawText(l, { x: x + pad, y: top - pad - sz - k * lh + 2, size: sz, font: f, color: isHeader ? rgb(1, 1, 1) : INK }); });
            x += widths[i]!;
          });
          y = top - h;
        };
        rows.forEach((r, ri) => drawRow(r, hasHeader && ri === 0));
        y -= 10;
      }
    }
    if (pageNumbers !== false) {
      const pages = doc.getPages();
      pages.forEach((p, i) => {
        const t = `Page ${i + 1} of ${pages.length}`;
        p.drawText(t, { x: PW / 2 - font.widthOfTextAtSize(t, 8.5) / 2, y: 28, size: 8.5, font, color: rgb(0.5, 0.5, 0.5) });
      });
    }
    await mkdir(dirname(abs), { recursive: true });
    const bytes = await doc.save();
    if (exclusive) await writeFile(await resolveSafeDocumentPath(cwd, path), bytes, { flag: "wx" });
    else await writeFile(abs, bytes);
    const warn = clean.stats.replaced ? ` Warning: ${clean.stats.replaced} character(s) outside Latin-1 (e.g. CJK/emoji) were replaced with '?'; use create_docx to keep them.` : "";
    return `Wrote ${doc.getPageCount()} page(s) to ${path}.${warn}`;
}

export const mergePdf: Tool = {
  name: "merge_pdf",
  description: "Merge several PDFs (paths, in order) into a new output PDF (out). Choose an unused output name; existing files are never overwritten.",
  risk: "write",
  schema: z.object({ paths: z.array(z.string()).min(1), out: z.string() }),
  async run({ paths, out }, { cwd }) {
    const outAbs = await resolveSafeDocumentPath(cwd, out);
    const merged = await PDFDocument.create();
    for (const p of paths) {
      const src = await PDFDocument.load(await readFile(inside(cwd, p)));
      for (const pg of await merged.copyPages(src, src.getPageIndices())) merged.addPage(pg);
    }
    await mkdir(dirname(outAbs), { recursive: true });
    const bytes = await merged.save();
    try { await writeFile(await resolveSafeDocumentPath(cwd, out), bytes, { flag: "wx" }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST") throw new Error("The PDF output already exists. Choose a new filename. No existing file was changed.");
      throw error;
    }
    return `Merged ${paths.length} PDFs (${merged.getPageCount()} pages) into ${out}`;
  },
};
