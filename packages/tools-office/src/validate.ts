import { z } from "zod";
import { resolveSafeDocumentPath } from "./util.js";
import { lstat, readFile, stat } from "node:fs/promises";
import { realpath as realpathCb } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, isAbsolute, join, posix, relative, sep } from "node:path";
import { promisify } from "node:util";
import type { Tool } from "@coatcard/core";
import { inside } from "./util.js";

const realpathNative = promisify(realpathCb.native);

export const MAX_ZIP_INPUT_BYTES = 50 * 1024 * 1024;
export const MAX_ZIP_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 2000;
export const MAX_ZIP_RATIO = 100;

const MACRO_EXTENSIONS = new Set([".docm", ".xlsm", ".pptm"]);
const MACRO_PARTS_RE = /(?:^|\/)(?:vbaProject\.bin|vbaData\.xml|vbaProjectSignature\.bin)$/i;
const MACRO_CONTENT_TYPE_RE = /macroEnabled|vbaProject/i;

function getDeps() {
  // jszip and @xmldom/xmldom are workspace transitive dependencies (via exceljs/docx).
  const req = createRequire(createRequire(import.meta.url).resolve("exceljs"));
  const JSZip = req("jszip");
  const { DOMParser, XMLSerializer } = req("@xmldom/xmldom");
  return { JSZip, DOMParser, XMLSerializer };
}

function isInsideRel(rel: string): boolean {
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(".." + sep) && !rel.startsWith("../");
}

/**
 * Resolve `p` inside `cwd` safely, following symlinks/junctions on existing ancestors
 * and refusing escapes, dangling links, NUL bytes, or NTFS alternate data streams.
 */
export async function resolveSafePath(cwd: string, p: string): Promise<string> {
  if (typeof p !== "string" || p.includes("\0")) throw new Error("Invalid path");
  const abs = inside(cwd, p);
  const relLex = relative(cwd, abs);
  if (relLex.includes(":")) throw new Error(`Invalid path (':' not allowed): ${p}`);
  const realCwd = await realpathNative(cwd);
  let cur = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = await realpathNative(cur);
      const full = tail.length ? join(real, ...tail.reverse()) : real;
      if (!isInsideRel(relative(realCwd, full))) {
        throw new Error(`Path escapes working directory: ${p}`);
      }
      return full;
    } catch (e: any) {
      if (e?.message?.startsWith("Path escapes")) throw e;
      if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") throw e;
      let exists = true;
      try { await lstat(cur); } catch { exists = false; }
      if (exists) throw new Error(`Refusing dangling link: ${p}`);
      const parent = dirname(cur);
      if (parent === cur) throw new Error(`Path escapes working directory: ${p}`);
      tail.push(cur.slice(parent.length).replace(/^[\\/]+/, ""));
      cur = parent;
    }
  }
}

/** Parse XML string strictly, throwing if any XML error/fatalError/unclosed-tag warning occurs. */
export function parseXmlStrict(xml: string, partName: string): any {
  const { DOMParser } = getDeps();
  const errors: string[] = [];
  const doc = new DOMParser({
    errorHandler: {
      warning: (msg: string) => {
        if (/unclosed|attribute|entity|mismatch|invalid/i.test(msg)) errors.push(msg);
      },
      error: (msg: string) => errors.push(msg),
      fatalError: (msg: string) => errors.push(msg),
    },
  }).parseFromString(xml, "text/xml");
  if (errors.length > 0 || !doc?.documentElement) {
    throw new Error(`Malformed XML in ${partName}: ${errors[0] ?? "missing document element"}`);
  }
  return doc;
}

/** Serialize an XML DOM document back to string. */
export function serializeXml(doc: any): string {
  const { XMLSerializer } = getDeps();
  return new XMLSerializer().serializeToString(doc);
}

/** Read an entry's uncompressed bytes with a running cap to defeat spoofed ZIP headers. */
export async function readZipEntryCapped(entry: any, partName: string, budget: { remaining: number }): Promise<Buffer> {
  const data: Buffer = await entry.async("nodebuffer");
  budget.remaining -= data.length;
  if (budget.remaining < 0) {
    throw new Error(`Zip-bomb detected: decompressed size exceeds ${MAX_ZIP_UNCOMPRESSED_BYTES} bytes (at ${partName})`);
  }
  return data;
}

/**
 * Load an OOXML ZIP buffer with macro and zip-bomb protections.
 * Refuses `.docm`/`.xlsm`/`.pptm`, VBA parts, and archives exceeding size/entry/ratio caps.
 */
