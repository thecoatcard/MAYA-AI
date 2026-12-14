import { z } from "zod";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import type { Tool } from "@coatcard/core";
import { isSensitivePath } from "@coatcard/tools-fs";
import { resolveSafeDocumentPath } from "./util.js";
import {
  MAX_ZIP_UNCOMPRESSED_BYTES,
  loadSafeOoxmlZip,
  parseXmlStrict,
  readZipEntryCapped,
  resolveSafePath,
  serializeXml,
} from "./validate.js";

const SS_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const CT_NS = "http://schemas.openxmlformats.org/package/2006/content-types";
const XML_NS = "http://www.w3.org/XML/1998/namespace";

const BUILTIN_NUM_FMTS: Record<string, number> = {
  General: 0,
  "0": 1,
  "0.00": 2,
  "#,##0": 3,
  "#,##0.00": 4,
  "0%": 9,
  "0.00%": 10,
  "0.00E+00": 11,
  "# ?/?": 12,
  "# ??/??": 13,
  "mm-dd-yy": 14,
  "d-mmm-yy": 15,
  "d-mmm": 16,
  "mmm-yy": 17,
  "h:mm AM/PM": 18,
  "h:mm:ss AM/PM": 19,
  "h:mm": 20,
  "h:mm:ss": 21,
  "m/d/yy h:mm": 22,
  "#,##0 ;(#,##0)": 37,
  "#,##0 ;[Red](#,##0)": 38,
  "#,##0.00;(#,##0.00)": 39,
  "#,##0.00;[Red](#,##0.00)": 40,
  "mm:ss": 45,
  "[h]:mm:ss": 46,
  "mmss.0": 47,
  "##0.0E+0": 48,
  "@": 49,
};

const cellValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

const xlsxOpSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("set_cell"),
    sheet: z.string().min(1).describe("Target worksheet name."),
    cell: z.string().min(2).describe("A1-style cell reference (e.g. 'B2')."),
    value: cellValueSchema.describe("Cell value (string, number, boolean, ISO date YYYY-MM-DD, or null to clear)."),
    dateFormat: z.string().optional().describe("Optional Excel number format when value is an ISO date (default 'yyyy-mm-dd')."),
  }),
  z.object({
    op: z.literal("set_formula"),
    sheet: z.string().min(1).describe("Target worksheet name."),
    cell: z.string().min(2).describe("A1-style cell reference (e.g. 'C10')."),
    formula: z.string().min(1).describe("Excel formula (leading '=' optional, e.g. 'SUM(B2:B9)')."),
  }),
  z.object({
    op: z.literal("add_rows"),
    sheet: z.string().min(1).describe("Target worksheet name."),
    afterRow: z.number().int().min(0).optional().describe("1-based row index after which to insert; omit to append at the bottom."),
    rows: z.array(z.array(cellValueSchema)).min(1).describe("Rows to insert/append."),
  }),
  z.object({
    op: z.literal("add_sheet"),
    name: z.string().min(1).describe("New worksheet name (max 31 chars, unique)."),
    rows: z.array(z.array(cellValueSchema)).optional().describe("Optional initial rows for the new sheet."),
  }),
  z.object({
    op: z.literal("set_number_format"),
    sheet: z.string().min(1).describe("Target worksheet name."),
    range: z.string().min(2).describe("Cell or range (e.g. 'B2' or 'B2:B10')."),
    format: z.string().min(1).describe("Excel number format string (e.g. '#,##0.00', '0.0%', 'yyyy-mm-dd')."),
  }),
]);

export type XlsxEditOp = z.infer<typeof xlsxOpSchema>;

interface CellCoords {
  col: number;
  row: number;
  colStr: string;
}

interface RangeCoords {
  startCol: number;
  startRow: number;
  endCol: number;
  endRow: number;
}

function colToNum(colStr: string): number {
  let n = 0;
  for (let i = 0; i < colStr.length; i++) {
    n = n * 26 + (colStr.charCodeAt(i) - 64);
  }
  return n;
}

function numToCol(col: number): string {
  let n = col;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function parseCellRef(ref: string): CellCoords {
  const m = /^([A-Za-z]{1,3})(\d+)$/.exec(ref.trim());
  if (!m) throw new Error(`Invalid cell reference: ${ref}`);
  const colStr = m[1]!.toUpperCase();
  const col = colToNum(colStr);
  const row = parseInt(m[2]!, 10);
  if (col < 1 || col > 16384 || row < 1 || row > 1048576) {
    throw new Error(`Cell reference out of Excel bounds: ${ref}`);
  }
  return { col, row, colStr };
}

function formatCellRef(col: number, row: number): string {
  return `${numToCol(col)}${row}`;
}

function parseRangeRef(range: string): RangeCoords {
  const trimmed = range.trim();
  const fullCol = /^(\$?)([A-Za-z]{1,3}):(\$?)([A-Za-z]{1,3})$/.exec(trimmed);
  if (fullCol) {
    const c1 = colToNum(fullCol[2]!.toUpperCase());
    const c2 = colToNum(fullCol[4]!.toUpperCase());
    if (c1 < 1 || c1 > 16384 || c2 < 1 || c2 > 16384) {
      throw new Error(`Column reference out of Excel bounds: ${range}`);
    }
    return { startCol: Math.min(c1, c2), startRow: 1, endCol: Math.max(c1, c2), endRow: 1048576 };
  }
  const fullRow = /^(\$?)(\d+):(\$?)(\d+)$/.exec(trimmed);
  if (fullRow) {
    const r1 = parseInt(fullRow[2]!, 10);
    const r2 = parseInt(fullRow[4]!, 10);
    if (r1 < 1 || r1 > 1048576 || r2 < 1 || r2 > 1048576) {
      throw new Error(`Row reference out of Excel bounds: ${range}`);
    }
    return { startCol: 1, startRow: Math.min(r1, r2), endCol: 16384, endRow: Math.max(r1, r2) };
  }
  const parts = trimmed.split(":");
  if (parts.length === 1) {
    const c = parseCellRef(parts[0]!);
    return { startCol: c.col, startRow: c.row, endCol: c.col, endRow: c.row };
  }
  if (parts.length === 2) {
    const a = parseCellRef(parts[0]!);
    const b = parseCellRef(parts[1]!);
    return {
      startCol: Math.min(a.col, b.col),
      startRow: Math.min(a.row, b.row),
      endCol: Math.max(a.col, b.col),
      endRow: Math.max(a.row, b.row),
    };
  }
  throw new Error(`Invalid range reference: ${range}`);
}

/** Shift row numbers > `afterRow` by `delta` in a cell or range token (preserving `$` anchors and full-column refs). */
function shiftRangeToken(token: string, afterRow: number, delta: number): string {
  if (delta === 0) return token;
  const trimmed = token.trim();
  if (/^(\$?)([A-Za-z]{1,3}):(\$?)([A-Za-z]{1,3})$/.test(trimmed)) {
    return trimmed;
  }
  const fullRow = /^(\$?)(\d+):(\$?)(\d+)$/.exec(trimmed);
  if (fullRow) {
    const r1 = parseInt(fullRow[2]!, 10);
    const r2 = parseInt(fullRow[4]!, 10);
    const nr1 = r1 > afterRow ? r1 + delta : r1;
    const nr2 = r2 > afterRow ? r2 + delta : r2;
    return `${fullRow[1]}${nr1}:${fullRow[3]}${nr2}`;
  }
  const cellRange = /^(\$?)([A-Za-z]{1,3})(\$?)(\d+)(?::(\$?)([A-Za-z]{1,3})(\$?)(\d+))?$/.exec(trimmed);
  if (!cellRange) return token;
  const c1 = cellRange[2]!.toUpperCase();
  const r1 = parseInt(cellRange[4]!, 10);
  const nr1 = r1 > afterRow ? r1 + delta : r1;
  if (!cellRange[6]) {
    return `${cellRange[1]}${c1}${cellRange[3]}${nr1}`;
  }
  const c2 = cellRange[6].toUpperCase();
  const r2 = parseInt(cellRange[8]!, 10);
  const nr2 = r2 > afterRow ? r2 + delta : r2;
  return `${cellRange[1]}${c1}${cellRange[3]}${nr1}:${cellRange[5]}${c2}${cellRange[7]}${nr2}`;
}

/** Shift all space-separated range tokens in an `sqref` attribute for `add_rows`. */
function shiftSqref(sqref: string, afterRow: number, delta: number): string {
  return sqref
    .trim()
    .split(/\s+/)
    .map((tok) => shiftRangeToken(tok, afterRow, delta))
    .join(" ");
}

function rangesOverlap(a: RangeCoords, b: RangeCoords): boolean {
  return a.startCol <= b.endCol && a.endCol >= b.startCol && a.startRow <= b.endRow && a.endRow >= b.startRow;
}

function directChildren(parent: any, localName: string): any[] {
  const out: any[] = [];
  for (let n = parent.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 1 && n.localName === localName) out.push(n);
  }
  return out;
}

