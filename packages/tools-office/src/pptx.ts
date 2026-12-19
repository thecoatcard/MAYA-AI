import { z } from "zod";
import { mkdir, access } from "node:fs/promises";
import { dirname } from "node:path";
import PptxGenJS from "pptxgenjs";
import type { Tool } from "@coatcard/core";
import { inside, parseInlineMd, rectangular } from "./util.js";
import { resolveDocTheme, stripHexHash } from "./theme.js";

const W = 10, H = 5.625; // 16:9 inches
const MX = 0.6; // horizontal margin
const BODY_TOP = 1.45, BODY_BOTTOM = 5.2;

const chartSchema = z.object({
  type: z.enum(["bar", "line", "pie", "doughnut"]).default("bar"),
  labels: z.array(z.string()).min(1).describe("Category labels (x axis / pie slices)."),
  series: z.array(z.object({ name: z.string(), values: z.array(z.number().finite()) })).min(1).describe("One finite value per category label, in order. Pie/doughnut require exactly one series."),
  title: z.string().optional(),
}).superRefine((chart, ctx) => {
  if ((chart.type === "pie" || chart.type === "doughnut") && chart.series.length !== 1) {
    ctx.addIssue({ code: "custom", path: ["series"], message: "Pie and doughnut charts require exactly one data series." });
  }
  chart.series.forEach(({ values }, i) => {
    if (values.length !== chart.labels.length) {
      ctx.addIssue({ code: "custom", path: ["series", i, "values"], message: `Expected one value per category label (${chart.labels.length}); received ${values.length}.` });
    }
  });
});

const columnSchema = z.object({
  heading: z.string().optional(),
  bullets: z.array(z.string()).optional(),
  text: z.string().optional(),
});

const slideSchema = z.object({
  title: z.string().describe("Slide title (keep under ~60 chars)."),
  layout: z.enum(["title", "section", "content", "two-column"]).optional()
    .describe("title = opening slide (use title + subtitle); section = divider slide; content = bullets/text/table/image/chart; two-column = use columns. Omitted: inferred (first slide without body = title, other body-less slides = section, columns = two-column, else content)."),
  subtitle: z.string().optional().describe("Shown on title/section slides."),
  bullets: z.array(z.string()).optional().describe("Bullet points. Do not add '-' or '*' markers yourself. Indent a sub-point with two leading spaces. **bold**/*italic* allowed. Long lists shrink and then continue on extra slides automatically."),
  text: z.string().optional().describe("Paragraph text shown above the bullets (blank line = new paragraph)."),
  notes: z.string().optional().describe("Speaker notes."),
  imagePath: z.string().optional().describe("PNG/JPG inside the working directory; shown on the right, aspect ratio preserved."),
  table: z.array(z.array(z.string())).optional().describe("Rows of cells; first row is styled as a header. Large tables continue on extra slides."),
  chart: chartSchema.optional(),
  columns: z.array(columnSchema).min(2).max(2).optional().describe("Exactly two columns for the two-column layout."),
});

const themeSchema = z.object({
  primary: z.string().optional().describe("Hex color without #, defaults to document theme primary."),
  accent: z.string().optional().describe("Hex color without #, defaults to document theme accent."),
  font: z.string().optional().describe("Font family, defaults to document theme heading font."),
});

type Slide = z.infer<typeof slideSchema>;
type Inline = ReturnType<typeof parseInlineMd>[number];
interface Item { text: string; bullet: boolean; level: number; inline?: Inline[] }

const hex = (v: string | undefined, d: string) => (v && /^#?[0-9a-fA-F]{6}$/.test(v) ? v.replace("#", "").toUpperCase() : d);

/** Normalise model-written bullets: strip markers, detect indentation. */
function toItems(bullets: string[] | undefined, text: string | undefined): Item[] {
  const out: Item[] = [];
  for (const para of (text ?? "").split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean)) out.push({ text: para.replace(/\s*\n\s*/g, " "), bullet: false, level: 0 });
  for (const raw of bullets ?? []) {
    const level = /^(\s{2,}|\t)/.test(raw) ? 1 : 0;
    const t = raw.trim().replace(/^[-*•●]\s+/, "");
    if (t) out.push({ text: t, bullet: true, level });
  }
  return out;
}

function charsPerLine(it: Item, widthIn: number, size: number): number {
  const w = widthIn - 0.3 - (it.bullet ? 0.3 : 0) - it.level * 0.4;
  return Math.max(8, Math.floor((w * 72) / (size * 0.5)));
}

