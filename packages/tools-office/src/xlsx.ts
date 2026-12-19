import { z } from "zod";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import ExcelJS from "exceljs";
import type { Tool } from "@coatcard/core";
import { inside } from "./util.js";
import { resolveDocTheme, stripHexHash } from "./theme.js";

const thin = { style: "thin" as const, color: { argb: "FFBFBFBF" } };

function sheetName(raw: string, used: Set<string>): string {
  let n = raw.replace(/[\\/?*[\]:]/g, "-").replace(/^'+|'+$/g, "").trim().slice(0, 31) || "Sheet";
  let i = 2;
  const base = n;
  while (used.has(n.toLowerCase())) n = `${base.slice(0, 31 - String(i).length - 1)}_${i++}`;
  used.add(n.toLowerCase());
  return n;
}

const literalCellSchema = z.object({ text: z.string() }).strict();
const cellSchema = z.union([z.string(), z.number(), z.null(), literalCellSchema]);
type InputCell = z.infer<typeof cellSchema>;

const cellLen = (v: unknown): number => {
  if (v == null) return 0;
  if (typeof v === "object" && "formula" in (v as any)) return 10;
  const value = typeof v === "object" && "text" in v ? v.text : v;
  const s = typeof value === "number" ? value.toLocaleString("en-US", { maximumFractionDigits: 4 }) : String(value);
  let start = 0, best = 0;
  for (let i = s.indexOf("\n"); i >= 0; i = s.indexOf("\n", start)) {
    best = Math.max(best, i - start);
    start = i + 1;
  }
  return Math.max(best, s.length - start);
};

export function measureXlsxColumns(rows: ReadonlyArray<ReadonlyArray<InputCell>>): number[] {
  const maxima: number[] = [];
  for (const row of rows) {
    for (let col = 0; col < row.length; col++) {
      maxima[col] = Math.max(maxima[col] ?? 0, cellLen(row[col]));
    }
  }
  return maxima;
}

export const createXlsx: Tool = {
  name: "create_xlsx",
  description:
    "Create an Excel (.xlsx) workbook. Each sheet: name, rows (array of rows; cell = string | number | null). " +
    "Strings starting with \"=\" become formulas (e.g. \"=SUM(B2:B10)\"; recalculated when opened). Use a cell object {text: \"=literal\"} to store exact text without evaluating it. Pass numbers as numbers so they sort/sum. " +
    "Set header:true when row 1 holds column names: it is styled, frozen, and gets filter buttons. " +
    "Optional per sheet: formats (one Excel number format per column, '' to skip, e.g. [\"\", \"#,##0.00\", \"0.0%\", \"yyyy-mm-dd\"]), " +
    "columnWidths (characters per column; default auto-fit). Date-like strings are not converted; use formats only for numbers.",
  risk: "write",
  schema: z.object({
    path: z.string().describe("Output .xlsx path inside the working directory."),
    sheets: z.array(z.object({
      name: z.string().describe("Sheet name (max 31 chars; invalid characters are replaced)."),
      rows: z.array(z.array(cellSchema)),
      header: z.boolean().optional().describe("First row is a header: bold white-on-dark, frozen, filterable."),
      formats: z.array(z.string()).optional().describe("Number format per column index, applied to data rows."),
      columnWidths: z.array(z.number()).optional().describe("Column widths in characters; overrides auto-fit."),
    })).min(1),
  }),
  async run({ path, sheets }, { cwd }) {
    const abs = inside(cwd, path);
    const docTheme = await resolveDocTheme(cwd);
    const headerFill = stripHexHash(docTheme.colors.primary);
    const wb = new ExcelJS.Workbook();
    wb.creator = "Coatcard";
    wb.calcProperties = { fullCalcOnLoad: true } as any;
    const used = new Set<string>();
    for (const s of sheets) {
      const ws = wb.addWorksheet(sheetName(s.name, used));
      const widths = measureXlsxColumns(s.rows);
      const ncols = widths.length;
      s.rows.forEach((row: InputCell[], i: number) => {
        const r = ws.addRow(row.map((v) => v !== null && typeof v === "object" ? v.text :
          typeof v === "string" && v.startsWith("=") && v.length > 1 ? { formula: v.slice(1) } : v));
        const isHeader = i === 0 && s.header;
        r.eachCell({ includeEmpty: false }, (cell, col) => {
          if (isHeader) {
            cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
            cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF" + headerFill } };
            cell.alignment = { vertical: "middle", horizontal: "left", wrapText: true };
          } else {
            const fmt = s.formats?.[col - 1];
            if (fmt) cell.numFmt = fmt;
            if (typeof cell.value === "string") cell.alignment = { vertical: "top", wrapText: true };
          }
          cell.border = { top: thin, bottom: thin, left: thin, right: thin };
        });
        if (isHeader) r.height = 22;
      });
      for (let c = 1; c <= ncols; c++) {
        const w = s.columnWidths?.[c - 1];
        const max = widths[c - 1] ?? 0;
        ws.getColumn(c).width = w ?? Math.min(60, Math.max(8, max + 2));
      }
      if (s.header && s.rows.length) {
        ws.views = [{ state: "frozen", ySplit: 1 }];
        if (ncols) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ncols } };
      }
    }
    await mkdir(dirname(abs), { recursive: true });
    await wb.xlsx.writeFile(abs);
    return `Wrote ${sheets.length} sheet(s) to ${path}`;
  },
};
