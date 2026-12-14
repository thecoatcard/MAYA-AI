import { z } from "zod";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { createRequire } from "node:module";
import type { Tool } from "@coatcard/core";
import { resolveSafeDocumentPath, wrapUntrustedDocument } from "./util.js";

const MAX = 200_000;

async function readPdf(buf: Buffer): Promise<string> {
  const pdfjs: any = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), useSystemFonts: true, isEvalSupported: false }).promise;
  const pages: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const c = await (await doc.getPage(i)).getTextContent();
    pages.push(c.items.map((it: any) => ("str" in it ? it.str + (it.hasEOL ? "\n" : " ") : "")).join("").trim());
  }
  return pages.join("\n\n");
}

async function readXlsx(path: string): Promise<string> {
  const ExcelJS = (await import("exceljs")).default;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(path);
  const out: string[] = [];
  wb.eachSheet((ws) => {
    out.push(`# ${ws.name}`);
    ws.eachRow({ includeEmpty: false }, (row) => {
      const vals = (row.values as unknown[]).slice(1).map((v: any) => {
        if (v == null) return "";
        if (typeof v === "object" && "formula" in v) return String(v.result ?? `=${v.formula}`);
        if (typeof v === "object" && "text" in v) return String(v.text);
        if (typeof v === "object" && "richText" in v) return v.richText.map((r: any) => r.text).join("");
        return String(v);
      });
      out.push(vals.join("\t"));
    });
  });
  return out.join("\n");
}

async function readPptx(buf: Buffer): Promise<string> {
  // jszip is a transitive dependency of exceljs; resolve it from there.
  const req = createRequire(createRequire(import.meta.url).resolve("exceljs"));
  const JSZip = req("jszip");
  const zip = await JSZip.loadAsync(buf);
  const names = Object.keys(zip.files)
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => parseInt(a.match(/\d+/g)!.pop()!) - parseInt(b.match(/\d+/g)!.pop()!));
  const out: string[] = [];
  for (const n of names) {
    const xml: string = await zip.files[n].async("string");
    const paras = xml
      .split("</a:p>")
      .map((p) => [...p.matchAll(/<a:t[^>]*>([^<]*)<\/a:t>/g)].map((m) => m[1]).join(""))
      .filter(Boolean)
      .map((t) => t.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&"));
    out.push(`## Slide ${out.length + 1}\n${paras.join("\n")}`);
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
