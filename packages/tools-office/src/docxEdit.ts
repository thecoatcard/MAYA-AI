import { z } from "zod";
import { isSensitivePath } from "@coatcard/tools-fs";
import { resolveSafeDocumentPath } from "./util.js";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import type { Tool } from "@coatcard/core";
import {
  MAX_ZIP_UNCOMPRESSED_BYTES,
  loadSafeOoxmlZip,
  parseXmlStrict,
  readZipEntryCapped,
  resolveSafePath,
  serializeXml,
} from "./validate.js";

const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const XML_NS = "http://www.w3.org/XML/1998/namespace";

const docxOpSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("replace_text"),
    find: z.string().min(1).describe("Exact substring to find in a paragraph."),
    replace: z.string().describe("Replacement text."),
    all: z.boolean().optional().describe("Replace all occurrences across the document (default false: first match only)."),
  }),
  z.object({
    op: z.literal("replace_paragraph"),
    match: z.string().min(1).describe("Substring identifying the target paragraph to replace."),
    text: z.string().describe("New paragraph text (preserves paragraph style and first run formatting)."),
  }),
  z.object({
    op: z.literal("append_paragraph"),
    text: z.string().describe("Text of the new paragraph to append to the document body."),
    style: z.string().optional().describe("Optional Word paragraph style id (e.g. 'Normal', 'Heading1')."),
  }),
  z.object({
    op: z.literal("append_heading"),
    level: z.number().int().min(1).max(6).default(1).describe("Heading level 1-6."),
    text: z.string().describe("Heading text."),
  }),
  z.object({
    op: z.literal("update_table_cell"),
    tableIndex: z.number().int().min(0).default(0).describe("0-based table index in the document."),
    row: z.number().int().min(0).describe("0-based row index."),
    col: z.number().int().min(0).describe("0-based column index."),
    text: z.string().describe("New cell text (preserves cell and paragraph formatting)."),
  }),
]);

export type DocxEditOp = z.infer<typeof docxOpSchema>;

function directChildren(parent: any, localName: string): any[] {
  const out: any[] = [];
  for (let n = parent.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 1 && n.localName === localName) out.push(n);
  }
  return out;
}

function getElementsW(root: any, localName: string): any[] {
  const list = root.getElementsByTagNameNS(W_NS, localName);
  const out: any[] = [];
  for (let i = 0; i < list.length; i++) out.push(list.item(i));
  return out;
}

function setTextNodeValue(tEl: any, value: string): void {
  while (tEl.firstChild) tEl.removeChild(tEl.firstChild);
  tEl.appendChild(tEl.ownerDocument.createTextNode(value));
  if (/^\s|\s$| {2}|\t|\n/.test(value)) {
    tEl.setAttributeNS(XML_NS, "xml:space", "preserve");
  } else if (tEl.hasAttributeNS?.(XML_NS, "space")) {
    tEl.removeAttributeNS(XML_NS, "space");
  }
}

function paragraphTextNodes(pEl: any): any[] {
  return getElementsW(pEl, "t");
}

function paragraphText(pEl: any): string {
  return paragraphTextNodes(pEl).map((t) => t.textContent ?? "").join("");
}

/**
 * Replace the text of a paragraph while preserving `<w:pPr>`, the first text run's `<w:rPr>`,
 * and non-text runs such as `<w:r><w:commentReference .../></w:r>`.
 */
function setParagraphText(doc: any, pEl: any, newText: string): void {
  const runs = directChildren(pEl, "r");
  const textRuns = runs.filter((r) => directChildren(r, "t").length > 0);
  const firstRun = textRuns[0] ?? runs[0];
  const rPr = firstRun ? directChildren(firstRun, "rPr")[0]?.cloneNode(true) : null;

  const newRun = doc.createElementNS(W_NS, "w:r");
  if (rPr) newRun.appendChild(rPr);
  const t = doc.createElementNS(W_NS, "w:t");
  setTextNodeValue(t, newText);
  newRun.appendChild(t);

  if (textRuns.length > 0) {
    pEl.insertBefore(newRun, textRuns[0]!);
    for (const r of textRuns) pEl.removeChild(r);
  } else {
    pEl.appendChild(newRun);
  }
}

/**
 * Replace `find` with `replace` inside a single paragraph across one or more `<w:t>` runs,
 * preserving the first matched run's `<w:rPr>` formatting and leaving `w:ins`/`w:del`/comments intact.
 */