/** Rough height (inches) of items at a font size in a box of the given width. */
function heightOf(items: Item[], widthIn: number, size: number): number {
  let lines = 0;
  for (const it of items) {
    lines += Math.max(1, Math.ceil(it.text.length / charsPerLine(it, widthIn, size)));
  }
  return (lines * size * 1.2) / 72 + (items.length * size * 0.45) / 72 + 0.1;
}

/** Largest font size in [min,max] at which items fit, or null. */
function fitSize(items: Item[], w: number, h: number, max: number, min: number): number | null {
  for (let s = max; s >= min; s -= 1) if (heightOf(items, w, s) <= h) return s;
  return null;
}

/** Split an oversized paragraph at words when possible; retain styled text across pages. */
function splitOversized(it: Item, w: number, h: number, min: number): Item[] {
  if (heightOf([it], w, min) <= h) return [it];
  const inline = parseInlineMd(it.text);
  const value = inline.map((part) => part.text).join("");
  const lines = Math.max(1, Math.floor((h - 0.1 - min * 0.45 / 72) * 72 / (min * 1.2)));
  const cap = charsPerLine(it, w, min) * lines;
  const result: Item[] = [];
  let start = 0, part = 0, offset = 0;
  while (start < value.length) {
    let end = Math.min(start + cap, value.length);
    if (end < value.length) {
      const window = value.slice(start, end);
      const boundary = window.search(/\s\S*$/u);
      if (boundary >= cap / 2) end = start + boundary + 1;
      // Do not split the UTF-16 representation of a single character.
      if (/^[\uDC00-\uDFFF]$/.test(value[end]!)) end -= 1;
    }
    const styled: Inline[] = [];
    while (part < inline.length && offset < end) {
      const seg = inline[part]!;
      const next = offset + seg.text.length;
      const text = seg.text.slice(Math.max(start - offset, 0), end - offset);
      if (text) styled.push({ ...seg, text });
      if (next > end) break;
      offset = next;
      part++;
    }
    result.push({ ...it, text: value.slice(start, end), inline: styled });
    start = end;
  }
  return result.length ? result : [it];
}

/** Split items into chunks that each fit at `min` size. */
function paginate(items: Item[], w: number, h: number, min: number): Item[][] {
  const chunks: Item[][] = [];
  let cur: Item[] = [];
  for (const it of items.flatMap((item) => splitOversized(item, w, h, min))) {
    if (cur.length && heightOf([...cur, it], w, min) > h) { chunks.push(cur); cur = []; }
    cur.push(it);
  }
  if (cur.length) chunks.push(cur);
  return chunks.length ? chunks : [[]];
}

function runsFor(items: Item[], size: number, font: string, color: string) {
  const runs: any[] = [];
  for (const it of items) {
    const segs = it.inline ?? parseInlineMd(it.text);
    if (!segs.length) segs.push({ text: "" });
    segs.forEach((sg, i) => {
      const o: any = { fontSize: size, fontFace: sg.code ? "Consolas" : font, color, bold: sg.bold, italic: sg.italic };
      if (i === 0) {
        o.paraSpaceAfter = Math.round(size * 0.45);
        if (it.bullet) { o.bullet = { indent: 18 }; o.indentLevel = it.level; } else o.bullet = false;
      }
      if (i === segs.length - 1) o.breakLine = true;
      runs.push({ text: sg.text, options: o });
    });
  }
  return runs;
}

