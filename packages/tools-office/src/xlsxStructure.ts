import { z } from "zod";
import { readFile, stat } from "node:fs/promises";
import { extname, posix } from "node:path";
import type { Tool } from "@coatcard/core";
import { redactSecrets } from "@coatcard/tools-fs";
import { resolveSafeDocumentPath, wrapUntrustedDocument } from "./util.js";
import {
  MAX_ZIP_UNCOMPRESSED_BYTES,
  loadSafeOoxmlZip,
  parseXmlStrict,
  readZipEntryCapped,
} from "./validate.js";

const R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

export interface XlsxSheetInfo {
  name: string;
  sheetId: number;
  rId: string;
  target: string;
  state: "visible" | "hidden" | "veryHidden";
  usedRange: string | null;
}

export interface XlsxTableInfo {
  name: string;
  ref: string;
  sheet: string;
  columns: string[];
}

export interface XlsxNamedRangeInfo {
  name: string;
  formula: string;
  localSheetId?: number;
  sheet?: string;
}

export interface XlsxFormulaInfo {
  sheet: string;
  cell: string;
  formula: string;
  value?: string;
  shared?: {
    si?: number;
    ref?: string;
  };
}

export interface XlsxMergedCellInfo {
  sheet: string;
  ref: string;
}

export interface XlsxPartRef {
  sheet: string | null;
  target: string;
}

export interface XlsxStructure {
  format: "xlsx";
  sheets: XlsxSheetInfo[];
  tables: XlsxTableInfo[];
  namedRanges: XlsxNamedRangeInfo[];
  formulas: XlsxFormulaInfo[];
  mergedCells: XlsxMergedCellInfo[];
  charts: XlsxPartRef[];
  pivots: XlsxPartRef[];
}

/** Resolve an OOXML relationship target relative to the owning part path. */
export function resolveOoxmlTarget(basePart: string, target: string): string {
  const clean = target.replace(/\\/g, "/");
  if (clean.startsWith("/")) {
    return posix.normalize(clean.slice(1));
  }
  const dir = posix.dirname(basePart);
  return posix.normalize(dir === "." ? clean : posix.join(dir, clean));
}

/** Compute the `.rels` path for a given OOXML part path. */
export function relsPathForPart(partPath: string): string {
  const dir = posix.dirname(partPath);
  const base = posix.basename(partPath);
  return dir === "." ? `_rels/${base}.rels` : `${dir}/_rels/${base}.rels`;
}

function directChildrenByLocalName(parent: any, localName: string): any[] {
  const out: any[] = [];
  for (let n = parent?.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 1 && n.localName === localName) out.push(n);
  }
  return out;
}