function replaceInParagraph(pEl: any, find: string, replace: string, all: boolean): number {
  const tNodes = paragraphTextNodes(pEl);
  if (tNodes.length === 0) return 0;

  let count = 0;
  let searchFrom = 0;

  for (;;) {
    let offset = 0;
    const spans = tNodes.map((node) => {
      const text = node.textContent ?? "";
      const start = offset;
      offset += text.length;
      return { node, text, start, end: offset };
    });
    const full = spans.map((s) => s.text).join("");
    const matchStart = full.indexOf(find, searchFrom);
    if (matchStart === -1) break;
    const matchEnd = matchStart + find.length;

    const overlapping = spans.filter((s) => s.end > matchStart && s.start < matchEnd);
    if (overlapping.length === 0) break;

    const first = overlapping[0]!;
    const last = overlapping[overlapping.length - 1]!;
    const prefix = first.text.slice(0, matchStart - first.start);
    const suffix = last.text.slice(matchEnd - last.start);

    if (first === last) {
      setTextNodeValue(first.node, prefix + replace + suffix);
    } else {
      setTextNodeValue(first.node, prefix + replace);
      for (let i = 1; i < overlapping.length - 1; i++) {
        setTextNodeValue(overlapping[i]!.node, "");
      }
      setTextNodeValue(last.node, suffix);
    }

    count += 1;
    if (!all) break;
    searchFrom = matchStart + replace.length;
  }

  return count;
}

function appendParagraphToBody(doc: any, body: any, text: string, style?: string): void {
  const p = doc.createElementNS(W_NS, "w:p");
  if (style) {
    const pPr = doc.createElementNS(W_NS, "w:pPr");
    const pStyle = doc.createElementNS(W_NS, "w:pStyle");
    pStyle.setAttributeNS(W_NS, "w:val", style);
    pPr.appendChild(pStyle);
    p.appendChild(pPr);
  }
  const r = doc.createElementNS(W_NS, "w:r");
  const t = doc.createElementNS(W_NS, "w:t");
  setTextNodeValue(t, text);
  r.appendChild(t);
  p.appendChild(r);

  // OOXML requires <w:sectPr> to remain the last element in <w:body>.
  const sectPr = directChildren(body, "sectPr").at(-1);
  if (sectPr) body.insertBefore(p, sectPr);
  else body.appendChild(p);
}

function applyOp(doc: any, body: any, op: DocxEditOp): void {
  if (op.op === "replace_text") {
    const paras = getElementsW(body, "p");
    let total = 0;
    for (const p of paras) {
      const n = replaceInParagraph(p, op.find, op.replace, !!op.all);
      total += n;
      if (n > 0 && !op.all) break;
    }
    if (total === 0) throw new Error(`replace_text: text not found: ${JSON.stringify(op.find)}`);
    return;
  }

  if (op.op === "replace_paragraph") {
    const paras = getElementsW(body, "p");
    const target = paras.find((p) => paragraphText(p).includes(op.match));
    if (!target) throw new Error(`replace_paragraph: no paragraph matching ${JSON.stringify(op.match)}`);
    setParagraphText(doc, target, op.text);
    return;
  }

  if (op.op === "append_paragraph") {
    appendParagraphToBody(doc, body, op.text, op.style);
    return;
  }

  if (op.op === "append_heading") {
    const lvl = Math.min(Math.max(op.level, 1), 6);
    appendParagraphToBody(doc, body, op.text, `Heading${lvl}`);
    return;
  }

  if (op.op === "update_table_cell") {
    const tables = getElementsW(body, "tbl");
    const tbl = tables[op.tableIndex];
    if (!tbl) throw new Error(`update_table_cell: tableIndex ${op.tableIndex} out of range (${tables.length} table(s))`);
    const rows = directChildren(tbl, "tr");
    const tr = rows[op.row];
    if (!tr) throw new Error(`update_table_cell: row ${op.row} out of range (${rows.length} row(s))`);
    const cells = directChildren(tr, "tc");
    const tc = cells[op.col];
    if (!tc) throw new Error(`update_table_cell: col ${op.col} out of range (${cells.length} col(s))`);
    const p = directChildren(tc, "p")[0];
    if (p) {
      setParagraphText(doc, p, op.text);
    } else {
      const newP = doc.createElementNS(W_NS, "w:p");
      setParagraphText(doc, newP, op.text);
      tc.appendChild(newP);
    }
  }
}

