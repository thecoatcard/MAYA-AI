import { z } from "zod";
import { lstat, readFile, stat } from "node:fs/promises";
import { realpath as realpathCb } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, isAbsolute, join, relative, sep } from "node:path";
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
        parseXmlStrict(data.toString("utf8"), name);
      } catch (e: any) {
        errors.push(e?.message ?? String(e));
      }
    }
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
  autoApproveInAutoEdit: true,
  undoable: false,
  touches: (args) => (typeof args?.path === "string" ? [args.path] : []),
  schema: z.object({
    path: z.string().describe("Path to the .docx, .xlsx, or .pptx file inside the working directory."),
  }),
  async run({ path }, { cwd }) {
    const abs = await resolveSafePath(cwd, path);
    const st = await stat(abs);
    if (!st.isFile()) throw new Error(`Not a regular file: ${path}`);
    const result = await validateOoxmlFile(abs, path);
    return JSON.stringify(result, null, 2);
  },
};
