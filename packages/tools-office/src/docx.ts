import { z } from "zod";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  Document, Packer, Paragraph, HeadingLevel, Table, TableRow, TableCell, WidthType, TextRun, Footer, Header,
  PageNumber, AlignmentType, TableOfContents, PageBreak, ShadingType, BorderStyle, LevelFormat,
} from "docx";
import type { Tool } from "@coatcard/core";
import { inside, blockSchema, parseInlineMd, rectangular, type Block } from "./util.js";
import { resolveDocTheme, stripHexHash } from "./theme.js";

const H = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3, HeadingLevel.HEADING_4, HeadingLevel.HEADING_5, HeadingLevel.HEADING_6];
const GRID = { style: BorderStyle.SINGLE, size: 4, color: "BFBFBF" };

/** Runs for a text with inline markdown and \n line breaks. */
function runs(text: string, base: { bold?: boolean; font?: string; size?: number; color?: string } = {}): TextRun[] {
  const out: TextRun[] = [];
  text.split(/\r?\n/).forEach((line, li) => {
    const segs = parseInlineMd(line);
    if (!segs.length) segs.push({ text: "" });
    segs.forEach((s, si) => out.push(new TextRun({
      text: s.text, bold: s.bold || base.bold, italics: s.italic, font: s.code ? "Consolas" : base.font, size: base.size, color: base.color,
      break: li > 0 && si === 0 ? 1 : undefined,
    })));
  });
  return out;
}