export const createPptx: Tool = {
  name: "create_pptx",
  description:
    "Create a PowerPoint (.pptx, 16:9) deck with a consistent theme, slide numbers and speaker notes. Plan the story first: one title slide (layout 'title' with subtitle), optional 'section' dividers, then content slides with 3-6 short bullets each. " +
    "Each slide: title plus any of bullets, text, table (first row = header), chart {type bar|line|pie|doughnut, labels, series[{name,values}]}, imagePath, columns (2 columns, layout 'two-column'), notes. " +
    "Body text can continue on extra slides; image and chart on the same input slide are placed on separate slides. Title/divider body content continues after the title/divider. Optional deck-level: title (metadata), author, theme {primary, accent, font}, slideNumbers (default true).",
  risk: "write",
  schema: z.object({
    path: z.string().describe("Output .pptx path inside the working directory."),
    title: z.string().optional(),
    author: z.string().optional(),
    theme: themeSchema.optional(),
    slideNumbers: z.boolean().optional(),
    slides: z.array(slideSchema).min(1),
  }),
  async run({ path, title, author, theme, slideNumbers, slides: inputSlides }, { cwd }) {
    // Direct tool callers must also fail before any theme or output file access.
    const slides = (inputSlides as Slide[]).map((slide, index): Slide => {
      if (slide.chart === undefined) return slide;
      const parsed = chartSchema.safeParse(slide.chart);
      if (!parsed.success) throw new Error(`Slide ${index + 1} chart: ${parsed.error.issues.map((issue) => issue.message).join(" ")}`);
      return { ...slide, chart: parsed.data };
    });
    const abs = inside(cwd, path);
    const docTheme = await resolveDocTheme(cwd);
    const primary = hex(theme?.primary, stripHexHash(docTheme.colors.primary));
    const accent = hex(theme?.accent, stripHexHash(docTheme.colors.accent));
    const font = theme?.font?.trim() || docTheme.fonts.heading;
    const ink = "262626";
    const pptx = new ((PptxGenJS as any).default ?? PptxGenJS)();
    pptx.layout = "LAYOUT_16x9";
    if (title) pptx.title = title;
    pptx.author = author ?? "Coatcard";
    pptx.company = "Coatcard";

    const numberOpts = { x: W - 1.0, y: H - 0.42, w: 0.6, h: 0.3, fontFace: font, fontSize: 10, color: "7F7F7F", align: "right" };
    pptx.defineSlideMaster({
      title: "CONTENT",
      background: { color: "FFFFFF" },
      objects: [
        { rect: { x: 0, y: 0, w: 0.16, h: H, fill: { color: primary } } },
        { line: { x: MX, y: H - 0.45, w: W - 2 * MX, h: 0, line: { color: "D9D9D9", width: 0.75 } } },
      ],
      ...(slideNumbers !== false ? { slideNumber: numberOpts } : {}),
    });
    pptx.defineSlideMaster({ title: "TITLE", background: { color: primary }, objects: [{ rect: { x: 0, y: H - 0.35, w: W, h: 0.35, fill: { color: accent } } }] });

    const heading = (slide: any, text: string, cont: boolean) => {
      const t = cont ? `${text} (cont.)` : text;
      const size = t.length > 70 ? 22 : t.length > 50 ? 26 : 30;
      slide.addText(t, { x: MX, y: 0.35, w: W - 2 * MX, h: 0.85, fontFace: font, fontSize: size, bold: true, color: primary, valign: "middle", fit: "shrink" });
      slide.addShape(pptx.ShapeType.rect, { x: MX, y: 1.22, w: 1.2, h: 0.05, fill: { color: accent }, line: { color: accent, width: 0 } });
    };

    let count = 0;
    const newSlide = (master: string, notes?: string) => {
      const s = pptx.addSlide({ masterName: master });
      if (notes) s.addNotes(notes);
      count++;
      return s;
    };

    const addTable = (slide: any, rows: string[][], x: number, y: number, w: number, h: number) => {
      const r = rectangular(rows);
      const cols = r[0]!.length;
      const size = cols > 6 ? 10 : cols > 4 ? 11 : 12;
      const lens = Array.from({ length: cols }, (_, i) => Math.min(40, Math.max(4, ...r.map((row) => row[i]!.length))));
      const tot = lens.reduce((a, c) => a + c, 0);
      const colW = lens.map((l) => (l / tot) * w);
      const header = r.length > 1;
      slide.addTable(
        r.map((row, ri) => row.map((c) => ({
          text: c,
          options: header && ri === 0
            ? { bold: true, color: "FFFFFF", fill: { color: primary } }
            : { color: ink, fill: { color: ri % 2 === 0 ? "F2F5F9" : "FFFFFF" } },
        }))),
        { x, y, w, h: Math.min(h, r.length * 0.3), colW, fontFace: font, fontSize: size, border: { type: "solid", color: "BFBFBF", pt: 0.75 }, valign: "middle", margin: 0.05, autoPage: false },
      );
    };
    const tableRowsPerSlide = (rows: string[][], w: number, h: number): string[][][] => {
      const r = rectangular(rows);
      const cols = r[0]!.length;
      const cpl = Math.max(6, Math.floor(((w / cols) * 72) / 6));
      const rowH = (row: string[]) => Math.max(...row.map((c) => Math.ceil(c.length / cpl))) * 0.2 + 0.12;
      const head = r.length > 1 ? [r[0]!] : [];
      const body = r.length > 1 ? r.slice(1) : r;
      const pages: string[][][] = [];
      let cur: string[][] = [];
      let used = head.length ? rowH(head[0]!) : 0;
      for (const row of body) {
        if (cur.length && used + rowH(row) > h) { pages.push([...head, ...cur]); cur = []; used = head.length ? rowH(head[0]!) : 0; }
        cur.push(row); used += rowH(row);
      }
      pages.push([...head, ...cur]);
      return pages;
    };

    const addChart = (slide: any, c: NonNullable<Slide["chart"]>, x: number, y: number, w: number, h: number) => {
      const type = { bar: pptx.charts.BAR, line: pptx.charts.LINE, pie: pptx.charts.PIE, doughnut: pptx.charts.DOUGHNUT }[c.type];
      const pieLike = c.type === "pie" || c.type === "doughnut";
      const series = c.series.map((s) => ({ name: s.name, labels: c.labels, values: s.values }));
      const palette = [primary, accent, "F2A541", "6AB187", "C8553D", "8E7DBE", "5C5C5C"];
      slide.addChart(type, series, {
        x, y, w, h, chartColors: pieLike ? c.labels.map((_, i) => palette[i % palette.length]!) : palette.slice(0, series.length),
        showLegend: pieLike || series.length > 1, legendPos: "b", legendFontFace: font, legendFontSize: 11,
        catAxisLabelFontFace: font, valAxisLabelFontFace: font, catAxisLabelFontSize: 11, valAxisLabelFontSize: 11,
        showTitle: !!c.title, title: c.title, titleFontFace: font, titleFontSize: 14, titleColor: ink,
        showPercent: pieLike, showValue: c.type === "bar" && c.labels.length <= 8, dataLabelFontSize: 11,
        valGridLine: { color: "E5E5E5", size: 0.5 }, barGapWidthPct: 60,
      });
    };

    const addImage = async (slide: any, rel: string, x: number, y: number, w: number, h: number) => {
      const p = inside(cwd, rel);
      try { await access(p); } catch { throw new Error(`Image not found: ${rel}`); }
      slide.addImage({ path: p, x, y, w, h, sizing: { type: "contain", w, h } });
    };

    for (let idx = 0; idx < slides.length; idx++) {
      const s = slides[idx]!;
      const items = toItems(s.bullets, s.text);
      const hasVisual = !!(s.imagePath || s.chart);
      const hasBody = items.length > 0 || !!s.table?.length || hasVisual || !!s.columns;
      const layout = s.layout ?? (s.columns ? "two-column" : !hasBody ? (idx === 0 ? "title" : "section") : "content");

      if (layout === "title" || layout === "section") {
        const slide = newSlide("TITLE", s.notes);
        const big = layout === "title";
        const size = s.title.length > 50 ? (big ? 32 : 28) : big ? 40 : 34;
        slide.addText(s.title, { x: 0.8, y: big ? 1.4 : 1.7, w: W - 1.6, h: 1.4, fontFace: font, fontSize: size, bold: true, color: "FFFFFF", valign: "bottom", fit: "shrink" });
        slide.addShape(pptx.ShapeType.rect, { x: 0.8, y: big ? 2.95 : 3.25, w: 1.4, h: 0.06, fill: { color: accent }, line: { color: accent, width: 0 } });
        const sub = s.subtitle;
        if (sub) slide.addText(sub, { x: 0.8, y: big ? 3.15 : 3.45, w: W - 1.6, h: 1.1, fontFace: font, fontSize: big ? 20 : 18, color: "E6EEF5", valign: "top", fit: "shrink" });
        const continuation: Slide[] = [];
        if (s.columns) continuation.push({ title: s.title, layout: "two-column", columns: s.columns });
        if (items.length || s.table?.length || hasVisual) {
          continuation.push({ ...s, layout: "content", notes: undefined, columns: undefined, subtitle: undefined });
        }
        slides.splice(idx + 1, 0, ...continuation);
        continue;
      }

      if (layout === "two-column" && s.columns) {
        const gap = 0.4, cw = (W - 2 * MX - gap) / 2;
        const colItems = s.columns.map((c) => toItems(c.bullets, c.text));
        const hh = BODY_BOTTOM - BODY_TOP - 0.5;
        const pages = colItems.map((ci) => fitSize(ci, cw, hh, 18, 11) === null ? paginate(ci, cw, hh, 11) : [ci]);
        for (let k = 0; k < Math.max(...pages.map((p) => p.length)); k++) {
          const slide = newSlide("CONTENT", k === 0 ? s.notes : undefined);
          heading(slide, s.title, k > 0);
          s.columns.forEach((c, column) => {
            const chunk = pages[column]?.[k] ?? [];
            if (k > 0 && !chunk.length) return;
            const x = MX + column * (cw + gap);
            const size = fitSize(chunk, cw, hh, 18, 11) ?? 11;
            if (c.heading) slide.addText(c.heading, { x, y: BODY_TOP, w: cw, h: 0.4, fontFace: font, fontSize: 14, bold: true, color: accent, valign: "middle", fit: "shrink" });
            if (chunk.length) slide.addText(runsFor(chunk, size, font, ink), { x, y: BODY_TOP + 0.5, w: cw, h: hh, valign: "top", fit: "shrink" });
          });
        }
        if (items.length || s.table?.length || hasVisual) {
          // The columns used all available space. Preserve the remaining
          // accepted content on continuation slides rather than dropping it.
          slides.splice(idx + 1, 0, { ...s, title: s.title + " (continued)", layout: "content", columns: undefined, notes: undefined });
        }
        continue;
      }

      // content layout
      const bodyW = hasVisual ? 5.0 : W - 2 * MX;
      const vx = MX + bodyW + 0.3, vw = W - MX - vx;
      const hasTable = !!s.table?.length;
      const bodyH = hasTable && items.length ? 1.5 : BODY_BOTTOM - BODY_TOP;
      let chunks: Item[][] = items.length ? [items] : [];
      if (items.length && fitSize(items, bodyW, bodyH, 20, 12) == null) chunks = paginate(items, bodyW, bodyH, 14);
      const tableOnSameSlide = hasTable && items.length > 0 && chunks.length === 1 && !hasVisual;
      const tableOnly = hasTable && !items.length && !hasVisual;
      let continued = false;
      const nSlides = tableOnly ? 0 : Math.max(1, chunks.length);
      for (let k = 0; k < nSlides; k++) {
        const slide = newSlide("CONTENT", k === 0 ? s.notes : undefined);
        heading(slide, s.title, k > 0);
        const chunk = chunks[k] ?? [];
        if (chunk.length) {
          const size = fitSize(chunk, bodyW, bodyH, 20, 12) ?? 12;
          slide.addText(runsFor(chunk, size, font, ink), { x: MX, y: BODY_TOP, w: bodyW, h: bodyH, valign: "top", fit: "shrink" });
        }
        if (k === 0 && s.imagePath) await addImage(slide, s.imagePath, vx, BODY_TOP, vw, BODY_BOTTOM - BODY_TOP);
        if (k === 0 && s.chart && !s.imagePath) addChart(slide, s.chart, hasBody && chunk.length ? vx : MX, BODY_TOP, chunk.length ? vw : W - 2 * MX, BODY_BOTTOM - BODY_TOP);
        if (k === 0 && tableOnSameSlide) {
          const y = BODY_TOP + Math.min(bodyH, heightOf(chunk, bodyW, fitSize(chunk, bodyW, bodyH, 20, 12) ?? 12)) + 0.15;
          const avail = BODY_BOTTOM - y;
          const pages = tableRowsPerSlide(s.table!, W - 2 * MX, avail);
          if (pages.length === 1) addTable(slide, pages[0]!, MX, y, W - 2 * MX, avail);
          else {
            addTable(slide, pages[0]!, MX, y, W - 2 * MX, avail);
            // remaining rows continue on their own slide(s), header repeated
            s.table = [s.table![0]!, ...pages.slice(1).flatMap((p) => p.slice(1))];
            continued = true;
          }
        }
      }
      if (s.imagePath && s.chart) {
        const visual = newSlide("CONTENT");
        heading(visual, s.title, true);
        addChart(visual, s.chart, MX, BODY_TOP, W - 2 * MX, BODY_BOTTOM - BODY_TOP);
      }
      if (hasTable && (!tableOnSameSlide || continued)) {
        const rowsAll = s.table!;
        const pages = tableRowsPerSlide(rowsAll, W - 2 * MX, BODY_BOTTOM - BODY_TOP);
        pages.forEach((p, k) => {
          const slide = newSlide("CONTENT", k === 0 && nSlides === 0 ? s.notes : undefined);
          heading(slide, s.title, k > 0 || nSlides > 0);
          addTable(slide, p, MX, BODY_TOP, W - 2 * MX, BODY_BOTTOM - BODY_TOP);
        });
      }
    }
    await mkdir(dirname(abs), { recursive: true });
    await pptx.writeFile({ fileName: abs });
    return `Wrote ${count} slide(s) to ${path}`;
  },
};