export async function loadSafeOoxmlZip(buf: Buffer, filePath: string): Promise<{ zip: any; entryNames: string[] }> {
  const ext = extname(filePath).toLowerCase();
  if (MACRO_EXTENSIONS.has(ext)) {
    throw new Error(`Macro-enabled documents (${ext}) are refused for security.`);
  }
  if (buf.length > MAX_ZIP_INPUT_BYTES) {
    throw new Error(`File exceeds maximum allowed size (${MAX_ZIP_INPUT_BYTES} bytes): ${filePath}`);
  }

  const { JSZip } = getDeps();
  let zip: any;
  try {
    zip = await JSZip.loadAsync(buf);
  } catch (e: any) {
    throw new Error(`Invalid ZIP/OOXML archive (${filePath}): ${e?.message ?? String(e)}`);
  }

  const entryNames = Object.keys(zip.files).filter((n) => !zip.files[n].dir);
  if (entryNames.length > MAX_ZIP_ENTRIES) {
    throw new Error(`Zip-bomb detected: entry count (${entryNames.length}) exceeds ${MAX_ZIP_ENTRIES}`);
  }

  let declaredUncompressed = 0;
  for (const name of entryNames) {
    if (MACRO_PARTS_RE.test(name)) {
      throw new Error(`Macro-enabled content refused: found ${name}`);
    }
    const meta = zip.files[name]?._data;
    if (meta && typeof meta.uncompressedSize === "number" && meta.uncompressedSize >= 0) {
      declaredUncompressed += meta.uncompressedSize;
    }
  }
  if (declaredUncompressed > MAX_ZIP_UNCOMPRESSED_BYTES) {
    throw new Error(`Zip-bomb detected: declared uncompressed size (${declaredUncompressed} bytes) exceeds ${MAX_ZIP_UNCOMPRESSED_BYTES}`);
  }
  if (declaredUncompressed > 1024 * 1024 && buf.length > 0 && declaredUncompressed / buf.length > MAX_ZIP_RATIO) {
    throw new Error(`Zip-bomb detected: compression ratio exceeds ${MAX_ZIP_RATIO}:1`);
  }

  const ctEntry = zip.files["[Content_Types].xml"];
  if (ctEntry) {
    const ctXml = (await readZipEntryCapped(ctEntry, "[Content_Types].xml", { remaining: MAX_ZIP_UNCOMPRESSED_BYTES })).toString("utf8");
    if (MACRO_CONTENT_TYPE_RE.test(ctXml)) {
      throw new Error("Macro-enabled content type refused in [Content_Types].xml");
    }
  }

  return { zip, entryNames };
}

export interface ValidateResult {
  valid: boolean;
  path: string;
  format: string;
  partsCount: number;
  macroFree: boolean;
  errors: string[];
}

const REQUIRED_BY_EXT: Record<string, string[]> = {
  ".docx": ["[Content_Types].xml", "_rels/.rels", "word/document.xml"],
  ".xlsx": ["[Content_Types].xml", "_rels/.rels", "xl/workbook.xml"],
  ".pptx": ["[Content_Types].xml", "_rels/.rels", "ppt/presentation.xml"],
};

const R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

function directChildren(parent: any, localName: string): any[] {
  const out: any[] = [];
  for (let n = parent?.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 1 && n.localName === localName) out.push(n);
  }
  return out;
}

function firstChild(parent: any, localName: string): any | null {
  for (let n = parent?.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 1 && n.localName === localName) return n;
  }
  return null;
}

function elementsByLocalName(root: any, localName: string): any[] {
  const list = root.getElementsByTagNameNS("*", localName);
  const out: any[] = [];
  for (let i = 0; i < list.length; i++) out.push(list.item(i));
  return out;
}

function resolveZipTarget(basePart: string, target: string): string {
  const clean = target.replace(/\\/g, "/");
  if (clean.startsWith("/")) return posix.normalize(clean.slice(1));
  const dir = posix.dirname(basePart);
  return posix.normalize(dir === "." ? clean : posix.join(dir, clean));
}

function stripFormulaStringLiterals(formula: string): string {
  return formula.replace(/"(?:[^"]|"")*"/g, " ");
}

function hasFormulaRefError(formula: string): boolean {
  const stripped = stripFormulaStringLiterals(formula);
  return /(?:^|[^A-Za-z0-9_])#REF!(?:[^A-Za-z0-9_]|$)/i.test(stripped);
}

/** Extract local sheet names referenced in an Excel formula (e.g. `Sheet2!A1`, `'Bad Sheet'!B2`). */
function extractSheetRefsFromFormula(formula: string): string[] {
  let s = stripFormulaStringLiterals(formula);
  const refs: string[] = [];

  s = s.replace(/'((?:[^']|'')+)'!/g, (_m, rawName: string) => {
    const unescaped = rawName.replace(/''/g, "'");
    if (!unescaped.startsWith("[")) {
      for (const part of unescaped.split(":")) {
        if (part) refs.push(part);
      }
    }
    return " ";
  });

  const unquotedRe = /(?:^|[^A-Za-z0-9_.\]'"])([A-Za-z_][A-Za-z0-9_.]*(?::[A-Za-z_][A-Za-z0-9_.]*)?)!/g;
  let m: RegExpExecArray | null;
  while ((m = unquotedRe.exec(s)) !== null) {
    for (const part of m[1].split(":")) {
      if (part) refs.push(part);
    }
  }

  return refs;
}

