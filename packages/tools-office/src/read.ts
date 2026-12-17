import { z } from "zod";
import { open, readFile } from "node:fs/promises";
import { redactSecrets } from "@coatcard/tools-fs";
import { extname, posix } from "node:path";
import { createRequire } from "node:module";
import type { Tool } from "@coatcard/core";
import { resolveSafeDocumentPath, wrapUntrustedDocument } from "./util.js";
import { parseXmlStrict } from "./validate.js";

const MAX = 200_000;
const MAX_RANGE_UNITS = 10;
const MAX_RANGE_TEXT = 8_000;
const MAX_RANGE_FILE = 32 * 1024 * 1024;
const officeReadRange = z.object({
  unit: z.enum(["page", "paragraph"]).describe("PDF pages, or DOCX non-empty extracted text blocks (not pages)."),
  start: z.number().int().min(1).describe("First unit, 1-based."),
  end: z.number().int().min(1).optional().describe("Last unit, inclusive. Defaults to start. Up to 10 units per call."),
  offset: z.number().int().nonnegative().optional().describe("Zero-based UTF-16 offset in this selected range's redacted extracted text. Use the next offset reported in the previous result."),
}).strict().refine(range => (range.end ?? range.start) >= range.start && (range.end ?? range.start) - range.start < MAX_RANGE_UNITS, {
  message: "Range must go forward and include at most 10 units.",
});
type ReadRange = z.infer<typeof officeReadRange>;

function selectedUnits(total: number, range?: ReadRange): [number, number] {
  if (!range) return [1, total];
  const end = range.end ?? range.start;
  if (range.start > total || end > total) throw new Error(`Requested ${range.unit} range is outside this document (${total} available).`);
  return [range.start, end];
}

