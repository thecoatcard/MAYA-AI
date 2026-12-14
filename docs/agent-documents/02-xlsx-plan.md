# Phase 3: XLSX Tools & Built-In `xlsx` Skill Plan

> **Design Alignment**: Follows [01-design.md](./01-design.md) with **no deviations** (pure-JS `jszip` + `@xmldom/xmldom` part-level patching, `exceljs` for new workbooks only, `coatcard-doc-theme/1` on creation only, `.vN.xlsx` versioning, SHA-256 untouched-part preservation, and LibreOffice-optional recalc warning).

---

## 1. `read_structure` (XLSX)

Extend `read_structure` in `packages/tools-office/src/read.ts` (via `jszip` + `@xmldom/xmldom` + `loadSafeOoxmlZip`) to return a `<untrusted_document>`-wrapped JSON outline for `.xlsx`:
- **Sheets**: name, `sheetId`, `rId`, target XML path (`xl/worksheets/sheetN.xml`), state (`visible` / `hidden` / `veryHidden`), and **used range** (`<dimension ref="..."/>` or computed min/max cell refs).
- **Tables & Named Ranges**: ListObjects (`xl/tables/table*.xml` name, `ref`, header/totals row) and `definedNames` (name, formula/ref, localSheetId).
- **Formulas**: list of formula cells (`sheet`, `cell`, `formula`, cached `<v>` if present, shared formula `si`/`ref` metadata).
- **Merged Cells**: `<mergeCell ref="..."/>` ranges per sheet.
- **Charts & Pivots (Read-Only Inventory)**: list chart parts (`xl/charts/chart*.xml`) and pivot table parts (`xl/pivotTables/pivotTable*.xml` / `pivotCache*`) per sheet so the model sees them without editing them.

---

## 2. `edit_xlsx` (Direct OOXML Patching)

Implement `packages/tools-office/src/xlsxEdit.ts` using **`jszip` + `@xmldom/xmldom` only — never `exceljs`** (preserving styles, charts, pivots, drawings, themes, and untouched parts).

### 2.1 Core XML & OOXML Semantics
- **Untouched-Part Preservation**: Only targeted parts (`xl/worksheets/sheetN.xml`, `xl/sharedStrings.xml`, `xl/styles.xml` when adding formats, `xl/workbook.xml`, `xl/_rels/workbook.xml.rels`, `[Content_Types].xml`, `xl/calcChain.xml`) are re-serialized. All other ZIP entries (`theme1.xml`, `charts/*`, `pivotTables/*`, `drawings/*`, `media/*`, untouched sheets) remain **SHA-256 byte-identical**.
- **Shared Strings vs. Inline Strings**:
  - Reading/updating cells supports both `t="s"` (index into `xl/sharedStrings.xml`) and `t="inlineStr"` (`<is><t>...</t></is>`).
  - Writes append new unique strings to `xl/sharedStrings.xml` (updating `count` and `uniqueCount`, creating `sharedStrings.xml` + `[Content_Types].xml` + `workbook.xml.rels` entry if absent) or write `t="inlineStr"` when `sharedStrings` is not used.
- **Shared Formulas**: When editing a cell that participates in a shared formula (`<f t="shared" si="k" ref="...">`), either materialize the target cell as an independent formula or split/update the shared group cleanly without corrupting sibling cells.
- **Date Serials & Number Formats**:
  - Support numeric Excel date serials (1900 date system, respecting `date1904` if set on `workbookPr`) and ISO date strings converted to serials when paired with a date `numFmt`.
  - `set_number_format` reuses an existing `cellXfs` `<xf>` in `xl/styles.xml` if `(numFmtId, font, fill, border, alignment)` matches, or appends a new `<numFmt>` (custom ID ≥ 164 or built-in ID) + `<xf>` entry without altering existing `cellXfs` indices.
- **`calcChain.xml` & `fullCalcOnLoad`**:
  - Whenever any formula is added, modified, or invalidated (e.g., `set_formula`, `add_rows` shifting references, or `set_cell` overwriting a formula cell), **remove `xl/calcChain.xml`** (and its `[Content_Types].xml` Override + `workbook.xml.rels` Relationship) or update it so Excel never hits a corrupt/stale `calcChain` on open.
  - Set `<calcPr fullCalcOnLoad="1"/>` in `xl/workbook.xml` whenever formulas are touched, and return the standard §9.2/§9.3 warning when `soffice` is not available to populate cached `<v>` values.