function validateXlsxSemantics(parsedDocs: Map<string, any>, errors: string[]): void {
  const wbDoc = parsedDocs.get("xl/workbook.xml");
  if (!wbDoc) return;

  const relsById = new Map<string, string>();
  const wbRelsDoc = parsedDocs.get("xl/_rels/workbook.xml.rels");
  if (wbRelsDoc) {
    for (const rel of elementsByLocalName(wbRelsDoc.documentElement, "Relationship")) {
      const id = rel.getAttribute("Id") ?? "";
      const target = rel.getAttribute("Target") ?? "";
      const external = (rel.getAttribute("TargetMode") ?? "").toLowerCase() === "external";
      if (id && target && !external) {
        relsById.set(id, resolveZipTarget("xl/workbook.xml", target));
      }
    }
  }

  const sheetNamesLower = new Set<string>();
  const sheetById = new Map<string, { name: string; sheetId: string; path: string }>();
  const sheetByPath = new Map<string, { name: string; sheetId: string; path: string }>();

  const sheetsEl = firstChild(wbDoc.documentElement, "sheets");
  if (sheetsEl) {
    for (const sEl of directChildren(sheetsEl, "sheet")) {
      const name = sEl.getAttribute("name") ?? "";
      const sheetId = sEl.getAttribute("sheetId") ?? "";
      const rId = sEl.getAttributeNS(R_NS, "id") || sEl.getAttribute("r:id") || "";
      const path = rId ? (relsById.get(rId) ?? "") : "";
      if (name) sheetNamesLower.add(name.toLowerCase());
      const info = { name, sheetId, path };
      if (sheetId) sheetById.set(sheetId, info);
      if (path) sheetByPath.set(path, info);
    }
  }

  const definedNamesEl = firstChild(wbDoc.documentElement, "definedNames");
  if (definedNamesEl) {
    for (const dnEl of directChildren(definedNamesEl, "definedName")) {
      const dnName = dnEl.getAttribute("name") ?? "(unnamed)";
      const dnText = (dnEl.textContent ?? "").trim();
      if (!dnText) continue;
      if (hasFormulaRefError(dnText)) {
        errors.push(`Defined name "${dnName}" contains #REF!`);
      }
      for (const refSheet of extractSheetRefsFromFormula(dnText)) {
        if (!sheetNamesLower.has(refSheet.toLowerCase())) {
          errors.push(`Defined name "${dnName}" references missing sheet "${refSheet}"`);
        }
      }
    }
  }

  const formulaCellsBySheetId = new Map<string, Set<string>>();
  const wsPaths = new Set<string>();
  for (const info of sheetById.values()) {
    if (info.path) wsPaths.add(info.path);
  }
  for (const partPath of parsedDocs.keys()) {
    if (/^xl\/worksheets\/[^/]+\.xml$/i.test(partPath)) {
      wsPaths.add(partPath);
    }
  }

  for (const wsPath of wsPaths) {
    const wsDoc = parsedDocs.get(wsPath);
    if (!wsDoc) continue;
    const sheetInfo = sheetByPath.get(wsPath);
    const sheetLabel = sheetInfo?.name || wsPath;
    const fSet = new Set<string>();
    if (sheetInfo?.sheetId) {
      formulaCellsBySheetId.set(sheetInfo.sheetId, fSet);
    }

    const sheetData = firstChild(wsDoc.documentElement, "sheetData");
    if (!sheetData) continue;

    for (const rowEl of directChildren(sheetData, "row")) {
      for (const cEl of directChildren(rowEl, "c")) {
        const cellRef = cEl.getAttribute("r") ?? "";
        const cellType = cEl.getAttribute("t") ?? "";
        const fEl = firstChild(cEl, "f");
        if (fEl) {
          if (cellRef) fSet.add(cellRef.toUpperCase());
          const formulaText = fEl.textContent ?? "";
          if (hasFormulaRefError(formulaText)) {
            errors.push(`Formula in ${sheetLabel}!${cellRef || "(unknown)"} contains #REF!`);
          }
          for (const refSheet of extractSheetRefsFromFormula(formulaText)) {
            if (!sheetNamesLower.has(refSheet.toLowerCase())) {
              errors.push(
                `Formula in ${sheetLabel}!${cellRef || "(unknown)"} references missing sheet "${refSheet}"`,
              );
            }
          }
        }
        if (cellType === "e") {
          const vEl = firstChild(cEl, "v");
          if ((vEl?.textContent ?? "").trim().toUpperCase() === "#REF!") {
            errors.push(`Cell ${sheetLabel}!${cellRef || "(unknown)"} has #REF! error value`);
          }
        }
      }
    }
  }

  const calcChainDoc = parsedDocs.get("xl/calcChain.xml");
  if (calcChainDoc) {
    let lastSheetId = "";
    for (const cEl of elementsByLocalName(calcChainDoc.documentElement, "c")) {
      const cellRef = cEl.getAttribute("r") ?? "";
      const iAttr = cEl.getAttribute("i");
      const sid = iAttr != null && iAttr !== "" ? iAttr : lastSheetId;
      if (iAttr != null && iAttr !== "") lastSheetId = iAttr;

      const sheetInfo = sid ? sheetById.get(sid) : undefined;
      if (!sid || !sheetInfo) {
        errors.push(
          `Unresolved calcChain entry: cell ${cellRef || "(unknown)"} references missing sheetId "${sid}"`,
        );
        continue;
      }
      const fSet = formulaCellsBySheetId.get(sid);
      if (!cellRef || !fSet || !fSet.has(cellRef.toUpperCase())) {
        errors.push(`Unresolved calcChain entry: ${sheetInfo.name}!${cellRef || "(unknown)"} has no formula`);
      }
    }
  }
}