async function readRangeBuffer(path: string, signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted();
  const file = await open(path, "r");
  try {
    const meta = await file.stat();
    if (!meta.isFile() || meta.size > MAX_RANGE_FILE) throw new Error("Range read requires a regular document of at most 32 MiB.");
    const buf = Buffer.alloc(meta.size + 1);
    let length = 0;
    while (length < buf.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(buf, length, buf.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const after = await file.stat();
    if (length !== meta.size || after.size !== meta.size || after.mtimeMs !== meta.mtimeMs || after.ctimeMs !== meta.ctimeMs) {
      throw new Error("Document changed during read. Retry after it has finished saving.");
    }
    return buf.subarray(0, length);
  } finally { await file.close(); }
}

async function readPdf(buf: Buffer, range?: ReadRange, signal?: AbortSignal): Promise<{ text: string; total: number }> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const options = { data: new Uint8Array(buf), useSystemFonts: true, isEvalSupported: false };
  const task = pdfjs.getDocument(options);
  try {
    const doc = await task.promise;
    const pages: string[] = [];
    const imageOps = new Set<number>([
      pdfjs.OPS.paintImageXObject, pdfjs.OPS.paintInlineImageXObject,
      pdfjs.OPS.paintInlineImageXObjectGroup, pdfjs.OPS.paintImageXObjectRepeat,
      pdfjs.OPS.paintImageMaskXObject, pdfjs.OPS.paintImageMaskXObjectGroup,
      pdfjs.OPS.paintImageMaskXObjectRepeat,
    ]);
    const [start, end] = selectedUnits(doc.numPages, range);
    for (let i = start; i <= end; i++) {
      signal?.throwIfAborted();
      const page = await doc.getPage(i);
      try {
        const c = await page.getTextContent();
        let pageText = c.items.map((it) => ("str" in it ? it.str + (it.hasEOL ? "\n" : " ") : "")).join("").trim();
        if (!pageText) {
          let hasImages = false;
          try { hasImages = (await page.getOperatorList()).fnArray.some((op) => imageOps.has(op)); }
          catch { /* text extraction still completed; do not guess the page contents */ }
          pageText = hasImages
            ? "(No extractable text; this page contains images. OCR was not performed.)"
            : "(No extractable text on this page. OCR was not performed.)";
        }
        pages.push(`## Page ${i} of ${doc.numPages}\n${pageText}`);
      } finally {
        page.cleanup();
      }
    }
    return { text: pages.join("\n\n"), total: doc.numPages };
  } finally {
    await task.destroy();
  }
}

function cellText(v: any): string {
  if (v == null) return "";
  if (typeof v === "object") {
    if ("error" in v) return String(v.error ?? "");
    if ("text" in v) return String(v.text);
    if ("richText" in v) return v.richText.map((r: any) => r.text).join("");
  }
  return String(v);
}

const tsv = (value: string) => /[\t\r\n"]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;

async function readXlsx(path: string): Promise<string> {
  const ExcelJS = (await import("exceljs")).default;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(path);
  const out: string[] = [];
  const marker = "[truncated at a complete worksheet row or sheet boundary]";
  let size = 0;
  let truncated = false;
  const push = (line: string) => {
    if (size + line.length + marker.length + 2 > MAX) { truncated = true; return; }
    out.push(line);
    size += line.length + 1;
  };
  wb.eachSheet((ws) => {
    if (truncated) return;
    push(`# ${ws.name}\n(TSV: first field is the original worksheet row number.)`);
    ws.eachRow({ includeEmpty: false }, (row) => {
      if (truncated) return;
      const fields = [String(row.number)];
      for (let col = 1; col <= row.cellCount; col++) {
        const cell = row.getCell(col);
        const result = cell.result; // value's copy can omit cached false/zero
        const value = cell.type === ExcelJS.ValueType.Formula
          ? (result == null ? (cell.formula ? `=${cell.formula}` : "(formula result unavailable)") : cellText(result))
          : cellText(cell.value);
        fields.push(tsv(value));
      }
      push(fields.join("\t"));
    });
  });
  if (truncated) out.push(marker);
  return out.join("\n");
}

const PRESENTATION_NS = new Set([
  "http://schemas.openxmlformats.org/presentationml/2006/main",
  "http://purl.oclc.org/ooxml/presentationml/main",
]);
const DRAWING_NS = new Set([
  "http://schemas.openxmlformats.org/drawingml/2006/main",
  "http://purl.oclc.org/ooxml/drawingml/main",
]);
const OFFICE_RELS_NS = [
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
  "http://purl.oclc.org/ooxml/officeDocument/relationships",
];
const PACKAGE_RELS_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const children = (el: Element) => Array.from(el.childNodes).filter((child): child is Element => child.nodeType === 1);

async function readPptx(buf: Buffer): Promise<string> {
  const req = createRequire(createRequire(import.meta.url).resolve("exceljs"));
  const JSZip = req("jszip");
  const zip = await JSZip.loadAsync(buf);
  const parse = async (name: string): Promise<Document | undefined> => {
    const file = zip.file(name);
    if (!file) return;
    try {
      const src: string = await file.async("string");
      // No entity/declaration handling is needed to read these Office XML parts.
      if (/<!DOCTYPE|<!ENTITY/i.test(src)) return;
      return parseXmlStrict(src, name) as Document;
    } catch {
      return;
    }
  };
  const root = (await parse("ppt/presentation.xml"))?.documentElement;
  if (!root || !PRESENTATION_NS.has(root.namespaceURI ?? "") || root.localName !== "presentation") {
    return "(Could not determine slide order from the presentation metadata.)";
  }
  const list = children(root).find((e) => e.localName === "sldIdLst" && PRESENTATION_NS.has(e.namespaceURI ?? ""));
  const ids = list ? children(list).filter((e) => e.localName === "sldId" && PRESENTATION_NS.has(e.namespaceURI ?? "")) : [];
  if (!ids.length) return "(No slides are listed in the presentation metadata.)";
  const relationships = (await parse("ppt/_rels/presentation.xml.rels"))?.documentElement;
  if (!relationships || relationships.namespaceURI !== PACKAGE_RELS_NS || relationships.localName !== "Relationships") {
    return "(Could not determine slide order from the presentation relationships.)";
  }
  const targets = new Map<string, string | undefined>();
  for (const rel of children(relationships)) {
    if (rel.localName !== "Relationship" || rel.namespaceURI !== PACKAGE_RELS_NS) continue;
    const id = rel.getAttribute("Id");
    if (!id) continue;
    if (targets.has(id)) { targets.set(id, undefined); continue; }
    targets.set(id, undefined);
    const type = rel.getAttribute("Type");
    if (!OFFICE_RELS_NS.some((ns) => type === `${ns}/slide`) || rel.getAttribute("TargetMode") === "External") continue;
    const raw = rel.getAttribute("Target") ?? "";
    if (!raw || /[\\:#?]/.test(raw) || raw.startsWith("//")) continue;
    const target = posix.normalize(raw.startsWith("/") ? raw.slice(1) : `ppt/${raw}`);
    if (target.startsWith("ppt/slides/") && target.endsWith(".xml")) targets.set(id, target);
  }
  const out: string[] = [];
  for (const [index, node] of ids.entries()) {
    const id = OFFICE_RELS_NS.map((ns) => node.getAttributeNS(ns, "id")).find(Boolean);
    const target = id ? targets.get(id) : undefined;
    const slide = target ? (await parse(target))?.documentElement : undefined;
    let text = "(Slide content could not be read from the presentation's internal relationship.)";
    if (slide && slide.localName === "sld" && PRESENTATION_NS.has(slide.namespaceURI ?? "")) {
      const all = (el: Element, tag: string) => Array.from(el.getElementsByTagNameNS("*", tag)).filter((n) => DRAWING_NS.has(n.namespaceURI ?? ""));
      text = all(slide, "p").map((p) => all(p, "t").map((t) => t.textContent ?? "").join("")).filter(Boolean).join("\n") || "(No extractable text on this slide.)";
    }
    out.push(`## Slide ${index + 1}\n${text}`);
  }
  return out.join("\n\n");
}
function rangeResult(path: string, range: ReadRange, sourceBytes: number, total: number, text: string) {
  const safe = redactSecrets(text);
  const start = range.offset ?? 0;
  if (start > safe.length || (start === safe.length && start > 0)) throw new Error(`Offset is outside the selected range (${safe.length} extracted text characters after redaction).`);
  const isLowSurrogate = (n: number) => n >= 0xdc00 && n <= 0xdfff;
  if (isLowSurrogate(safe.charCodeAt(start))) throw new Error("Offset splits a Unicode character. Use the reported next offset.");
  let end = Math.min(start + MAX_RANGE_TEXT, safe.length);
  if (isLowSurrogate(safe.charCodeAt(end))) end--;
  // Budget the rendered wrapper too (entity escaping can expand the string).
  const label = redactSecrets(path).slice(0, 300);
  let wrapped = wrapUntrustedDocument(label, safe.slice(start, end));
  while (wrapped.length > 11_500 && end > start) {
    end = Math.max(start, end - (wrapped.length - 11_500));
    if (end > start && isLowSurrogate(safe.charCodeAt(end))) end--;
    wrapped = wrapUntrustedDocument(label, safe.slice(start, end));
  }
  const finishUnit = range.end ?? range.start;
  const evidence = [
    `Readback: ${range.unit} ${range.start}–${finishUnit} of ${total}; source file ${sourceBytes} bytes.`,
    `Returned UTF-16 text offsets [${start}, ${end}) of ${safe.length} in this selected range, after secret redaction.`,
    ...(end < safe.length ? [`More extracted text in this range: call with the same range and offset ${end}.`] : []),
    range.unit === "page" ? "Extracted text only. No visual rendering or OCR was performed."
      : "Paragraph units are non-empty extracted text blocks, not rendered pages.",
  ].join("\n");
  return evidence + "\n" + wrapped;
}

export const readDocument: Tool = {
  name: "read_document",
  description: "Extract plain text from a .docx, .pdf, .xlsx (TSV rows) or .pptx file. For targeted review, set range to PDF pages or DOCX extracted text blocks.",
  risk: "read",
  untrusted: true,
  schema: z.object({ path: z.string(), range: officeReadRange.optional() }),
  async run({ path, range }, ctx) {
    const abs = await resolveSafeDocumentPath(ctx.cwd, path);
    const ext = extname(abs).toLowerCase();
    if (range) {
      if ((ext === ".pdf" && range.unit !== "page") || (ext === ".docx" && range.unit !== "paragraph") || ![".pdf", ".docx"].includes(ext)) {
        throw new Error("Targeted ranges support page for PDF and paragraph for DOCX only.");
      }
      // Revalidate for in-process callers that do not route through the tool schema.
      const selection = officeReadRange.parse(range);
      const buf = await readRangeBuffer(abs, ctx.signal);
      const result = ext === ".pdf" ? await readPdf(buf, selection, ctx.signal) : await (async () => {
        const raw = (await (await import("mammoth")).extractRawText({ buffer: buf })).value;
        const blocks = redactSecrets(raw).split(/\r?\n(?:[\t ]*\r?\n)+/).filter(block => block.trim());
        const [start, end] = selectedUnits(blocks.length, selection);
        return { text: blocks.slice(start - 1, end).join("\n\n"), total: blocks.length };
      })();
      ctx.signal?.throwIfAborted();
      ctx.markUntrusted?.("document");
      return rangeResult(path, selection, buf.length, result.total, result.text);
    }
    let text: string;
    if (ext === ".docx") text = (await (await import("mammoth")).extractRawText({ path: abs })).value;
    else if (ext === ".pdf") text = (await readPdf(await readFile(abs))).text;
    else if (ext === ".xlsx") text = await readXlsx(abs);
    else if (ext === ".pptx") text = await readPptx(await readFile(abs));
    else throw new Error(`Unsupported file type: ${ext || "(none)"}`);
    ctx.markUntrusted?.("document");
    const clipped = text.length > MAX ? text.slice(0, MAX) + `\n...[truncated, ${text.length} chars total]` : text;
    return wrapUntrustedDocument(path, clipped);
  },
};