### 2.2 Operations
- `set_cell`: `{ sheet, cell, value }` (`string | number | boolean | null`) — sets value, preserves existing cell `s` (style) index, clears `<f>` if overwriting a formula.
- `set_formula`: `{ sheet, cell, formula }` — writes `<f>` (stripping leading `=`), clears stale `<v>`, preserves style, updates `calcChain` + `fullCalcOnLoad="1"`.
- `add_rows`: `{ sheet, afterRow?, rows }` — inserts/appends `<row>` elements, shifts subsequent row `r` attributes, cell `ref`s, and `<mergeCell>` / `dimension` refs if inserting mid-sheet.
- `add_sheet`: `{ name, rows? }` — creates `xl/worksheets/sheetN.xml`, registers `<sheet>` in `xl/workbook.xml`, relationship in `xl/_rels/workbook.xml.rels`, and Override in `[Content_Types].xml`.
- `set_number_format`: `{ sheet, range, format }` — applies `numFmt` to a cell or `A1:B10` range via `xl/styles.xml`.

### 2.3 Safety, Refusals & Versioning
- **Refusals**: Reject `.xlsm` and any archive containing `vbaProject.bin`, zip bombs (`> 100:1` ratio, `> 50 MB`, `> 2,000` entries), XXE (`<!DOCTYPE` / `<!ENTITY`), and symlink escapes (`resolveSafePath`).
- **Warnings / Scope Guards**: Refuse or warn explicitly before modifying ranges overlapping **charts**, **pivot tables**, **external links** (`xl/externalLinks/*`), or **data validations** (`<dataValidations>`) if an op would break them (never silently corrupt).
- **Versioning**: Default output `<dir>/<stem>.v<N>.xlsx` (auto-incrementing `v2`, `v3`, ...); overwrite source only when `out === path`. Register outputs in `.coatcard/artifacts.json`.

---

## 3. `validate_document` (XLSX)

Extend `validateOoxmlFile` in `packages/tools-office/src/validate.ts` with XLSX-specific semantic checks (in addition to ZIP, required parts, and strict XML well-formedness):
1. **Well-formed XML** across all `.xml` and `.rels` parts (already active).
2. **Missing Sheet References in Formulas**: Parse `<f>` text in all worksheets (and `definedNames`) for cross-sheet references (`SheetName!A1` / `'Sheet Name'!A1:B2`) and error if the referenced sheet does not exist in `xl/workbook.xml`.
3. **`#REF!` Errors**: Scan `<f>` formula strings and `<v>` cached error values (`t="e"`) for `#REF!` and report exact `sheet!cell` locations.
4. **Unresolved `calcChain.xml`**: If `xl/calcChain.xml` exists, verify every `<c r="..." i="sheetId"/>` references an existing `sheetId` in `xl/workbook.xml` and a cell that still contains an `<f>` formula in that sheet.

---

## 4. Theme, Built-In `xlsx` Skill & Fixture Tests

- **`coatcard-doc-theme/1`**: Applied **only** to newly created workbooks in `create_xlsx` (`packages/tools-office/src/xlsx.ts`, already wired via `resolveDocTheme`). `edit_xlsx` **never** modifies `xl/theme/theme1.xml` unless `applyTheme` is explicitly requested.
- **Built-In `xlsx` Skill**: Add `builtin/skills/xlsx/SKILL.md` (with `LICENSE.txt` and `ATTRIBUTION.md` per §3.2), guiding the model to use `read_document` / `read_structure` → `edit_xlsx` → `validate_document` (max-3-round verify loop), never Python/openpyxl scripts, and surfacing the `fullCalcOnLoad` / LibreOffice recalc note.
- **Excel Fixture Tests** (`packages/tools-office/src/xlsxEdit.test.ts` + `validate.test.ts`):
  - **Synthetic & Programmatic Fixtures (run in Vitest)**: multi-sheet workbooks with shared strings, inline strings, shared formulas, date serials, custom `numFmt`, merged cells, `calcChain.xml`, `#REF!`, missing-sheet formulas, `.xlsm` / `vbaProject.bin` refusal, `.vN.xlsx` versioning, and **SHA-256 byte-equality** assertions for all untouched ZIP entries (`theme1.xml`, `styles.xml` when unchanged, untouched sheets, mock `charts/chart1.xml`, `pivotTables/pivotTable1.xml`).
  - **Real-Excel Fixtures (Cannot Be Generated Without Excel)**: Binary `.xlsx` fixtures authored by desktop Microsoft Excel (containing genuine Excel-generated PivotCaches, complex DrawingML charts, and Excel-native external links) **cannot be synthesized without Microsoft Excel**; tests will include synthetic OOXML chart/pivot/externalLink ZIP entries for preservation/refusal coverage and document where real-Excel-authored fixtures should be dropped into `tests/fixtures/` when available.