/** Compute the next available `<stem>.vN.docx` path in the same directory as `absIn`. */
export function nextVersionPath(absIn: string): string {
  const dir = dirname(absIn);
  const base = basename(absIn, extname(absIn));
  const m = /^(.*)\.v(\d+)$/i.exec(base);
  const stem = m ? m[1]! : base;
  let version = m ? parseInt(m[2]!, 10) + 1 : 2;
  for (;;) {
    const candidate = join(dir, `${stem}.v${version}.docx`);
    if (!existsSync(candidate)) return candidate;
    version++;
  }
}

export const editDocx: Tool = {
  name: "edit_docx",
  description:
    "Edit an existing Word (.docx) document by patching only word/document.xml while preserving styles, themes, numbering, " +
    "headers/footers, media, and untouched OOXML parts byte-for-byte. Saves to a new versioned file (<stem>.v2.docx or next .vN.docx, " +
    "or explicit `out`) and never overwrites the original. Refuses .docm (macros) and zip-bombs.",
  risk: "write",
  // A collision-safe version path is chosen at run time, outside the existing undo checkpoint.
  undoable: false,
  touches: (args) => {
    const out: string[] = [];
    if (typeof args?.path === "string") out.push(args.path);
    if (typeof args?.out === "string") out.push(args.out);
    return out;
  },
  schema: z.object({
    path: z.string().describe("Input .docx path inside the working directory."),
    out: z.string().optional().describe("Optional output .docx path (must differ from input). Defaults to <stem>.v2.docx / next .vN.docx."),
    operations: z.array(docxOpSchema).min(1).describe("Ordered list of XML-level edits to apply to word/document.xml."),
  }),
  async run({ path, out, operations }, { cwd, reportArtifact }) {
    const absIn = await resolveSafeDocumentPath(cwd, path);
    await resolveSafePath(cwd, path);
    const st = await stat(absIn);
    if (!st.isFile()) throw new Error(`Not a regular file: ${path}`);
    const inExt = extname(absIn).toLowerCase();
    if (inExt === ".docm") throw new Error("Macro-enabled documents (.docm) are refused for security.");
    if (inExt !== ".docx") throw new Error(`Expected a .docx file, got: ${inExt || "(none)"}`);

    let absOut: string;
    if (out !== undefined) {
      absOut = await resolveSafePath(cwd, out);
      if (isSensitivePath(out) || isSensitivePath(absOut)) throw new Error("Output path may contain secrets.");
      if (extname(absOut).toLowerCase() !== ".docx") {
        throw new Error(`Output path must end with .docx: ${out}`);
      }
      if (absOut === absIn) {
        throw new Error("out must not overwrite the input file; omit out to auto-version (.v2.docx) or specify a different path.");
      }
    } else {
      // absIn is already symlink-resolved inside realCwd; nextVersionPath stays in dirname(absIn).
      absOut = nextVersionPath(absIn);
    }

    const buf = await readFile(absIn);
    const { zip } = await loadSafeOoxmlZip(buf, path);
    const docEntry = zip.files["word/document.xml"];
    if (!docEntry || docEntry.dir) {
      throw new Error(`Invalid .docx archive (${path}): missing word/document.xml`);
    }

    const docXml = (await readZipEntryCapped(docEntry, "word/document.xml", { remaining: MAX_ZIP_UNCOMPRESSED_BYTES })).toString("utf8");
    const doc = parseXmlStrict(docXml, "word/document.xml");
    const body = getElementsW(doc.documentElement, "body")[0];
    if (!body) throw new Error("Invalid word/document.xml: missing <w:body>");

    for (const op of operations as DocxEditOp[]) {
      applyOp(doc, body, op);
    }

    const updatedXml = serializeXml(doc);
    zip.file("word/document.xml", updatedXml);

    const outBuf: Buffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    await mkdir(dirname(absOut), { recursive: true });
    await writeFile(absOut, outBuf, { flag: "wx" });

    const relOut = relative(realpathSync.native(cwd), absOut).split(sep).join("/");
    reportArtifact?.(relOut);
    return `Edited ${path} -> ${relOut} (${operations.length} operation(s) applied)`;
  },
};