function firstChild(parent: any, localName: string): any | null {
  for (let n = parent.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 1 && n.localName === localName) return n;
  }
  return null;
}

function setTextPreservingSpace(el: any, value: string): void {
  while (el.firstChild) el.removeChild(el.firstChild);
  el.appendChild(el.ownerDocument.createTextNode(value));
  if (/^\s|\s$| {2}|\t|\n|\r/.test(value)) {
    el.setAttributeNS(XML_NS, "xml:space", "preserve");
  } else if (el.hasAttributeNS?.(XML_NS, "space")) {
    el.removeAttributeNS(XML_NS, "space");
  }
}

/** Parse ISO date (`YYYY-MM-DD` or `YYYY-MM-DDTHH:mm:ss...`) into Excel serial number, or null if not an ISO date. */
function parseIsoDateToExcelSerial(value: string, date1904: boolean): { serial: number; hasTime: boolean } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:Z|[+-]\d{2}:\d{2})?)?$/.exec(value);
  if (!m) return null;
  const year = parseInt(m[1]!, 10);
  const month = parseInt(m[2]!, 10);
  const day = parseInt(m[3]!, 10);
  const hour = m[4] ? parseInt(m[4], 10) : 0;
  const min = m[5] ? parseInt(m[5], 10) : 0;
  const sec = m[6] ? parseInt(m[6], 10) : 0;
  const ms = m[7] ? parseInt(m[7].slice(0, 3).padEnd(3, "0"), 10) : 0;

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || min > 59 || sec > 59) return null;
  const d = new Date(Date.UTC(year, month - 1, day, hour, min, sec, ms));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;

  const hasTime = m[4] !== undefined;
  const utcMs = d.getTime();
  if (date1904) {
    const epoch1904 = Date.UTC(1904, 0, 1);
    return { serial: (utcMs - epoch1904) / 86400000, hasTime };
  }
  const epoch1900 = Date.UTC(1899, 11, 30);
  let serial = (utcMs - epoch1900) / 86400000;
  // Excel's 1900 leap-year bug: dates before 1900-03-01 are off by 1 from the 1899-12-30 epoch.
  if (utcMs < Date.UTC(1900, 2, 1)) {
    serial -= 1;
  }
  return { serial, hasTime };
}

/** Shift A1-style references in a formula by (dCol, dRow) respecting `$` anchors and skipping string literals/sheet names. */
function shiftFormulaRefs(formula: string, dCol: number, dRow: number, minRowToShift = 1): string {
  return shiftFormulaRefsForSheet(formula, "", "", dCol, dRow, minRowToShift, true, true);
}

/**
 * Shift A1-style references in `formula` that target `targetSheetName`.
 * - Unqualified refs are shifted iff `currentSheetName` matches `targetSheetName` (case-insensitive), or if `shiftAllUnqualified` is true.
 * - Sheet-qualified refs (`Sheet1!A10`, `'My Sheet'!A10:B20`) are shifted iff the sheet name matches `targetSheetName`.
 * - Full-column refs (`A:A`, `B:D`) are preserved verbatim without corrupting row numbers.
 * - 3D sheet refs (`Sheet1:Sheet3!A1`) are refused clearly if `dRow !== 0`.
 */
