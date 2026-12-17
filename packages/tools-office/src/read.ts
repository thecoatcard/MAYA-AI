import { z } from "zod";
import { readFile } from "node:fs/promises";
import { extname, posix } from "node:path";
import { createRequire } from "node:module";
import type { Tool } from "@coatcard/core";
import { resolveSafeDocumentPath, wrapUntrustedDocument } from "./util.js";
import { parseXmlStrict } from "./validate.js";

const MAX = 200_000;

async function readPdf(buf: Buffer): Promise<string> {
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
    for (let i = 1; i <= doc.numPages; i++) {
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
    return pages.join("\n\n");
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
export const readDocument: Tool = {
  name: "read_document",
  description: "Extract plain text from a .docx, .pdf, .xlsx (TSV rows) or .pptx file.",
  risk: "read",
  untrusted: true,
  schema: z.object({ path: z.string() }),
  async run({ path }, ctx) {
    const abs = await resolveSafeDocumentPath(ctx.cwd, path);
    const ext = extname(abs).toLowerCase();
    let text: string;
    if (ext === ".docx") text = (await (await import("mammoth")).extractRawText({ path: abs })).value;
    else if (ext === ".pdf") text = await readPdf(await readFile(abs));
    else if (ext === ".xlsx") text = await readXlsx(abs);
    else if (ext === ".pptx") text = await readPptx(await readFile(abs));
    else throw new Error(`Unsupported file type: ${ext || "(none)"}`);
    ctx.markUntrusted?.("document");
    const clipped = text.length > MAX ? text.slice(0, MAX) + `\n...[truncated, ${text.length} chars total]` : text;
    return wrapUntrustedDocument(path, clipped);
  },
};