function firstDirectChild(parent: any, localName: string): any | null {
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

function colToNum(col: string): number {
  let n = 0;
  for (let i = 0; i < col.length; i++) {
    n = n * 26 + (col.charCodeAt(i) - 64);
  }
  return n;
}

function numToCol(n: number): string {
  let s = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function parseCellRef(ref: string): { col: number; row: number } | null {
  const m = /^([A-Za-z]+)(\d+)$/.exec(ref.trim());
  if (!m) return null;
  return { col: colToNum(m[1].toUpperCase()), row: Number(m[2]) };
}

function parseRelationships(xml: string, partName: string): Map<string, { id: string; type: string; target: string; external: boolean }> {
  const doc = parseXmlStrict(xml, partName);
  const map = new Map<string, { id: string; type: string; target: string; external: boolean }>();
  for (const rel of elementsByLocalName(doc.documentElement, "Relationship")) {
    const id = rel.getAttribute("Id") ?? "";
    const type = rel.getAttribute("Type") ?? "";
    const target = rel.getAttribute("Target") ?? "";
    const external = (rel.getAttribute("TargetMode") ?? "").toLowerCase() === "external";
    if (id) map.set(id, { id, type, target, external });
  }
  return map;
}

async function readXmlPart(
  zip: any,
  partPath: string,
  budget: { remaining: number },
): Promise<any | null> {
  const entry = zip.files[partPath];
  if (!entry || entry.dir) return null;
  const buf = await readZipEntryCapped(entry, partPath, budget);
  return parseXmlStrict(buf.toString("utf8"), partPath);
}

/** Extract structured metadata from an `.xlsx` buffer using strict XML parsing and zip-bomb caps. */
export async function extractXlsxStructure(buf: Buffer, displayPath: string): Promise<XlsxStructure> {
  const { zip, entryNames } = await loadSafeOoxmlZip(buf, displayPath);
  const budget = { remaining: MAX_ZIP_UNCOMPRESSED_BYTES };

  // Resolve workbook path from _rels/.rels if present, defaulting to xl/workbook.xml.
  let workbookPath = "xl/workbook.xml";
  const rootRelsEntry = zip.files["_rels/.rels"];
  if (rootRelsEntry && !rootRelsEntry.dir) {
    const rootRelsXml = (await readZipEntryCapped(rootRelsEntry, "_rels/.rels", budget)).toString("utf8");
    const rootRels = parseRelationships(rootRelsXml, "_rels/.rels");
    for (const rel of rootRels.values()) {
      if (!rel.external && rel.type.endsWith("/officeDocument")) {
        workbookPath = resolveOoxmlTarget("", rel.target);
        break;
      }
    }
  }

  const wbDoc = await readXmlPart(zip, workbookPath, budget);
  if (!wbDoc) {
    throw new Error(`Missing required OOXML part: ${workbookPath}`);
  }

  const wbRelsPath = relsPathForPart(workbookPath);
  const wbRelsEntry = zip.files[wbRelsPath];
  const wbRels =
    wbRelsEntry && !wbRelsEntry.dir
      ? parseRelationships((await readZipEntryCapped(wbRelsEntry, wbRelsPath, budget)).toString("utf8"), wbRelsPath)
      : new Map<string, { id: string; type: string; target: string; external: boolean }>();

  const sheets: XlsxSheetInfo[] = [];
  const tables: XlsxTableInfo[] = [];
  const namedRanges: XlsxNamedRangeInfo[] = [];
  const formulas: XlsxFormulaInfo[] = [];
  const mergedCells: XlsxMergedCellInfo[] = [];
  const charts: XlsxPartRef[] = [];
  const pivots: XlsxPartRef[] = [];
  const seenCharts = new Set<string>();
  const seenPivots = new Set<string>();

  const sheetsContainer = firstDirectChild(wbDoc.documentElement, "sheets");
  const sheetEls = sheetsContainer ? directChildrenByLocalName(sheetsContainer, "sheet") : [];

  for (const sEl of sheetEls) {
    const name = sEl.getAttribute("name") ?? "";
    const sheetId = Number(sEl.getAttribute("sheetId") ?? "0");
    const rId = sEl.getAttributeNS(R_NS, "id") || sEl.getAttribute("r:id") || "";
    const rawState = sEl.getAttribute("state");
    const state: "visible" | "hidden" | "veryHidden" =
      rawState === "hidden" || rawState === "veryHidden" ? rawState : "visible";

    const rel = wbRels.get(rId);
    const target = rel && !rel.external ? resolveOoxmlTarget(workbookPath, rel.target) : "";

    let usedRange: string | null = null;

    if (target) {
      const wsDoc = await readXmlPart(zip, target, budget);
      if (wsDoc) {
        const root = wsDoc.documentElement;
        const dimEl = firstDirectChild(root, "dimension");
        const dimRef = dimEl?.getAttribute("ref");
        if (dimRef && dimRef.trim()) {
          usedRange = dimRef.trim();
        }

        let minCol = Infinity;
        let maxCol = 0;
        let minRow = Infinity;
        let maxRow = 0;

        const sheetData = firstDirectChild(root, "sheetData");
        if (sheetData) {
          for (const rowEl of directChildrenByLocalName(sheetData, "row")) {
            for (const cEl of directChildrenByLocalName(rowEl, "c")) {
              const cellRef = cEl.getAttribute("r") ?? "";
              if (!usedRange && cellRef) {
                const parsed = parseCellRef(cellRef);
                if (parsed) {
                  if (parsed.col < minCol) minCol = parsed.col;
                  if (parsed.col > maxCol) maxCol = parsed.col;
                  if (parsed.row < minRow) minRow = parsed.row;
                  if (parsed.row > maxRow) maxRow = parsed.row;
                }
              }

              const fEl = firstDirectChild(cEl, "f");
              if (fEl) {
                const formula = fEl.textContent ?? "";
                const fType = fEl.getAttribute("t");
                const siAttr = fEl.getAttribute("si");
                const refAttr = fEl.getAttribute("ref");
                const vEl = firstDirectChild(cEl, "v");
                const vText = vEl?.textContent;

                const entry: XlsxFormulaInfo = {
                  sheet: name,
                  cell: cellRef,
                  formula,
                };
                if (vText != null && vText !== "") {
                  entry.value = vText;
                }
                if (fType === "shared" || (siAttr != null && siAttr !== "")) {
                  entry.shared = {
                    ...(siAttr != null && siAttr !== "" ? { si: Number(siAttr) } : {}),
                    ...(refAttr ? { ref: refAttr } : {}),
                  };
                }
                formulas.push(entry);
              }
            }
          }
        }

        if (!usedRange && minCol !== Infinity) {
          const start = `${numToCol(minCol)}${minRow}`;
          const end = `${numToCol(maxCol)}${maxRow}`;
          usedRange = start === end ? start : `${start}:${end}`;
        }

        const mergeCellsEl = firstDirectChild(root, "mergeCells");
        if (mergeCellsEl) {
          for (const mcEl of directChildrenByLocalName(mergeCellsEl, "mergeCell")) {
            const ref = mcEl.getAttribute("ref");
            if (ref) mergedCells.push({ sheet: name, ref });
          }
        }

        // Inspect worksheet relationships for tables, pivotTables, and drawings -> charts.
        const wsRelsPath = relsPathForPart(target);
        const wsRelsEntry = zip.files[wsRelsPath];
        if (wsRelsEntry && !wsRelsEntry.dir) {
          const wsRels = parseRelationships(
            (await readZipEntryCapped(wsRelsEntry, wsRelsPath, budget)).toString("utf8"),
            wsRelsPath,
          );
          for (const wsRel of wsRels.values()) {
            if (wsRel.external) continue;
            const partTarget = resolveOoxmlTarget(target, wsRel.target);

            if (wsRel.type.endsWith("/table") || /\/tables\/table[^/]*\.xml$/i.test(partTarget)) {
              const tblDoc = await readXmlPart(zip, partTarget, budget);
              if (tblDoc) {
                const tRoot = tblDoc.documentElement;
                const tName = tRoot.getAttribute("name") || tRoot.getAttribute("displayName") || "";
                const tRef = tRoot.getAttribute("ref") ?? "";
                const colsContainer = firstDirectChild(tRoot, "tableColumns");
                const columns = colsContainer
                  ? directChildrenByLocalName(colsContainer, "tableColumn")
                      .map((col) => col.getAttribute("name") ?? "")
                      .filter(Boolean)
                  : [];
                tables.push({ name: tName, ref: tRef, sheet: name, columns });
              }
            } else if (wsRel.type.endsWith("/pivotTable") || /\/pivotTables\/pivotTable[^/]*\.xml$/i.test(partTarget)) {
              seenPivots.add(partTarget);
              pivots.push({ sheet: name, target: partTarget });
            } else if (wsRel.type.endsWith("/chart") || /\/charts\/chart[^/]*\.xml$/i.test(partTarget)) {
              seenCharts.add(partTarget);
              charts.push({ sheet: name, target: partTarget });
            } else if (wsRel.type.endsWith("/drawing") || /\/drawings\/drawing[^/]*\.xml$/i.test(partTarget)) {
              const drawRelsPath = relsPathForPart(partTarget);
              const drawRelsEntry = zip.files[drawRelsPath];
              if (drawRelsEntry && !drawRelsEntry.dir) {
                const drawRels = parseRelationships(
                  (await readZipEntryCapped(drawRelsEntry, drawRelsPath, budget)).toString("utf8"),
                  drawRelsPath,
                );
                for (const dRel of drawRels.values()) {
                  if (dRel.external) continue;
                  const chartTarget = resolveOoxmlTarget(partTarget, dRel.target);
                  if (dRel.type.endsWith("/chart") || /\/charts\/chart[^/]*\.xml$/i.test(chartTarget)) {
                    seenCharts.add(chartTarget);
                    charts.push({ sheet: name, target: chartTarget });
                  }
                }
              }
            }
          }
        }
      }
    }

    sheets.push({ name, sheetId, rId, target, state, usedRange });
  }

  // Include any unlinked chart or pivotTable parts present in the archive for inventory completeness.
  for (const entryName of entryNames) {
    if (/^xl\/charts\/chart[^/]*\.xml$/i.test(entryName) && !seenCharts.has(entryName)) {
      charts.push({ sheet: null, target: entryName });
    } else if (/^xl\/pivotTables\/pivotTable[^/]*\.xml$/i.test(entryName) && !seenPivots.has(entryName)) {
      pivots.push({ sheet: null, target: entryName });
    }
  }

  // Extract definedNames (named ranges).
  const definedNamesEl = firstDirectChild(wbDoc.documentElement, "definedNames");
  if (definedNamesEl) {
    for (const dnEl of directChildrenByLocalName(definedNamesEl, "definedName")) {
      const dnName = dnEl.getAttribute("name") ?? "";
      const formula = (dnEl.textContent ?? "").trim();
      const localAttr = dnEl.getAttribute("localSheetId");
      const entry: XlsxNamedRangeInfo = { name: dnName, formula };
      if (localAttr != null && localAttr !== "") {
        const idx = Number(localAttr);
        if (!Number.isNaN(idx)) {
          entry.localSheetId = idx;
          if (sheets[idx]) entry.sheet = sheets[idx].name;
        }
      }
      namedRanges.push(entry);
    }
  }

  return {
    format: "xlsx",
    sheets,
    tables,
    namedRanges,
    formulas,
    mergedCells,
    charts,
    pivots,
  };
}

export const readStructure: Tool = {
  name: "read_structure",
  description:
    "Inspect the internal structure of an .xlsx workbook (sheets, used ranges, tables, named ranges, formulas, merged cells, charts, and pivot tables) without modifying it.",
  risk: "read",
  autoApproveInAutoEdit: true,
  undoable: false,
  untrusted: true,
  touches: (args) => (typeof args?.path === "string" ? [args.path] : []),
  schema: z.object({
    path: z.string().describe("Path to the .xlsx file inside the working directory."),
  }),
  async run({ path }, ctx) {
    const abs = await resolveSafeDocumentPath(ctx.cwd, path);
    const st = await stat(abs);
    if (!st.isFile()) {
      throw new Error(`Not a regular file: ${path}`);
    }
    const ext = extname(abs).toLowerCase();
    if (ext === ".xlsm") {
      throw new Error(`Macro-enabled documents (${ext}) are refused for security.`);
    }
    if (ext !== ".xlsx") {
      throw new Error(`Unsupported file type for read_structure: ${ext || "(none)"} (supported: .xlsx)`);
    }

    const buf = await readFile(abs);
    const structure = await extractXlsxStructure(buf, path);
    ctx.markUntrusted?.("document");
    const json = redactSecrets(JSON.stringify(structure, null, 2));
    return wrapUntrustedDocument(path, json);
  },
};