function shiftFormulaRefsForSheet(
  formula: string,
  currentSheetName: string,
  targetSheetName: string,
  dCol: number,
  dRow: number,
  minRowToShift = 1,
  respectAbs = true,
  shiftAllUnqualified = false,
): string {
  if (dCol === 0 && dRow === 0) return formula;
  const targetLower = targetSheetName.toLowerCase();
  const unqualifiedMatches = shiftAllUnqualified || (currentSheetName !== "" && currentSheetName.toLowerCase() === targetLower);

  const shiftCell = (colAbs: string, colStr: string, rowAbs: string, rowStr: string): string | null => {
    const colNum = colToNum(colStr);
    const rowNum = parseInt(rowStr, 10);
    if (colNum < 1 || colNum > 16384 || rowNum < 1 || rowNum > 1048576) return null;
    const newCol = respectAbs && colAbs === "$" ? colNum : Math.max(1, colNum + dCol);
    const newRow = (respectAbs && rowAbs === "$") || rowNum < minRowToShift ? rowNum : Math.max(1, rowNum + dRow);
    return `${colAbs}${numToCol(newCol)}${rowAbs}${newRow}`;
  };

  const consumeRefAt = (pos: number, shouldShift: boolean): { text: string; nextPos: number } | null => {
    const rest = formula.slice(pos);
    // Preserve full-column references (e.g. A:A, $B:$D) verbatim.
    const fullCol = /^(\$?)([A-Z]{1,3}):(\$?)([A-Z]{1,3})(?![A-Z0-9_(])/.exec(rest);
    if (fullCol) {
      return { text: fullCol[0], nextPos: pos + fullCol[0].length };
    }
    // Cell or cell-range reference (e.g. A10, $A$10, A10:B20).
    const cellOrRange = /^(\$?)([A-Z]{1,3})(\$?)(\d+)(?::(\$?)([A-Z]{1,3})(\$?)(\d+))?(?![A-Z0-9_(])/.exec(rest);
    if (cellOrRange) {
      const first = shiftCell(cellOrRange[1]!, cellOrRange[2]!, cellOrRange[3]!, cellOrRange[4]!);
      if (first !== null) {
        if (cellOrRange[6]) {
          const second = shiftCell(cellOrRange[5]!, cellOrRange[6], cellOrRange[7]!, cellOrRange[8]!);
          if (second !== null) {
            return {
              text: shouldShift ? `${first}:${second}` : cellOrRange[0],
              nextPos: pos + cellOrRange[0].length,
            };
          }
        } else {
          return {
            text: shouldShift ? first : cellOrRange[0],
            nextPos: pos + cellOrRange[0].length,
          };
        }
      }
    }
    // Full-row reference (e.g. 1:5, $2:$10).
    const fullRow = /^(\$?)(\d+):(\$?)(\d+)(?![A-Z0-9_.])/.exec(rest);
    if (fullRow) {
      const r1 = parseInt(fullRow[2]!, 10);
      const r2 = parseInt(fullRow[4]!, 10);
      if (r1 >= 1 && r1 <= 1048576 && r2 >= 1 && r2 <= 1048576) {
        if (!shouldShift) return { text: fullRow[0], nextPos: pos + fullRow[0].length };
        const nr1 = (respectAbs && fullRow[1] === "$") || r1 < minRowToShift ? r1 : Math.max(1, r1 + dRow);
        const nr2 = (respectAbs && fullRow[3] === "$") || r2 < minRowToShift ? r2 : Math.max(1, r2 + dRow);
        return { text: `${fullRow[1]}${nr1}:${fullRow[3]}${nr2}`, nextPos: pos + fullRow[0].length };
      }
    }
    return null;
  };

  let out = "";
  let i = 0;
  while (i < formula.length) {
    const ch = formula[i]!;
    if (ch === '"') {
      let j = i + 1;
      while (j < formula.length) {
        if (formula[j] === '"' && formula[j + 1] === '"') {
          j += 2;
        } else if (formula[j] === '"') {
          j++;
          break;
        } else {
          j++;
        }
      }
      out += formula.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "'") {
      let j = i + 1;
      while (j < formula.length) {
        if (formula[j] === "'" && formula[j + 1] === "'") {
          j += 2;
        } else if (formula[j] === "'") {
          j++;
          break;
        } else {
          j++;
        }
      }
      const quotedToken = formula.slice(i, j);
      if (formula[j] === "!") {
        const unquoted = quotedToken.slice(1, -1).replace(/''/g, "'");
        if (unquoted.includes(":") && !shiftAllUnqualified) {
          throw new Error(`Refused: add_rows cannot safely shift 3D sheet reference (${quotedToken}!).`);
        }
        out += quotedToken + "!";
        i = j + 1;
        const consumed = consumeRefAt(i, unquoted.toLowerCase() === targetLower);
        if (consumed) {
          out += consumed.text;
          i = consumed.nextPos;
        }
        continue;
      }
      out += quotedToken;
      i = j;
      continue;
    }

    const prev = i > 0 ? formula[i - 1]! : "";
    if (!/[A-Z0-9_.]/i.test(prev)) {
      const rest = formula.slice(i);
      const sheet3d = /^([A-Za-z0-9_.]+:[A-Za-z0-9_.]+)!/.exec(rest);
      if (sheet3d && !shiftAllUnqualified) {
        throw new Error(`Refused: add_rows cannot safely shift 3D sheet reference (${sheet3d[0]}).`);
      }
      const sheetPrefix = /^([A-Za-z0-9_.]+)!/.exec(rest);
      if (sheetPrefix) {
        out += sheetPrefix[0];
        i += sheetPrefix[0].length;
        const consumed = consumeRefAt(i, sheetPrefix[1]!.toLowerCase() === targetLower);
        if (consumed) {
          out += consumed.text;
          i = consumed.nextPos;
        }
        continue;
      }
      const consumed = consumeRefAt(i, unqualifiedMatches);
      if (consumed) {
        out += consumed.text;
        i = consumed.nextPos;
        continue;
      }
    }

    out += ch;
    i++;
  }
  return out;
}

function normalizeZipTarget(baseDir: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const parts = `${baseDir}/${target}`.split("/").filter(Boolean);
  const stack: string[] = [];
  for (const p of parts) {
    if (p === ".") continue;
    if (p === "..") stack.pop();
    else stack.push(p);
  }
  return stack.join("/");
}

function nextRelsId(relsDoc: any): string {
  const existing = new Set<string>();
  for (const rel of directChildren(relsDoc.documentElement, "Relationship")) {
    const id = rel.getAttribute("Id");
    if (id) existing.add(id);
  }
  let n = 1;
  while (existing.has(`rId${n}`)) n++;
  return `rId${n}`;
}

function ensureContentTypeOverride(ctDoc: any, partName: string, contentType: string): boolean {
  const root = ctDoc.documentElement;
  for (const ov of directChildren(root, "Override")) {
    if (ov.getAttribute("PartName") === partName) return false;
  }
  const el = ctDoc.createElementNS(CT_NS, "Override");
  el.setAttribute("PartName", partName);
  el.setAttribute("ContentType", contentType);
  root.appendChild(el);
  return true;
}

function removeContentTypeOverride(ctDoc: any, partName: string): boolean {
  const root = ctDoc.documentElement;
  let removed = false;
  for (const ov of directChildren(root, "Override")) {
    if (ov.getAttribute("PartName") === partName) {
      root.removeChild(ov);
      removed = true;
    }
  }
  return removed;
}

function ensureRelationship(relsDoc: any, type: string, target: string): { id: string; added: boolean } {
  const root = relsDoc.documentElement;
  for (const rel of directChildren(root, "Relationship")) {
    if (rel.getAttribute("Type") === type && rel.getAttribute("Target") === target) {
      return { id: rel.getAttribute("Id") ?? "", added: false };
    }
  }
  const id = nextRelsId(relsDoc);
  const el = relsDoc.createElementNS(PKG_REL_NS, "Relationship");
  el.setAttribute("Id", id);
  el.setAttribute("Type", type);
  el.setAttribute("Target", target);
  root.appendChild(el);
  return { id, added: true };
}

function removeRelationshipsByTarget(relsDoc: any, targetMatcher: (t: string) => boolean): boolean {
  const root = relsDoc.documentElement;
  let removed = false;
  for (const rel of directChildren(root, "Relationship")) {
    const t = rel.getAttribute("Target") ?? "";
    if (targetMatcher(t)) {
      root.removeChild(rel);
      removed = true;
    }
  }
  return removed;
}

class SharedStringsTable {
  doc: any;
  entries: string[] = [];
  plainIndex = new Map<string, number>();
  richIndices = new Set<number>();
  totalCount = 0;
  dirty = false;
  existed: boolean;

  constructor(doc: any | null, existed: boolean) {
    this.existed = existed;
    if (doc) {
      this.doc = doc;
      const root = doc.documentElement;
      const countAttr = parseInt(root.getAttribute("count") ?? "0", 10);
      this.totalCount = Number.isFinite(countAttr) ? countAttr : 0;
      const sis = directChildren(root, "si");
      sis.forEach((si, idx) => {
        const t = firstChild(si, "t");
        const r = firstChild(si, "r");
        if (t && !r) {
          const text = t.textContent ?? "";
          this.entries.push(text);
          if (!this.plainIndex.has(text)) this.plainIndex.set(text, idx);
        } else {
          if (r) this.richIndices.add(idx);
          const text = directChildren(si, "r")
            .map((run) => firstChild(run, "t")?.textContent ?? "")
            .join("");
          this.entries.push(text);
        }
      });
    } else {
      this.doc = parseXmlStrict(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="${SS_NS}" count="0" uniqueCount="0"/>`,
        "xl/sharedStrings.xml",
      );
    }
  }

  isRichText(idx: number): boolean {
    return this.richIndices.has(idx);
  }

  intern(text: string): number {
    this.totalCount += 1;
    this.dirty = true;
    const existing = this.plainIndex.get(text);
    if (existing !== undefined) {
      this.syncCounts();
      return existing;
    }
    const idx = this.entries.length;
    this.entries.push(text);
    this.plainIndex.set(text, idx);
    const si = this.doc.createElementNS(SS_NS, "si");
    const t = this.doc.createElementNS(SS_NS, "t");
    setTextPreservingSpace(t, text);
    si.appendChild(t);
    this.doc.documentElement.appendChild(si);
    this.syncCounts();
    return idx;
  }

  private syncCounts(): void {
    this.doc.documentElement.setAttribute("count", String(this.totalCount));
    this.doc.documentElement.setAttribute("uniqueCount", String(this.entries.length));
  }
}

class StylesTable {
  doc: any;
  dirty = false;
  existed: boolean;

  constructor(doc: any | null, existed: boolean) {
    this.existed = existed;
    if (doc) {
      this.doc = doc;
    } else {
      this.doc = parseXmlStrict(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="${SS_NS}">
  <fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
  <fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>
</styleSheet>`,
        "xl/styles.xml",
      );
    }
  }

  private ensureNumFmtId(formatCode: string): number {
    if (formatCode in BUILTIN_NUM_FMTS) return BUILTIN_NUM_FMTS[formatCode]!;
    const root = this.doc.documentElement;
    let numFmts = firstChild(root, "numFmts");
    let maxId = 163;
    if (numFmts) {
      for (const nf of directChildren(numFmts, "numFmt")) {
        const id = parseInt(nf.getAttribute("numFmtId") ?? "0", 10);
        if (id > maxId) maxId = id;
        if (nf.getAttribute("formatCode") === formatCode) return id;
      }
    } else {
      numFmts = this.doc.createElementNS(SS_NS, "numFmts");
      numFmts.setAttribute("count", "0");
      if (root.firstChild) root.insertBefore(numFmts, root.firstChild);
      else root.appendChild(numFmts);
    }
    const newId = maxId + 1;
    const nf = this.doc.createElementNS(SS_NS, "numFmt");
    nf.setAttribute("numFmtId", String(newId));
    nf.setAttribute("formatCode", formatCode);
    numFmts.appendChild(nf);
    numFmts.setAttribute("count", String(directChildren(numFmts, "numFmt").length));
    this.dirty = true;
    return newId;
  }

  private xfMatches(xf: any, targetNumFmtId: number, baseXf: any | null): boolean {
    const numFmtId = parseInt(xf.getAttribute("numFmtId") ?? "0", 10);
    if (numFmtId !== targetNumFmtId) return false;
    if (targetNumFmtId !== 0 && xf.getAttribute("applyNumberFormat") !== "1") return false;
    const attrs = ["fontId", "fillId", "borderId", "xfId", "applyFont", "applyFill", "applyBorder", "applyAlignment"];
    for (const a of attrs) {
      const av = xf.getAttribute(a) ?? "";
      const bv = baseXf?.getAttribute(a) ?? (a === "fontId" || a === "fillId" || a === "borderId" || a === "xfId" ? "0" : "");
      if (av !== bv) return false;
    }
    const aAlign = firstChild(xf, "alignment");
    const bAlign = baseXf ? firstChild(baseXf, "alignment") : null;
    if (Boolean(aAlign) !== Boolean(bAlign)) return false;
    if (aAlign && bAlign) {
      const alignAttrs = ["horizontal", "vertical", "wrapText", "textRotation", "indent", "shrinkToFit"];
      for (const k of alignAttrs) {
        if ((aAlign.getAttribute(k) ?? "") !== (bAlign.getAttribute(k) ?? "")) return false;
      }
    }
    return true;
  }

  getOrCreateStyleIndex(baseStyleIdx: number | null, formatCode: string): number {
    const numFmtId = this.ensureNumFmtId(formatCode);
    const root = this.doc.documentElement;
    let cellXfs = firstChild(root, "cellXfs");
    if (!cellXfs) {
      cellXfs = this.doc.createElementNS(SS_NS, "cellXfs");
      const base = this.doc.createElementNS(SS_NS, "xf");
      base.setAttribute("numFmtId", "0");
      base.setAttribute("fontId", "0");
      base.setAttribute("fillId", "0");
      base.setAttribute("borderId", "0");
      base.setAttribute("xfId", "0");
      cellXfs.appendChild(base);
      cellXfs.setAttribute("count", "1");
      root.appendChild(cellXfs);
      this.dirty = true;
    }
    const xfs = directChildren(cellXfs, "xf");
    const baseXf = baseStyleIdx !== null && baseStyleIdx >= 0 && baseStyleIdx < xfs.length ? xfs[baseStyleIdx]! : xfs[0] ?? null;
    for (let i = 0; i < xfs.length; i++) {
      if (this.xfMatches(xfs[i]!, numFmtId, baseXf)) return i;
    }
    const newXf = baseXf ? baseXf.cloneNode(true) : this.doc.createElementNS(SS_NS, "xf");
    if (!baseXf) {
      newXf.setAttribute("fontId", "0");
      newXf.setAttribute("fillId", "0");
      newXf.setAttribute("borderId", "0");
      newXf.setAttribute("xfId", "0");
    }
    newXf.setAttribute("numFmtId", String(numFmtId));
    if (numFmtId !== 0) newXf.setAttribute("applyNumberFormat", "1");
    else newXf.removeAttribute("applyNumberFormat");
    cellXfs.appendChild(newXf);
    cellXfs.setAttribute("count", String(xfs.length + 1));
    this.dirty = true;
    return xfs.length;
  }
}

interface SheetEntry {
  name: string;
  sheetId: number;
  rId: string;
  partPath: string;
  doc: any;
  dirty: boolean;
  hasChart: boolean;
  hasPivot: boolean;
  hasComments: boolean;
  hasThreadedComments: boolean;
  tablePaths: string[];
  dataValidations: { sqref: string; ranges: RangeCoords[] }[];
  arrayFormulaRanges: { ref: string; range: RangeCoords }[];
}

function getOrCreateRow(wsDoc: any, sheetData: any, rowNum: number): any {
  const rows = directChildren(sheetData, "row");
  for (const r of rows) {
    const rn = parseInt(r.getAttribute("r") ?? "0", 10);
    if (rn === rowNum) return r;
    if (rn > rowNum) {
      const newRow = wsDoc.createElementNS(SS_NS, "row");
      newRow.setAttribute("r", String(rowNum));
      sheetData.insertBefore(newRow, r);
      return newRow;
    }
  }
  const newRow = wsDoc.createElementNS(SS_NS, "row");
  newRow.setAttribute("r", String(rowNum));
  sheetData.appendChild(newRow);
  return newRow;
}

function getOrCreateCell(wsDoc: any, rowEl: any, col: number, rowNum: number): any {
  const ref = formatCellRef(col, rowNum);
  const cells = directChildren(rowEl, "c");
  for (const c of cells) {
    const cRef = c.getAttribute("r");
    if (!cRef) continue;
    const cCoords = parseCellRef(cRef);
    if (cCoords.col === col) return c;
    if (cCoords.col > col) {
      const newCell = wsDoc.createElementNS(SS_NS, "c");
      newCell.setAttribute("r", ref);
      rowEl.insertBefore(newCell, c);
      return newCell;
    }
  }
  const newCell = wsDoc.createElementNS(SS_NS, "c");
  newCell.setAttribute("r", ref);
  rowEl.appendChild(newCell);
  return newCell;
}

function clearCellChildren(cellEl: any): void {
  for (const tag of ["f", "v", "is"]) {
    for (const child of directChildren(cellEl, tag)) {
      cellEl.removeChild(child);
    }
  }
}

/**
 * If `targetCell` participates in a shared formula group (`t="shared" si="k"`),
 * expand all members of that group into independent `<f>` formulas so siblings are never corrupted.
 */
function detachSharedFormulaIfNeeded(wsDoc: any, sheetData: any, targetCell: any): void {
  const f = firstChild(targetCell, "f");
  if (!f || f.getAttribute("t") !== "shared") return;
  const si = f.getAttribute("si");
  if (!si) return;

  let masterCell: any = null;
  let masterFormula = "";
  const groupCells: any[] = [];

  for (const rowEl of directChildren(sheetData, "row")) {
    for (const c of directChildren(rowEl, "c")) {
      const cf = firstChild(c, "f");
      if (cf && cf.getAttribute("t") === "shared" && cf.getAttribute("si") === si) {
        groupCells.push(c);
        if (cf.hasAttribute("ref") && (cf.textContent ?? "").trim().length > 0) {
          masterCell = c;
          masterFormula = cf.textContent ?? "";
        }
      }
    }
  }

  if (!masterCell) {
    f.removeAttribute("t");
    f.removeAttribute("si");
    f.removeAttribute("ref");
    return;
  }

  const mCoords = parseCellRef(masterCell.getAttribute("r"));
  for (const c of groupCells) {
    const cf = firstChild(c, "f")!;
    if (c !== masterCell) {
      const cCoords = parseCellRef(c.getAttribute("r"));
      const expanded = shiftFormulaRefs(masterFormula, cCoords.col - mCoords.col, cCoords.row - mCoords.row);
      while (cf.firstChild) cf.removeChild(cf.firstChild);
      cf.appendChild(wsDoc.createTextNode(expanded));
    }
    cf.removeAttribute("t");
    cf.removeAttribute("si");
    cf.removeAttribute("ref");
  }
}

function updateWorksheetDimension(wsDoc: any, sheetData: any): void {
  let minCol = Infinity;
  let minRow = Infinity;
  let maxCol = 0;
  let maxRow = 0;
  for (const rowEl of directChildren(sheetData, "row")) {
    for (const c of directChildren(rowEl, "c")) {
      const ref = c.getAttribute("r");
      if (!ref) continue;
      const { col, row } = parseCellRef(ref);
      if (col < minCol) minCol = col;
      if (row < minRow) minRow = row;
      if (col > maxCol) maxCol = col;
      if (row > maxRow) maxRow = row;
    }
  }
  const refStr = maxRow === 0 ? "A1" : `${formatCellRef(minCol, minRow)}:${formatCellRef(maxCol, maxRow)}`;
  const root = wsDoc.documentElement;
  let dim = firstChild(root, "dimension");
  if (!dim) {
    dim = wsDoc.createElementNS(SS_NS, "dimension");
    const sheetPr = firstChild(root, "sheetPr");
    if (sheetPr && sheetPr.nextSibling) root.insertBefore(dim, sheetPr.nextSibling);
    else if (root.firstChild) root.insertBefore(dim, root.firstChild);
    else root.appendChild(dim);
  }
  dim.setAttribute("ref", refStr);
}

function writeCellValue(
  wsDoc: any,
  sheetData: any,
  cellEl: any,
  value: string | number | boolean | null,
  sharedStrings: SharedStringsTable,
  styles: StylesTable,
  date1904: boolean,
  dateFormat?: string,
): { formulaTouched: boolean } {
  detachSharedFormulaIfNeeded(wsDoc, sheetData, cellEl);
  const wasFormula = firstChild(cellEl, "f") !== null;

  if (value === null) {
    clearCellChildren(cellEl);
    cellEl.removeAttribute("t");
    return { formulaTouched: wasFormula };
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`Invalid numeric cell value: ${value}`);
    clearCellChildren(cellEl);
    cellEl.removeAttribute("t");
    const v = wsDoc.createElementNS(SS_NS, "v");
    v.appendChild(wsDoc.createTextNode(String(value)));
    cellEl.appendChild(v);
    return { formulaTouched: wasFormula };
  }

  if (typeof value === "boolean") {
    clearCellChildren(cellEl);
    cellEl.setAttribute("t", "b");
    const v = wsDoc.createElementNS(SS_NS, "v");
    v.appendChild(wsDoc.createTextNode(value ? "1" : "0"));
    cellEl.appendChild(v);
    return { formulaTouched: wasFormula };
  }

  // String: check ISO date first.
  const iso = parseIsoDateToExcelSerial(value, date1904);
  if (iso) {
    clearCellChildren(cellEl);
    cellEl.removeAttribute("t");
    const v = wsDoc.createElementNS(SS_NS, "v");
    v.appendChild(wsDoc.createTextNode(String(iso.serial)));
    cellEl.appendChild(v);
    const fmt = dateFormat ?? (iso.hasTime ? "yyyy-mm-dd hh:mm:ss" : "yyyy-mm-dd");
    const curS = cellEl.hasAttribute("s") ? parseInt(cellEl.getAttribute("s"), 10) : null;
    const newS = styles.getOrCreateStyleIndex(Number.isFinite(curS) ? curS : null, fmt);
    cellEl.setAttribute("s", String(newS));
    return { formulaTouched: wasFormula };
  }

  // Preserve inlineStr if the target cell already uses inlineStr; otherwise use sharedStrings.
  const existingType = cellEl.getAttribute("t");
  if (existingType === "inlineStr") {
    clearCellChildren(cellEl);
    cellEl.setAttribute("t", "inlineStr");
    const isEl = wsDoc.createElementNS(SS_NS, "is");
    const tEl = wsDoc.createElementNS(SS_NS, "t");
    setTextPreservingSpace(tEl, value);
    isEl.appendChild(tEl);
    cellEl.appendChild(isEl);
    return { formulaTouched: wasFormula };
  }

  const idx = sharedStrings.intern(value);
  clearCellChildren(cellEl);
  cellEl.setAttribute("t", "s");
  const v = wsDoc.createElementNS(SS_NS, "v");
  v.appendChild(wsDoc.createTextNode(String(idx)));
  cellEl.appendChild(v);
  return { formulaTouched: wasFormula };
}

function writeCellFormula(wsDoc: any, sheetData: any, cellEl: any, formula: string): void {
  detachSharedFormulaIfNeeded(wsDoc, sheetData, cellEl);
  const clean = formula.startsWith("=") ? formula.slice(1) : formula;
  if (!clean.trim()) throw new Error("Formula cannot be empty");
  clearCellChildren(cellEl);
  cellEl.removeAttribute("t");
  const f = wsDoc.createElementNS(SS_NS, "f");
  f.appendChild(wsDoc.createTextNode(clean));
  cellEl.appendChild(f);
}

function sanitizeNewSheetName(raw: string): string {
  const cleaned = raw.replace(/[\\/?*[\]:]/g, "-").replace(/^'+|'+$/g, "").trim();
  if (!cleaned) throw new Error(`Invalid sheet name: ${JSON.stringify(raw)}`);
  if (cleaned.length > 31) throw new Error(`Sheet name exceeds 31 characters: ${JSON.stringify(cleaned)}`);
  return cleaned;
}

function assertCellNotRichText(cellEl: any, sheetName: string, sharedStrings: SharedStringsTable): void {
  const t = cellEl.getAttribute("t");
  const ref = cellEl.getAttribute("r") ?? "";
  if (t === "s") {
    const v = firstChild(cellEl, "v");
    if (v) {
      const idx = parseInt((v.textContent ?? "").trim(), 10);
      if (Number.isFinite(idx) && sharedStrings.isRichText(idx)) {
        throw new Error(`Refused: cell ${ref} on sheet "${sheetName}" contains rich text formatting and cannot be safely overwritten.`);
      }
    }
  } else if (t === "inlineStr") {
    const isEl = firstChild(cellEl, "is");
    if (isEl && firstChild(isEl, "r") !== null) {
      throw new Error(`Refused: cell ${ref} on sheet "${sheetName}" contains rich text formatting and cannot be safely overwritten.`);
    }
  }
}

function assertSheetEditable(entry: SheetEntry, targetRange?: RangeCoords, insertingAtRow?: number): void {
  if (entry.hasChart) {
    throw new Error(`Refused: sheet "${entry.name}" contains a chart and cannot be safely edited.`);
  }
  if (entry.hasPivot) {
    throw new Error(`Refused: sheet "${entry.name}" contains a pivot table and cannot be safely edited.`);
  }
  if (entry.hasComments) {
    throw new Error(`Refused: sheet "${entry.name}" contains comments and cannot be safely edited.`);
  }
  if (entry.hasThreadedComments) {
    throw new Error(`Refused: sheet "${entry.name}" contains threaded comments and cannot be safely edited.`);
  }
  if (targetRange) {
    for (const dv of entry.dataValidations) {
      if (dv.ranges.some((r) => rangesOverlap(r, targetRange))) {
        throw new Error(`Refused: target range on sheet "${entry.name}" overlaps dataValidation (${dv.sqref}).`);
      }
    }
    for (const af of entry.arrayFormulaRanges) {
      if (rangesOverlap(af.range, targetRange)) {
        throw new Error(`Refused: target range on sheet "${entry.name}" overlaps array/dynamic-array formula (${af.ref}).`);
      }
    }
  }
  if (insertingAtRow !== undefined) {
    for (const dv of entry.dataValidations) {
      if (dv.ranges.some((r) => r.endRow > insertingAtRow)) {
        throw new Error(`Refused: add_rows on sheet "${entry.name}" would shift dataValidation (${dv.sqref}).`);
      }
    }
    for (const af of entry.arrayFormulaRanges) {
      if (af.range.endRow > insertingAtRow) {
        throw new Error(`Refused: add_rows on sheet "${entry.name}" would shift array/dynamic-array formula (${af.ref}).`);
      }
    }
  }
}

/** Compute the next available `<stem>.vN.xlsx` path in the same directory as `absIn`. */
export function nextXlsxVersionPath(absIn: string): string {
  const dir = dirname(absIn);
  const base = basename(absIn, extname(absIn));
  const m = /^(.*)\.v(\d+)$/i.exec(base);
  const stem = m ? m[1]! : base;
  let version = m ? parseInt(m[2]!, 10) + 1 : 2;
  for (;;) {
    const candidate = join(dir, `${stem}.v${version}.xlsx`);
    if (!existsSync(candidate)) return candidate;
    version++;
  }
}

export const editXlsx: Tool = {
  name: "edit_xlsx",
  description:
    "Edit an existing Excel (.xlsx) workbook by patching only targeted XML parts via jszip + @xmldom/xmldom while preserving themes, " +
    "charts, pivots, tables, conditional formatting, merged cells, and untouched sheets byte-for-byte. Saves to a new versioned file " +
    "(<stem>.v2.xlsx / next .vN.xlsx, or explicit distinct `out`). Refuses .xlsm/VBA macros, external links, and edits overlapping charts, pivots, or data validations.",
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
    path: z.string().describe("Input .xlsx path inside the working directory."),
    out: z.string().optional().describe("Optional distinct output .xlsx path. Defaults to <stem>.v2.xlsx / next .vN.xlsx."),
    operations: z.array(xlsxOpSchema).min(1).describe("Ordered list of edits to apply."),
  }),
  async run({ path, out, operations }, { cwd, reportArtifact }) {
    const absIn = await resolveSafeDocumentPath(cwd, path);
    await resolveSafePath(cwd, path);
    const st = await stat(absIn);
    if (!st.isFile()) throw new Error(`Not a regular file: ${path}`);
    const inExt = extname(absIn).toLowerCase();
    if (inExt === ".xlsm") throw new Error("Macro-enabled workbooks (.xlsm) are refused for security.");
    if (inExt !== ".xlsx") throw new Error(`Expected a .xlsx file, got: ${inExt || "(none)"}`);

    let absOut: string;
    if (out !== undefined) {
      if (isSensitivePath(out)) {
        throw new Error("This path may contain secrets and cannot be written.");
      }
      absOut = await resolveSafePath(cwd, out);
      if (isSensitivePath(absOut)) {
        throw new Error("This path may contain secrets and cannot be written.");
      }
      if (extname(absOut).toLowerCase() !== ".xlsx") {
        throw new Error(`Output path must end with .xlsx: ${out}`);
      }
      if (absOut === absIn) {
        throw new Error("out must not overwrite the input file; omit out to auto-version (.v2.xlsx) or specify a different path.");
      }
    } else {
      absOut = nextXlsxVersionPath(absIn);
    }

    const buf = await readFile(absIn);
    const { zip, entryNames } = await loadSafeOoxmlZip(buf, path);

    if (entryNames.some((n) => /^xl\/externalLinks\//i.test(n))) {
      throw new Error("Workbooks with external links (xl/externalLinks/*) are refused.");
    }

    const budget = { remaining: MAX_ZIP_UNCOMPRESSED_BYTES };
    const readPartText = async (partName: string): Promise<string> => {
      const entry = zip.files[partName];
      if (!entry || entry.dir) throw new Error(`Missing required OOXML part: ${partName}`);
      return (await readZipEntryCapped(entry, partName, budget)).toString("utf8");
    };

    const ctDoc = parseXmlStrict(await readPartText("[Content_Types].xml"), "[Content_Types].xml");
    let ctDirty = false;
    const wbDoc = parseXmlStrict(await readPartText("xl/workbook.xml"), "xl/workbook.xml");
    let wbDirty = false;
    const wbRelsDoc = parseXmlStrict(await readPartText("xl/_rels/workbook.xml.rels"), "xl/_rels/workbook.xml.rels");
    let wbRelsDirty = false;

    const wbPr = firstChild(wbDoc.documentElement, "workbookPr");
    const date1904 = wbPr ? wbPr.getAttribute("date1904") === "1" || wbPr.getAttribute("date1904") === "true" : false;

    let hasDynamicArrayMetadata = false;
    if (zip.files["xl/metadata.xml"] && !zip.files["xl/metadata.xml"].dir) {
      const metaText = await readPartText("xl/metadata.xml");
      if (/XLDAPR/i.test(metaText)) {
        hasDynamicArrayMetadata = true;
      }
    }

    const ssEntry = zip.files["xl/sharedStrings.xml"];
    const sharedStrings = new SharedStringsTable(
      ssEntry && !ssEntry.dir ? parseXmlStrict(await readPartText("xl/sharedStrings.xml"), "xl/sharedStrings.xml") : null,
      Boolean(ssEntry && !ssEntry.dir),
    );

    const stylesEntry = zip.files["xl/styles.xml"];
    const styles = new StylesTable(
      stylesEntry && !stylesEntry.dir ? parseXmlStrict(await readPartText("xl/styles.xml"), "xl/styles.xml") : null,
      Boolean(stylesEntry && !stylesEntry.dir),
    );

    const relTargetById = new Map<string, string>();
    for (const rel of directChildren(wbRelsDoc.documentElement, "Relationship")) {
      const id = rel.getAttribute("Id");
      const target = rel.getAttribute("Target");
      if (id && target) relTargetById.set(id, normalizeZipTarget("xl", target));
    }

    const sheetsByName = new Map<string, SheetEntry>();
    const sheetsEl = firstChild(wbDoc.documentElement, "sheets");
    if (!sheetsEl) throw new Error("Invalid xl/workbook.xml: missing <sheets>");

    for (const sEl of directChildren(sheetsEl, "sheet")) {
      const name = sEl.getAttribute("name") ?? "";
      const sheetId = parseInt(sEl.getAttribute("sheetId") ?? "0", 10);
      const rId = sEl.getAttributeNS(R_NS, "id") || sEl.getAttribute("r:id") || "";
      const partPath = relTargetById.get(rId);
      if (!partPath) throw new Error(`Missing relationship ${rId} for sheet "${name}"`);
      const wsDoc = parseXmlStrict(await readPartText(partPath), partPath);

      let hasChart = false;
      let hasPivot = false;
      let hasComments = false;
      let hasThreadedComments = false;
      const tablePaths: string[] = [];
      const wsRelsPath = `${dirname(partPath).replace(/\\/g, "/")}/_rels/${basename(partPath)}.rels`;
      const wsRelsEntry = zip.files[wsRelsPath];
      if (wsRelsEntry && !wsRelsEntry.dir) {
        const wsRelsDoc = parseXmlStrict(await readPartText(wsRelsPath), wsRelsPath);
        for (const rel of directChildren(wsRelsDoc.documentElement, "Relationship")) {
          const type = rel.getAttribute("Type") ?? "";
          const target = normalizeZipTarget(dirname(partPath).replace(/\\/g, "/"), rel.getAttribute("Target") ?? "");
          if (/pivotTable/i.test(type) || /pivotTables\//i.test(target)) hasPivot = true;
          if (/chart/i.test(type) || /charts\//i.test(target)) hasChart = true;
          if (/\/threadedComment$/i.test(type) || /threadedComments\//i.test(target)) hasThreadedComments = true;
          else if (/\/comments$/i.test(type) || /(?:^|\/)comments\d*\.xml$/i.test(target)) hasComments = true;
          if (/\/table$/i.test(type) || /tables\/table\d+\.xml$/i.test(target)) {
            if (zip.files[target] && !zip.files[target].dir) tablePaths.push(target);
          }
          if (/drawing/i.test(type) && zip.files[target] && !zip.files[target].dir) {
            const drRelsPath = `${dirname(target).replace(/\\/g, "/")}/_rels/${basename(target)}.rels`;
            if (zip.files[drRelsPath] && !zip.files[drRelsPath].dir) {
              const drRelsDoc = parseXmlStrict(await readPartText(drRelsPath), drRelsPath);
              for (const dRel of directChildren(drRelsDoc.documentElement, "Relationship")) {
                if (/chart/i.test(dRel.getAttribute("Type") ?? "") || /charts\//i.test(dRel.getAttribute("Target") ?? "")) {
                  hasChart = true;
                }
              }
            }
          }
        }
      }

      const dataValidations: { sqref: string; ranges: RangeCoords[] }[] = [];
      const dvsEl = firstChild(wsDoc.documentElement, "dataValidations");
      if (dvsEl) {
        for (const dv of directChildren(dvsEl, "dataValidation")) {
          const sqref = (dv.getAttribute("sqref") ?? "").trim();
          if (sqref) {
            const ranges = sqref.split(/\s+/).map(parseRangeRef);
            dataValidations.push({ sqref, ranges });
          }
        }
      }

      const arrayFormulaRanges: { ref: string; range: RangeCoords }[] = [];
      const sheetDataEl = firstChild(wsDoc.documentElement, "sheetData");
      if (sheetDataEl) {
        for (const rowEl of directChildren(sheetDataEl, "row")) {
          for (const c of directChildren(rowEl, "c")) {
            const f = firstChild(c, "f");
            if (!f) continue;
            const fType = f.getAttribute("t");
            if (fType === "array" || (hasDynamicArrayMetadata && c.hasAttribute("cm"))) {
              const ref = (f.getAttribute("ref") || c.getAttribute("r") || "").trim();
              if (ref) {
                arrayFormulaRanges.push({ ref, range: parseRangeRef(ref) });
              }
            }
          }
        }
      }

      sheetsByName.set(name, {
        name,
        sheetId,
        rId,
        partPath,
        doc: wsDoc,
        dirty: false,
        hasChart,
        hasPivot,
        hasComments,
        hasThreadedComments,
        tablePaths,
        dataValidations,
        arrayFormulaRanges,
      });
    }

    const getSheet = (name: string): SheetEntry => {
      const s = sheetsByName.get(name);
      if (!s) throw new Error(`Sheet not found: ${JSON.stringify(name)} (available: ${[...sheetsByName.keys()].join(", ")})`);
      return s;
    };

    let formulasChanged = false;
    let sheetsChanged = false;

    for (const op of operations as XlsxEditOp[]) {
      if (op.op === "set_cell") {
        const entry = getSheet(op.sheet);
        const coords = parseCellRef(op.cell);
        assertSheetEditable(entry, { startCol: coords.col, startRow: coords.row, endCol: coords.col, endRow: coords.row });
        const sheetData = firstChild(entry.doc.documentElement, "sheetData");
        if (!sheetData) throw new Error(`Invalid worksheet ${entry.partPath}: missing <sheetData>`);
        const rowEl = getOrCreateRow(entry.doc, sheetData, coords.row);
        const cellEl = getOrCreateCell(entry.doc, rowEl, coords.col, coords.row);
        assertCellNotRichText(cellEl, entry.name, sharedStrings);
        const { formulaTouched } = writeCellValue(
          entry.doc,
          sheetData,
          cellEl,
          op.value,
          sharedStrings,
          styles,
          date1904,
          op.dateFormat,
        );
        if (formulaTouched) formulasChanged = true;
        updateWorksheetDimension(entry.doc, sheetData);
        entry.dirty = true;
      } else if (op.op === "set_formula") {
        const entry = getSheet(op.sheet);
        const coords = parseCellRef(op.cell);
        assertSheetEditable(entry, { startCol: coords.col, startRow: coords.row, endCol: coords.col, endRow: coords.row });
        const sheetData = firstChild(entry.doc.documentElement, "sheetData");
        if (!sheetData) throw new Error(`Invalid worksheet ${entry.partPath}: missing <sheetData>`);
        const rowEl = getOrCreateRow(entry.doc, sheetData, coords.row);
        const cellEl = getOrCreateCell(entry.doc, rowEl, coords.col, coords.row);
        assertCellNotRichText(cellEl, entry.name, sharedStrings);
        writeCellFormula(entry.doc, sheetData, cellEl, op.formula);
        formulasChanged = true;
        updateWorksheetDimension(entry.doc, sheetData);
        entry.dirty = true;
      } else if (op.op === "add_rows") {
        const entry = getSheet(op.sheet);
        const sheetData = firstChild(entry.doc.documentElement, "sheetData");
        if (!sheetData) throw new Error(`Invalid worksheet ${entry.partPath}: missing <sheetData>`);
        const existingRows = directChildren(sheetData, "row");
        const maxRow = existingRows.reduce((m, r) => Math.max(m, parseInt(r.getAttribute("r") ?? "0", 10)), 0);
        const afterRow = op.afterRow ?? maxRow;
        assertSheetEditable(entry, undefined, afterRow);
        const delta = op.rows.length;

        if (afterRow < maxRow) {
          // Detach any shared formulas whose cells span across or sit below afterRow before shifting.
          for (const rowEl of existingRows) {
            const rn = parseInt(rowEl.getAttribute("r") ?? "0", 10);
            if (rn > afterRow) {
              for (const c of directChildren(rowEl, "c")) {
                detachSharedFormulaIfNeeded(entry.doc, sheetData, c);
              }
            }
          }
          for (const rowEl of existingRows) {
            const rn = parseInt(rowEl.getAttribute("r") ?? "0", 10);
            if (rn > afterRow) {
              const newRn = rn + delta;
              rowEl.setAttribute("r", String(newRn));
              for (const c of directChildren(rowEl, "c")) {
                const oldRef = c.getAttribute("r");
                if (oldRef) {
                  const cc = parseCellRef(oldRef);
                  c.setAttribute("r", formatCellRef(cc.col, newRn));
                }
              }
            }
          }
        }

        // Shift formulas on the edited sheet (both above and below afterRow) that reference rows > afterRow.
        for (const rowEl of directChildren(sheetData, "row")) {
          const rn = parseInt(rowEl.getAttribute("r") ?? "0", 10);
          for (const c of directChildren(rowEl, "c")) {
            const f = firstChild(c, "f");
            if (!f) continue;
            const fText = f.textContent ?? "";
            if (!fText.trim()) continue;
            const shifted = shiftFormulaRefsForSheet(fText, entry.name, entry.name, 0, delta, afterRow + 1, false);
            if (shifted !== fText || rn > afterRow + delta) {
              detachSharedFormulaIfNeeded(entry.doc, sheetData, c);
              const updatedF = firstChild(c, "f");
              if (updatedF && (updatedF.textContent ?? "").trim()) {
                const curText = updatedF.textContent ?? "";
                const curShifted = shiftFormulaRefsForSheet(curText, entry.name, entry.name, 0, delta, afterRow + 1, false);
                if (curShifted !== curText) {
                  while (updatedF.firstChild) updatedF.removeChild(updatedF.firstChild);
                  updatedF.appendChild(entry.doc.createTextNode(curShifted));
                }
                for (const v of directChildren(c, "v")) c.removeChild(v);
                formulasChanged = true;
              }
            }
          }
        }

        // Shift cross-sheet formulas on all other sheets referencing `entry.name`.
        for (const other of sheetsByName.values()) {
          if (other.name === entry.name) continue;
          const otherSheetData = firstChild(other.doc.documentElement, "sheetData");
          if (!otherSheetData) continue;
          for (const rowEl of directChildren(otherSheetData, "row")) {
            for (const c of directChildren(rowEl, "c")) {
              const f = firstChild(c, "f");
              if (!f) continue;
              const fText = f.textContent ?? "";
              if (!fText.trim()) continue;
              const testShifted = shiftFormulaRefsForSheet(fText, other.name, entry.name, 0, delta, afterRow + 1, false);
              if (testShifted !== fText) {
                detachSharedFormulaIfNeeded(other.doc, otherSheetData, c);
                const updatedF = firstChild(c, "f");
                if (updatedF && (updatedF.textContent ?? "").trim()) {
                  const curText = updatedF.textContent ?? "";
                  const curShifted = shiftFormulaRefsForSheet(curText, other.name, entry.name, 0, delta, afterRow + 1, false);
                  if (curShifted !== curText) {
                    while (updatedF.firstChild) updatedF.removeChild(updatedF.firstChild);
                    updatedF.appendChild(other.doc.createTextNode(curShifted));
                    for (const v of directChildren(c, "v")) c.removeChild(v);
                    other.dirty = true;
                    formulasChanged = true;
                  }
                }
              }
            }
          }
        }

        // Shift merged cells
        const mergeCellsEl = firstChild(entry.doc.documentElement, "mergeCells");
        if (mergeCellsEl) {
          for (const mc of directChildren(mergeCellsEl, "mergeCell")) {
            const ref = mc.getAttribute("ref");
            if (!ref) continue;
            const shiftedRef = shiftRangeToken(ref, afterRow, delta);
            if (shiftedRef !== ref) mc.setAttribute("ref", shiftedRef);
          }
        }

        // Shift sheet autoFilter
        const autoFilterEl = firstChild(entry.doc.documentElement, "autoFilter");
        if (autoFilterEl) {
          const afRef = autoFilterEl.getAttribute("ref");
          if (afRef) {
            const shiftedAf = shiftRangeToken(afRef, afterRow, delta);
            if (shiftedAf !== afRef) autoFilterEl.setAttribute("ref", shiftedAf);
          }
        }

        // Shift conditionalFormatting sqref and cfRule formulas
        for (const cfEl of directChildren(entry.doc.documentElement, "conditionalFormatting")) {
          const sqref = cfEl.getAttribute("sqref");
          if (sqref) {
            const shiftedSqref = shiftSqref(sqref, afterRow, delta);
            if (shiftedSqref !== sqref) cfEl.setAttribute("sqref", shiftedSqref);
          }
          for (const rule of directChildren(cfEl, "cfRule")) {
            for (const fEl of directChildren(rule, "formula")) {
              const fText = fEl.textContent ?? "";
              if (!fText.trim()) continue;
              const shiftedF = shiftFormulaRefsForSheet(fText, entry.name, entry.name, 0, delta, afterRow + 1, false);
              if (shiftedF !== fText) {
                while (fEl.firstChild) fEl.removeChild(fEl.firstChild);
                fEl.appendChild(entry.doc.createTextNode(shiftedF));
              }
            }
          }
        }

        // Shift hyperlinks ref and internal location
        const hyperlinksEl = firstChild(entry.doc.documentElement, "hyperlinks");
        if (hyperlinksEl) {
          for (const hl of directChildren(hyperlinksEl, "hyperlink")) {
            const ref = hl.getAttribute("ref");
            if (ref) {
              const shiftedRef = shiftRangeToken(ref, afterRow, delta);
              if (shiftedRef !== ref) hl.setAttribute("ref", shiftedRef);
            }
            const loc = hl.getAttribute("location");
            if (loc) {
              const shiftedLoc = shiftFormulaRefsForSheet(loc, entry.name, entry.name, 0, delta, afterRow + 1, false);
              if (shiftedLoc !== loc) hl.setAttribute("location", shiftedLoc);
            }
          }
        }

        // Shift table refs and table autoFilter in xl/tables/table*.xml
        for (const tablePath of entry.tablePaths) {
          const tableDoc = parseXmlStrict(await readPartText(tablePath), tablePath);
          const tableRoot = tableDoc.documentElement;
          let tableDirty = false;
          const tRef = tableRoot.getAttribute("ref");
          if (tRef) {
            const shiftedTRef = shiftRangeToken(tRef, afterRow, delta);
            if (shiftedTRef !== tRef) {
              tableRoot.setAttribute("ref", shiftedTRef);
              tableDirty = true;
            }
          }
          const tAf = firstChild(tableRoot, "autoFilter");
          if (tAf) {
            const tAfRef = tAf.getAttribute("ref");
            if (tAfRef) {
              const shiftedTAf = shiftRangeToken(tAfRef, afterRow, delta);
              if (shiftedTAf !== tAfRef) {
                tAf.setAttribute("ref", shiftedTAf);
                tableDirty = true;
              }
            }
          }
          if (tableDirty) {
            zip.file(tablePath, serializeXml(tableDoc));
          }
        }

        // Shift definedNames (including _xlnm.Print_Area) in xl/workbook.xml
        const definedNamesEl = firstChild(wbDoc.documentElement, "definedNames");
        if (definedNamesEl) {
          const sheetOrderNames = directChildren(sheetsEl, "sheet").map((s) => s.getAttribute("name") ?? "");
          for (const dn of directChildren(definedNamesEl, "definedName")) {
            const dnText = dn.textContent ?? "";
            if (!dnText.trim()) continue;
            const localIdAttr = dn.getAttribute("localSheetId");
            const localSheetName =
              localIdAttr !== null && localIdAttr !== "" ? (sheetOrderNames[parseInt(localIdAttr, 10)] ?? "") : "";
            const shiftedDn = shiftFormulaRefsForSheet(dnText, localSheetName, entry.name, 0, delta, afterRow + 1, false);
            if (shiftedDn !== dnText) {
              while (dn.firstChild) dn.removeChild(dn.firstChild);
              dn.appendChild(wbDoc.createTextNode(shiftedDn));
              wbDirty = true;
            }
          }
        }

        for (let rIdx = 0; rIdx < op.rows.length; rIdx++) {
          const targetRow = afterRow + 1 + rIdx;
          const rowEl = getOrCreateRow(entry.doc, sheetData, targetRow);
          const rowVals = op.rows[rIdx]!;
          for (let cIdx = 0; cIdx < rowVals.length; cIdx++) {
            const val = rowVals[cIdx]!;
            if (val === null) continue;
            const cellEl = getOrCreateCell(entry.doc, rowEl, cIdx + 1, targetRow);
            if (typeof val === "string" && val.startsWith("=") && val.length > 1) {
              writeCellFormula(entry.doc, sheetData, cellEl, val);
              formulasChanged = true;
            } else {
              writeCellValue(entry.doc, sheetData, cellEl, val, sharedStrings, styles, date1904);
            }
          }
        }
        updateWorksheetDimension(entry.doc, sheetData);
        entry.dirty = true;
      } else if (op.op === "add_sheet") {
        const cleanName = sanitizeNewSheetName(op.name);
        for (const existing of sheetsByName.keys()) {
          if (existing.toLowerCase() === cleanName.toLowerCase()) {
            throw new Error(`Sheet already exists: ${JSON.stringify(cleanName)}`);
          }
        }
        let maxSheetId = 0;
        for (const s of sheetsByName.values()) {
          if (s.sheetId > maxSheetId) maxSheetId = s.sheetId;
        }
        const newSheetId = maxSheetId + 1;
        let fileNum = sheetsByName.size + 1;
        while (zip.files[`xl/worksheets/sheet${fileNum}.xml`]) fileNum++;
        const newPartPath = `xl/worksheets/sheet${fileNum}.xml`;

        const wsDoc = parseXmlStrict(
          `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="${SS_NS}" xmlns:r="${R_NS}">
  <dimension ref="A1"/>
  <sheetViews><sheetView workbookViewId="0"/></sheetViews>
  <sheetFormatPr defaultRowHeight="15"/>
  <sheetData/>
</worksheet>`,
          newPartPath,
        );
        const sheetData = firstChild(wsDoc.documentElement, "sheetData")!;
        if (op.rows && op.rows.length > 0) {
          for (let rIdx = 0; rIdx < op.rows.length; rIdx++) {
            const rowNum = rIdx + 1;
            const rowEl = getOrCreateRow(wsDoc, sheetData, rowNum);
            const rowVals = op.rows[rIdx]!;
            for (let cIdx = 0; cIdx < rowVals.length; cIdx++) {
              const val = rowVals[cIdx]!;
              if (val === null) continue;
              const cellEl = getOrCreateCell(wsDoc, rowEl, cIdx + 1, rowNum);
              if (typeof val === "string" && val.startsWith("=") && val.length > 1) {
                writeCellFormula(wsDoc, sheetData, cellEl, val);
                formulasChanged = true;
              } else {
                writeCellValue(wsDoc, sheetData, cellEl, val, sharedStrings, styles, date1904);
              }
            }
          }
          updateWorksheetDimension(wsDoc, sheetData);
        }

        const rel = ensureRelationship(
          wbRelsDoc,
          "http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet",
          `worksheets/sheet${fileNum}.xml`,
        );
        wbRelsDirty = wbRelsDirty || rel.added;

        const sheetEl = wbDoc.createElementNS(SS_NS, "sheet");
        sheetEl.setAttribute("name", cleanName);
        sheetEl.setAttribute("sheetId", String(newSheetId));
        sheetEl.setAttributeNS(R_NS, "r:id", rel.id);
        sheetsEl.appendChild(sheetEl);
        wbDirty = true;

        if (ensureContentTypeOverride(ctDoc, `/${newPartPath}`, "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml")) {
          ctDirty = true;
        }

        sheetsByName.set(cleanName, {
          name: cleanName,
          sheetId: newSheetId,
          rId: rel.id,
          partPath: newPartPath,
          doc: wsDoc,
          dirty: true,
          hasChart: false,
          hasPivot: false,
          hasComments: false,
          hasThreadedComments: false,
          tablePaths: [],
          dataValidations: [],
          arrayFormulaRanges: [],
        });
        sheetsChanged = true;
      } else if (op.op === "set_number_format") {
        const entry = getSheet(op.sheet);
        const range = parseRangeRef(op.range);
        assertSheetEditable(entry, range);
        const sheetData = firstChild(entry.doc.documentElement, "sheetData");
        if (!sheetData) throw new Error(`Invalid worksheet ${entry.partPath}: missing <sheetData>`);
        for (let r = range.startRow; r <= range.endRow; r++) {
          const rowEl = getOrCreateRow(entry.doc, sheetData, r);
          for (let c = range.startCol; c <= range.endCol; c++) {
            const cellEl = getOrCreateCell(entry.doc, rowEl, c, r);
            const curS = cellEl.hasAttribute("s") ? parseInt(cellEl.getAttribute("s"), 10) : null;
            const newS = styles.getOrCreateStyleIndex(Number.isFinite(curS) ? curS : null, op.format);
            cellEl.setAttribute("s", String(newS));
          }
        }
        updateWorksheetDimension(entry.doc, sheetData);
        entry.dirty = true;
      }
    }

    if (sharedStrings.dirty) {
      zip.file("xl/sharedStrings.xml", serializeXml(sharedStrings.doc));
      if (!sharedStrings.existed) {
        if (ensureContentTypeOverride(ctDoc, "/xl/sharedStrings.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml")) {
          ctDirty = true;
        }
        const rel = ensureRelationship(
          wbRelsDoc,
          "http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings",
          "sharedStrings.xml",
        );
        wbRelsDirty = wbRelsDirty || rel.added;
      }
    }

    if (styles.dirty) {
      zip.file("xl/styles.xml", serializeXml(styles.doc));
      if (!styles.existed) {
        if (ensureContentTypeOverride(ctDoc, "/xl/styles.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml")) {
          ctDirty = true;
        }
        const rel = ensureRelationship(
          wbRelsDoc,
          "http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles",
          "styles.xml",
        );
        wbRelsDirty = wbRelsDirty || rel.added;
      }
    }

    if (formulasChanged || sheetsChanged) {
      if (zip.files["xl/calcChain.xml"]) {
        zip.remove("xl/calcChain.xml");
      }
      if (removeContentTypeOverride(ctDoc, "/xl/calcChain.xml")) ctDirty = true;
      if (removeRelationshipsByTarget(wbRelsDoc, (t) => /(?:^|\/)calcChain\.xml$/i.test(t))) wbRelsDirty = true;

      let calcPr = firstChild(wbDoc.documentElement, "calcPr");
      if (!calcPr) {
        calcPr = wbDoc.createElementNS(SS_NS, "calcPr");
        const extLst = firstChild(wbDoc.documentElement, "extLst");
        if (extLst) wbDoc.documentElement.insertBefore(calcPr, extLst);
        else wbDoc.documentElement.appendChild(calcPr);
      }
      calcPr.setAttribute("fullCalcOnLoad", "1");
      wbDirty = true;
    }

    for (const s of sheetsByName.values()) {
      if (s.dirty) zip.file(s.partPath, serializeXml(s.doc));
    }
    if (wbDirty) zip.file("xl/workbook.xml", serializeXml(wbDoc));
    if (wbRelsDirty) zip.file("xl/_rels/workbook.xml.rels", serializeXml(wbRelsDoc));
    if (ctDirty) zip.file("[Content_Types].xml", serializeXml(ctDoc));

    // Inspect the modified workbook for uncached formula cells (formula <f> without cached <v>).
    const uncachedFormulas: string[] = [];
    for (const s of sheetsByName.values()) {
      const sheetData = firstChild(s.doc.documentElement, "sheetData");
      if (!sheetData) continue;
      for (const rowEl of directChildren(sheetData, "row")) {
        for (const c of directChildren(rowEl, "c")) {
          const f = firstChild(c, "f");
          if (!f) continue;
          const v = firstChild(c, "v");
          const hasCached = v !== null && (v.textContent ?? "").trim().length > 0;
          if (!hasCached) {
            const ref = c.getAttribute("r");
            if (ref) uncachedFormulas.push(`${s.name}!${ref}`);
          }
        }
      }
    }

    const outBuf: Buffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    await mkdir(dirname(absOut), { recursive: true });
    await writeFile(absOut, outBuf, { flag: "wx" });

    const relOut = relative(realpathSync.native(cwd), absOut).split(sep).join("/");
    reportArtifact?.(relOut);
    const recalcNote = formulasChanged
      ? ' (fullCalcOnLoad="1" set; calcChain cleared for Excel/LibreOffice recalculation)'
      : "";
    const result: Record<string, unknown> = {
      ok: true,
      input: path,
      output: relOut,
      operationsApplied: operations.length,
      fullCalcOnLoad: formulasChanged || sheetsChanged,
      summary: `Edited ${path} -> ${relOut} (${operations.length} operation(s) applied)${recalcNote}`,
      uncachedFormulas,
    };
    if (uncachedFormulas.length > 0) {
      result.warning = "Do not quote computed numbers from uncachedFormulas until recalculated in Excel or LibreOffice.";
    }
    return JSON.stringify(result, null, 2);
  },
};

export const _internal = {
  createRequire,
};