export const createDocx: Tool = {
  name: "create_docx",
  description:
    "Create a Word (.docx) document. blocks (in order): heading {level 1-6,text}, paragraph {text; inline **bold**/*italic*/`code`}, bullets {items}, numbered {items}, " +
    "table {rows (string[][]), header? default true: first row is styled as header}, code {text}, pagebreak. " +
    "Optional: title (big title at top, also document metadata), subtitle, toc (true inserts a table of contents of headings 1-3; Word asks to update fields on first open), " +
    "pageNumbers (default true: 'Page X of Y' footer), header (running header text). Use real headings for structure; do not put markdown syntax like '#' in text. For study notes, include the actual explanations, worked examples and practice appropriate to the requested depth; do not substitute an outline for content.",
  risk: "write",
  schema: z.object({
    path: z.string().describe("Output .docx path inside the working directory."),
    blocks: z.array(blockSchema),
    title: z.string().optional(),
    subtitle: z.string().optional(),
    toc: z.boolean().optional(),
    pageNumbers: z.boolean().optional(),
    header: z.string().optional(),
  }),
  async run({ path, blocks, title, subtitle, toc, pageNumbers, header }, { cwd }) {
    const abs = inside(cwd, path);
    const docTheme = await resolveDocTheme(cwd);
    const accentColor = stripHexHash(docTheme.colors.primary);
    const bodyFont = docTheme.fonts.body;
    const headingFont = docTheme.fonts.heading;
    const children: (Paragraph | Table | TableOfContents)[] = [];
    if (title) children.push(new Paragraph({ heading: HeadingLevel.TITLE, children: [new TextRun({ text: title })] }));
    if (subtitle) children.push(new Paragraph({ style: "Subtitle", children: [new TextRun({ text: subtitle })] }));
    if (toc) {
      children.push(new Paragraph({ children: [new TextRun({ text: "Contents", bold: true, size: 28, color: accentColor })], spacing: { before: 200, after: 120 } }));
      children.push(new TableOfContents("Contents", { hyperlink: true, headingStyleRange: "1-3" }));
      children.push(new Paragraph({ children: [new PageBreak()] }));
    }
    let listInstance = 0;
    for (const b of blocks as Block[]) {
      if (b.type === "heading") children.push(new Paragraph({ heading: H[Math.min(Math.max(b.level, 1), 6) - 1], children: runs(b.text), keepNext: true }));
      else if (b.type === "paragraph") children.push(new Paragraph({ children: runs(b.text), spacing: { after: 120 } }));
      else if (b.type === "bullets") for (const i of b.items) children.push(new Paragraph({ children: runs(i), bullet: { level: 0 }, spacing: { after: 40 } }));
      else if (b.type === "numbered") {
        listInstance++;
        for (const i of b.items) children.push(new Paragraph({ children: runs(i), numbering: { reference: "num", level: 0, instance: listInstance }, spacing: { after: 40 } }));
      } else if (b.type === "code") {
        for (const line of b.text.split(/\r?\n/)) children.push(new Paragraph({
          children: [new TextRun({ text: line, font: "Consolas", size: 20 })],
          shading: { type: ShadingType.CLEAR, fill: "F2F2F2", color: "auto" }, spacing: { after: 0 },
        }));
        children.push(new Paragraph({ children: [] }));
      } else if (b.type === "pagebreak") children.push(new Paragraph({ children: [new PageBreak()] }));
      else if (b.type === "table") {
        const rows = rectangular(b.rows);
        const hasHeader = b.header !== false && rows.length > 1;
        children.push(new Table({
          width: { size: 100, type: WidthType.PERCENTAGE },
          borders: { top: GRID, bottom: GRID, left: GRID, right: GRID, insideHorizontal: GRID, insideVertical: GRID },
          rows: rows.map((r, ri) => new TableRow({
            tableHeader: hasHeader && ri === 0,
            cantSplit: true,
            children: r.map((c) => new TableCell({
              margins: { top: 60, bottom: 60, left: 100, right: 100 },
              shading: hasHeader && ri === 0 ? { type: ShadingType.CLEAR, fill: accentColor, color: "auto" } : ri % 2 === 0 && ri > 0 ? { type: ShadingType.CLEAR, fill: "F5F7FA", color: "auto" } : undefined,
              children: [new Paragraph({ children: runs(c, hasHeader && ri === 0 ? { bold: true, color: "FFFFFF" } : {}) })],
            })),
          })),
        }));
        children.push(new Paragraph({ children: [], spacing: { after: 120 } }));
      }
    }
    const showPages = pageNumbers !== false;
    const doc = new Document({
      title: title ?? undefined,
      creator: "Coatcard",
      features: toc ? { updateFields: true } : undefined,
      styles: {
        default: { document: { run: { font: bodyFont, size: 22 } } },
        paragraphStyles: [
          { id: "Title", name: "Title", basedOn: "Normal", next: "Normal", run: { size: 52, bold: true, color: accentColor, font: headingFont }, paragraph: { spacing: { after: 120 } } },
          { id: "Subtitle", name: "Subtitle", basedOn: "Normal", next: "Normal", run: { size: 28, color: "595959" }, paragraph: { spacing: { after: 240 } } },
          ...[[1, 36], [2, 30], [3, 26], [4, 24], [5, 22], [6, 22]].map(([l, sz]) => ({
            id: `Heading${l}`, name: `heading ${l}`, basedOn: "Normal", next: "Normal", quickFormat: true,
            run: { size: sz, bold: true, color: accentColor, font: headingFont }, paragraph: { spacing: { before: l === 1 ? 360 : 240, after: 120 }, outlineLevel: l! - 1 },
          })),
        ],
      },
      numbering: { config: [{ reference: "num", levels: [{ level: 0, format: LevelFormat.DECIMAL, text: "%1.", alignment: AlignmentType.START, style: { paragraph: { indent: { left: 720, hanging: 360 } } } }] }] },
      sections: [{
        headers: header ? { default: new Header({ children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ text: header, color: "7F7F7F", size: 18 })] })] }) } : undefined,
        footers: showPages ? { default: new Footer({ children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [
          new TextRun({ children: ["Page ", PageNumber.CURRENT, " of ", PageNumber.TOTAL_PAGES], color: "7F7F7F", size: 18 }),
        ] })] }) } : undefined,
        children,
      }],
    });
    const buf = await Packer.toBuffer(doc);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, buf);
    return `Wrote ${blocks.length} blocks to ${path}`;
  },
};