/** Validate an OOXML document (.docx, .xlsx, .pptx) for ZIP integrity, required parts, well-formed XML, and macro-free status. */
export async function validateOoxmlFile(absPath: string, displayPath: string): Promise<ValidateResult> {
  const ext = extname(absPath).toLowerCase();
  const required = REQUIRED_BY_EXT[ext];
  if (!required) {
    if (MACRO_EXTENSIONS.has(ext)) {
      return { valid: false, path: displayPath, format: ext.slice(1), partsCount: 0, macroFree: false, errors: [`Macro-enabled documents (${ext}) are refused.`] };
    }
    throw new Error(`Unsupported document type for validation: ${ext || "(none)"}`);
  }

  const errors: string[] = [];
  const buf = await readFile(absPath);
  let zip: any;
  let entryNames: string[];
  try {
    ({ zip, entryNames } = await loadSafeOoxmlZip(buf, displayPath));
  } catch (e: any) {
    const msg = e?.message ?? String(e);
    return {
      valid: false,
      path: displayPath,
      format: ext.slice(1),
      partsCount: 0,
      macroFree: !/macro/i.test(msg),
      errors: [msg],
    };
  }

  for (const reqPart of required) {
    if (!zip.files[reqPart] || zip.files[reqPart].dir) {
      errors.push(`Missing required OOXML part: ${reqPart}`);
    }
  }

  const budget = { remaining: MAX_ZIP_UNCOMPRESSED_BYTES };
  const parsedDocs = new Map<string, any>();
  for (const name of entryNames) {
    const entry = zip.files[name];
    let data: Buffer;
    try {
      data = await readZipEntryCapped(entry, name, budget);
    } catch (e: any) {
      errors.push(e?.message ?? String(e));
      break;
    }
    if (name.endsWith(".xml") || name.endsWith(".rels")) {
      try {
        const doc = parseXmlStrict(data.toString("utf8"), name);
        if (ext === ".xlsx") parsedDocs.set(name, doc);
      } catch (e: any) {
        errors.push(e?.message ?? String(e));
      }
    }
  }

  if (ext === ".xlsx") {
    validateXlsxSemantics(parsedDocs, errors);
  }

  return {
    valid: errors.length === 0,
    path: displayPath,
    format: ext.slice(1),
    partsCount: entryNames.length,
    macroFree: true,
    errors,
  };
}

export const validateDocument: Tool = {
  name: "validate_document",
  description:
    "Validate an OOXML document (.docx, .xlsx, .pptx): checks ZIP integrity, zip-bomb limits, required OOXML parts " +
    "([Content_Types].xml, _rels/.rels, word/document.xml, etc.), XML well-formedness across all XML/rels parts, and macro-free status.",
  risk: "read",
  undoable: false,
  touches: (args) => (typeof args?.path === "string" ? [args.path] : []),
  schema: z.object({
    path: z.string().describe("Path to the .docx, .xlsx, or .pptx file inside the working directory."),
  }),
  async run({ path }, { cwd }) {
    const abs = await resolveSafeDocumentPath(cwd, path);
    await resolveSafePath(cwd, path);
    const st = await stat(abs);
    if (!st.isFile()) throw new Error(`Not a regular file: ${path}`);
    const result = await validateOoxmlFile(abs, path);
    return JSON.stringify(result, null, 2);
  },
};
