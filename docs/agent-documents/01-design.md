# Phase 1 Design: Built-in Office Skills, Typed Editing Tools, Theme System & Visual Preview

> **Scope**: Design specification for CoatcardAi (`Maya AI`) Phase 1 Office & PDF capabilities.  
> **Grounded in**: `CoatcardAi/` source code and [00-repo-analysis.md](./00-repo-analysis.md).

---

## 1. Architecture Diagram

```mermaid
flowchart LR
  subgraph Surfaces["User Surfaces"]
    Desktop["apps/desktop (Electron 45 + React 19)"]
    CLI["apps/cli/src/main.ts (Node ESM)"]
  end

  subgraph Core["packages/core"]
    Agent["Agent.send() Loop"]
    SkillMgr["SkillManager (builtin + user + project)"]
    Perms["Permissions & RuleStore"]
    Prompt["buildSystemPrompt() + UNTRUSTED_NOTICE"]
  end

  subgraph Office["packages/tools-office (Pure-JS Typed Tools)"]
    Read["read_document / read_structure"]
    Create["create_docx / xlsx / pptx / pdf / merge_pdf"]
    Edit["edit_docx / edit_xlsx / edit_pptx / edit_pdf"]
    Theme["Theme Resolver (theme.json + Presets)"]
    Val["validate_document (OOXML/PDF + Zip/XXE)"]
    Render["render_preview (PDF.js + @napi-rs/canvas)"]
  end

  subgraph External["Optional Host Binary"]
    LO["LibreOffice (soffice) — optional, user-installed"]
  end

  subgraph UI["apps/desktop Preview"]
    Sidecar["sidecar/artifactOps.ts (artifacts.preview)"]
    Panel["PreviewPanel.tsx (Page PNGs / Markdown / Table)"]
  end

  Desktop --> Agent
  CLI --> Agent
  Agent <--> SkillMgr
  Agent --> Perms --> Office
  Prompt --> Agent
  Edit --> Theme
  Edit --> Val
  Render --> PDFjs["pdfjs-dist + @napi-rs/canvas"]
  Render -. "if installed" .-> LO
  LO -. "Office -> PDF -> PNGs + formula recalc" .-> Render
  Sidecar --> Render
  Sidecar --> Panel
```

---

## 2. Real Architectural Choices (Options, Recommendation, Cost & Effort)

### 2.1 PDF-to-PNG Rendering (Node/CLI vs. Electron)

| Option | How It Works | Pros | Cons | Cost & Effort |
| :--- | :--- | :--- | :--- | :--- |
| **A. `pdfjs-dist` + `@napi-rs/canvas`** *(Recommended)* | Renders PDF pages to PNG buffers in Node using `pdfjs-dist` (`6.5.438`, already installed) and `@napi-rs/canvas` (prebuilt N-API binary). | Works identically in `apps/cli`, `apps/desktop/sidecar`, and Vitest; zero Electron window overhead; no Chromium GPU flakiness. | Adds one native N-API dependency (`@napi-rs/canvas`, ~15 MB prebuilt win32-x64). | **Low** (~1–2 days; `$0` license, MIT). |
| **B. Electron Hidden `BrowserWindow` Only** | Uses Chromium's built-in PDFium/printToPDF in `apps/desktop/electron/main.mjs`. | Zero extra npm native deps in desktop. | **Fails in `apps/cli`** and Vitest; requires IPC round-trips from sidecar to Electron main process; slower per-page capture. | **Medium** (~3–4 days + CLI gap). |

**Recommendation**: **Option A (`pdfjs-dist` + `@napi-rs/canvas`)** for unified desktop, sidecar, and CLI rendering.

### 2.2 Optional LibreOffice Detection & Download UX vs. Pure-JS-Only Fallback

| Option | How It Works | Pros | Cons | Cost & Effort |
| :--- | :--- | :--- | :--- | :--- |
| **A. Pure-JS Core + Optional Detected LibreOffice** *(Recommended)* | Auto-detect `soffice.exe` on `PATH` / standard Windows install dirs (`Program Files\LibreOffice\program\soffice.exe`). If present, use for Office→PDF/PNG rendering and formula recalculation; if absent, use pure-JS fallback + explicit warning. Provide a verified official download link (`libreoffice.org`) in UI/CLI when user wants high-fidelity visual QA. | Keeps NSIS installer lean (no ~300 MB bundle); works offline out-of-the-box for creation/editing; unlocks full visual verification when user installs LibreOffice. | Without LibreOffice, Office layout/overflow/formula values cannot be pixel-verified (mitigated by explicit user warning in §9). | **Low–Medium** (~2 days). |
| **B. Pure-JS-Only (No LibreOffice Integration)** | Never invoke `soffice`; rely strictly on `docx`/`exceljs`/`pptxgenjs`/`pdf-lib`. | Zero external binary handling. | Users who *have* LibreOffice get no visual preview or formula recalculation; no path to high-fidelity DOCX/PPTX/XLSX page PNGs. | **Low** (~0.5 days, but caps quality). |

**Recommendation**: **Option A** — pure-JS always works; detected `soffice` upgrades rendering & formula recalculation; never auto-download or bundle binaries silently.

### 2.3 OOXML XML Parser / Patcher

| Option | How It Works | Pros | Cons | Cost & Effort |
| :--- | :--- | :--- | :--- | :--- |
| **A. `@xmldom/xmldom` + `jszip`** *(Recommended)* | Parse target XML parts (`word/document.xml`, `ppt/slides/slideN.xml`, `xl/worksheets/sheetN.xml`) into DOM trees, mutate nodes in-place, serialize back, and repackage with `jszip`. | Preserves XML namespaces, attribute order, unknown tags, comments, and untouched ZIP entries (`styles.xml`, `theme1.xml`, charts, media, rels) byte-for-byte. | DOM API is slightly more verbose than JSON objects; requires explicit XXE/entity-expansion disabling. | **Medium** (~3–4 days across formats). |
| **B. `fast-xml-parser` + `jszip`** | Convert XML to JS objects, mutate, rebuild XML. | Concise JS object manipulation. | Lossy round-trip on mixed-content runs (`<w:r>`, `<a:r>`), namespace prefixes, and element ordering; high risk of corrupting complex OOXML parts. | **Medium** (high bug risk on round-trip). |

**Recommendation**: **Option A (`@xmldom/xmldom` + `jszip`)** for lossless OOXML part-level patching.

### 2.4 Office Preview in `PreviewPanel.tsx`

| Option | How It Works | Pros | Cons | Cost & Effort |
| :--- | :--- | :--- | :--- | :--- |
| **A. Rendered Page PNGs (via `render_preview`) + Structured Markdown/Table Fallback** *(Recommended)* | `artifactOps.ts` returns `{ kind: "pages", pages: dataUrl[], source: "pdfjs" \| "libreoffice", warning? }` for PDFs (always) and Office files (when LibreOffice is available), or `{ kind: "document", markdown, warning }` pure-JS fallback (structured Markdown/tables) when LibreOffice is absent. | Visual page-by-page preview for PDFs and LibreOffice-rendered Office docs; clean readable preview even without LibreOffice; reuses existing `PreviewPanel.tsx` toolbar & `ExternalIcon` Open button. | Multi-page IPC payload must stay under `24 MiB` `MAX_LINE` (paginate/cap at e.g. 10 pages per request or lazy page fetch). | **Medium** (~3 days). |
| **B. HTML/Table-Only Conversion (`mammoth` / `exceljs`)** | Convert DOCX/XLSX to HTML/tables in `PreviewPanel.tsx`. | No image rendering needed. | Cannot preview PDFs visually; loses PPTX slide layout, themes, and charts. | **Low–Medium** (~2 days, poor fidelity). |

**Recommendation**: **Option A** — page PNGs when renderable (PDF always, Office with LibreOffice) + structured Markdown/table fallback with explicit fidelity notice when LibreOffice is absent.

---

## 3. Layer A — Built-in Skills (`agentskills.io`)

### 3.1 Adding `"builtin"` `SkillSource` to `packages/core/src/skills.ts`

Currently `packages/core/src/skills.ts:28` defines:
```ts
export type SkillSource = "project" | "project-claude" | "user" | "user-claude";
```
and `skillRoots()` (`packages/core/src/skills.ts:202-211`) scans 4 roots.

**Design changes**:
1. Extend `SkillSource` to `"project" | "project-claude" | "user" | "user-claude" | "builtin"` and `SkillInfo.scope` to `"project" | "user" | "builtin"`.
2. Add `builtinDir?: string` to `ScanOptions` (defaulting to the packaged `skills/` directory inside `@coatcard/tools-office` or `apps/desktop` resources).
3. Append `{ source: "builtin", dir: builtinDir, scope: "builtin", allowLinks: false }` **last** in `skillRoots()`. This establishes the strict precedence order:
   `project > project-claude > user > user-claude > builtin`.
   Because first-match-wins shadowing (`skills.ts:286-291`) is preserved, any user or project skill with the same name overrides the built-in skill.
4. Update `needsPin()` (`skills.ts:238-240`) so `s.source === "builtin"` returns `false` (auto-enabled without `sha256` pin in `TrustStore`), while still honoring `o.trust.isUserDisabled("skills", s.name)` (`skills.ts:298-301`) so users can disable any built-in skill.
   - **Override Pinning & Visibility**: Any `user`, `user-claude`, `project`, or `project-claude` skill that overrides a `builtin` skill **must** still be `sha256`-pinned (`needsPin() === true` — never inheriting the built-in skill's unpinned auto-enable) and **must** be visibly flagged in both the UI and the skill catalogue (e.g., `overridesBuiltin: true` / `[overrides builtin]` badge) so users are explicitly aware that a built-in skill is being shadowed.
5. Update `buildCatalogue()` sort rank (`skills.ts:321`): `project` (`0`) → `user` (`1`) → `builtin` (`2`), respecting the `40` entries / `4 KB` catalogue budget.

### 3.2 Adapting `anthropics/skills` (Apache 2.0)

Each adapted skill under `builtin/skills/<name>/` will include `SKILL.md` (compliant with `SKILL_LIMITS`: ≤ 64 KB, ≤ 500 lines, valid frontmatter), `LICENSE.txt` (Apache 2.0), and `ATTRIBUTION.md` recording the exact `anthropics/skills` commit hash (`<commit-sha>` pinned at import time) and modifications made.

| Upstream Skill | What Adapts to Pure-JS (`packages/tools-office`) | Upstream Python / Binary Dependencies | How Coatcard Handles / Defers |
| :--- | :--- | :--- | :--- |
| **`docx`** | Creation (`create_docx`), structured reading (`read_document` / `read_structure`), part-level XML editing (`edit_docx`), OOXML validation (`validate_document`), theme application. | `python-docx`, `soffice`, `pdftoppm`, `libreoffice` XML unpack/repack scripts. | Replace `python-docx` + unpack/repack scripts with `docx` + `jszip` + `@xmldom/xmldom` typed tools. Visual PNG inspection uses `soffice` if installed, else warns. Tracked changes/comments in complex DOCX deferred to v2. |
| **`xlsx`** | Multi-sheet creation (`create_xlsx`), reading formulas/values, part-level cell/formula/format patching (`edit_xlsx`), `fullCalcOnLoad: true`, `theme.json` styling. | `openpyxl`, `pandas`, `soffice` (`recalc.py` formula evaluation). | Replace `openpyxl` with `exceljs` + `jszip`/`@xmldom/xmldom` patching. **Formula recalculation**: if `soffice` is installed, run headless recalc; otherwise preserve formulas and warn user that cached values require Excel/LibreOffice open. |
| **`pptx`** | Slide creation (`create_pptx`), slide text/notes/chart/table editing (`edit_pptx`), 16:9 layout & overflow heuristics, `theme.json` palettes. | `python-pptx`, `soffice`, `pdftoppm`, `markitdown`. | Replace `python-pptx` with `pptxgenjs` + `jszip`/`@xmldom/xmldom` slide patching. Visual slide-to-PNG QA uses `soffice` + `pdfjs-dist`/`@napi-rs/canvas` when `soffice` is present; otherwise warns. |
| **`pdf`** | Creation (`create_pdf`), merging (`merge_pdf`), text/metadata/page extraction (`read_document` / `read_structure`), safe ops (`edit_pdf`: add text/stamp/pages, rotate, split, form fill, Unicode TTF), PDF-to-PNG (`render_preview`). | `pypdf`, `pdfplumber`, `reportlab`, `pdftoppm`, `qpdf`, `tesseract`. | Replace `pypdf`/`reportlab` with `pdf-lib` + `@pdf-lib/fontkit` + `pdfjs-dist` + `@napi-rs/canvas`. **OCR (`tesseract`) and true cryptographic/pixel redaction (`qpdf`/rasterize-scrub) are deferred**; overlay boxes emit an explicit non-redaction warning (§8). |
| **`theme-factory`** | Adapts cleanly into `list_themes` + built-in `theme.json` presets (10+ curated palettes & font pairings). | None (pure data/guidance). | 100% pure-JS JSON presets + `theme.json` schema. |
| **`skill-creator`** | Skill authoring guidance, frontmatter & `SKILL_LIMITS` validation rules, eval/test structure. | Python `quick_validate.py` / `package_skill.py`. | Rewrite validation guidance around Coatcard's `parseFrontmatter` / `parseSkillText` (`packages/core/src/skills.ts`) and `tools-agent` conventions; no Python scripts. |

---

## 4. Layer B — No Model-Written Code Execution in v1

In v1, **built-in Office skills never instruct the model to write or execute Python/Node scripts via `bash`** to manipulate documents:
- All document creation, inspection, editing, validation, theming, and preview rendering go through **typed, schema-validated tools in `packages/tools-office`**.
- Reasons grounded in the repo:
  1. `apps/desktop` bundles **no Python, LibreOffice, or Poppler** ([00-repo-analysis.md §2](./00-repo-analysis.md#L55-L58)), and `bash` runs directly on the host OS without a sandbox (§5).
  2. `python` and `node` are in `NEVER_PREFIX` (`packages/core/src/rules.ts`), and `skills.ts` never auto-runs `scripts/`, so script-based skills would cause constant permission prompts and host-OS risk.

---

## 5. Layer C — Libraries (Pinned Versions, Licenses & Maintenance)

All versions below match `CoatcardAi/packages/tools-office/package.json` and `pnpm-lock.yaml`, plus minimal additions:

| Package | Version | License | Status & Maintenance Assessment | Role |
| :--- | :--- | :--- | :--- | :--- |
| `docx` | `9.15.4` | MIT | Actively maintained. | Create `.docx` documents. |
| `mammoth` | `1.13.0` | BSD-2-Clause | Mature, stable. | `.docx` text/HTML extraction. |
| `exceljs` | `4.4.0` | MIT | **Low maintenance** (last npm publish Oct 2023). Risk: edge-case OOXML/chart/pivot preservation on full-workbook re-save. Mitigated by restricting `exceljs` to creating new `.xlsx` files only (unless tests prove a round trip is lossless) and using `jszip` + `@xmldom/xmldom` XML patching for all edits to existing `.xlsx` files. | Create new `.xlsx` & read cell/formula values. |
| `pptxgenjs` | `4.0.1` | MIT | Actively maintained. | Create `.pptx` decks. |
| `pdf-lib` | `1.17.1` | MIT | **Unmaintained** (last npm publish 2021). Risk: no built-in Unicode TTF shaping without `fontkit`, occasional modern PDF xref/compression quirks. Mitigated by pairing with `@pdf-lib/fontkit` and `pdfjs-dist` for reading/rendering. | Create, merge, and safe-edit `.pdf`. |
| `@pdf-lib/fontkit` *(new)* | `1.1.1` | MIT | Companion to `pdf-lib` (wraps `fontkit`). | Embed Unicode TTF fonts (fixes `?` replacement for CJK/emoji). |
| `pdfjs-dist` | `6.5.438` | Apache-2.0 | Actively maintained (Mozilla). | PDF text/structure extraction & page rendering. |
| `jszip` *(direct)* | `3.10.1` | MIT / GPLv3 | Stable (already transitive via `exceljs`; promote to direct dep). | OOXML ZIP read/patch/write + zip-bomb checks. |
| `@xmldom/xmldom` *(new)* | `0.9.x` | MIT | Actively maintained DOM Level 2/3 XML parser. | Lossless OOXML XML part parsing/patching. |
| `@napi-rs/canvas` *(new)* | `0.1.x` | MIT | Actively maintained, prebuilt N-API binaries (no node-gyp/Cairo). | Headless PDF-to-PNG rasterization in Node/CLI/sidecar. |
| `zod` | `4.6.7` | MIT | Actively maintained. | Tool & `theme.json` schema validation. |

*(Explicitly excluded: PyMuPDF / `fitz`, `python-docx`, `openpyxl`, `python-pptx`, `pypdf` — no Python runtime.)*

---

## 6. Layer D — Typed Tools in `packages/tools-office`

Currently, **none** of the 6 tools in `packages/tools-office/src/` set `autoApproveInAutoEdit`, `touches`, or `undoable` (`packages/core/src/types.ts:68,84`). All new and updated tools will declare these fields explicitly:

| Tool | `risk` | `autoApproveInAutoEdit` | `undoable` | `touches` | Summary of Behavior & Output |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `read_document` | `read` | `true` (via `read`) | `false` | `[path]` | Extracts structured Markdown/TSV/page-annotated text (`.docx`, `.xlsx`, `.pptx`, `.pdf`), wrapped in `<untrusted_document>` + `redactSecrets()` (§10). |
| `read_structure` *(new)* | `read` | `true` (via `read`) | `false` | `[path]` | Returns JSON structural outline: DOCX headings/tables/sections, XLSX sheet names/dimensions/formulas, PPTX slide titles/layouts/notes, PDF page count/dimensions/form fields (wrapped as untrusted). |
| `edit_docx` *(new)* | `write` | `true` (inside workspace) | `true` (new versioned file) | `[path, outPath]` | Part-level XML patches: replace/insert paragraph, update table cell, append section, apply theme. Saves to `<name>.v<N>.docx` or explicit `out` (never clobbers input by default). |
| `edit_xlsx` *(new)* | `write` | `true` (inside workspace) | `true` | `[path, outPath]` | Part-level XML patches: set cell values/formulas, add/rename sheet, update number formats/column widths. Preserves charts, styles, and untouched sheets; sets `fullCalcOnLoad: true`. |
| `edit_pptx` *(new)* | `write` | `true` (inside workspace) | `true` | `[path, outPath]` | Part-level XML patches: update slide title/body/notes, duplicate/reorder/delete slides, update table cells. Preserves master layouts, placeholders, and untouched slides. |
| `edit_pdf` *(new)* | `write` | `true` (inside workspace) | `true` | `[path, outPath]` | Safe ops via `pdf-lib` + `@pdf-lib/fontkit`: add text/header/footer/watermark, rotate/delete/reorder pages, fill AcroForm fields, embed Unicode TTF. Warns before any change that would invalidate a digital signature; emits non-redaction warning if opaque boxes are drawn. |
| `validate_document` *(new)* | `read` | `true` | `false` | `[path]` | Validates ZIP structure, compression ratio, XML well-formedness, required OOXML relationships/content-types, or PDF xref/header integrity. |
| `render_preview` *(new)* | `read` | `true` | `false` | `[path]` | Renders PDF pages to PNGs via `pdfjs-dist` + `@napi-rs/canvas` (under `.coatcard/previews/`), or Office→PDF→PNG if `soffice` is installed; returns page image paths + fidelity warning if `soffice` is absent. |
| `list_themes` *(new)* | `read` | `true` | `false` | `[]` | Lists built-in document `theme.json` presets + workspace `.coatcard/theme.json` (if present). |

---

## 7. Layer E — Standalone `theme.json` System

- **Decoupled from `coatcard-theme/1`**: Desktop UI themes (`apps/desktop/src/lib/theme/schema.ts`) strictly reject unknown keys and target dark/light app chrome. Document styling uses a **standalone** `coatcard-doc-theme/1` schema (`<cwd>/.coatcard/theme.json` or built-in presets), **not** synced with `coatcard-theme/1`.
- **Replaces Hardcoded `#1F3A5F`**: Removes `ACCENT = "1F3A5F"` (`docx.ts:12`), `HEADER_FILL = "1F3A5F"` (`xlsx.ts:8`), `hex(theme?.primary, "1F3A5F")` (`pptx.ts:126`), and `rgb(0.12, 0.23, 0.37)` (`pdf.ts:71`), defaulting instead to the `"executive-navy"` preset (`#1F3A5F` remains the default preset's primary so existing outputs don't regress, while any preset or workspace `theme.json` overrides it).
- **Schema (`coatcard-doc-theme/1`)**:
  ```json
  {
    "schema": "coatcard-doc-theme/1",
    "name": "executive-navy",
    "colors": {
      "primary": "#1F3A5F",
      "accent": "#2E86AB",
      "text": "#1E293B",
      "muted": "#64748B",
      "surface": "#F8FAFC",
      "border": "#CBD5E1",
      "chart": ["#1F3A5F", "#2E86AB", "#48A9A6", "#E4572E", "#F3A712", "#669BBC", "#8D99AE"]
    },
    "fonts": {
      "heading": "Calibri",
      "body": "Calibri",
      "mono": "Cascadia Code"
    }
  }
  ```
- **Adapters**:
  - **DOCX**: Maps `primary`/`accent`/`text`/`fonts` to heading colors, table header fills, borders, and run fonts.
  - **XLSX**: Maps `primary` to header fill, `surface` to zebra rows, `border` to thin cell borders, `fonts.body` to cell font.
  - **PPTX**: Maps directly to `pptxgenjs` slide master/chart palette (`colors.chart`).
  - **PDF**: Converts hex to `rgb()` for `pdf-lib` headings, rules, and tables; resolves TTF font paths when `@pdf-lib/fontkit` is used.
- **Preserving Existing File Themes on Edit**: `edit_docx`, `edit_xlsx`, and `edit_pptx` **never** overwrite an existing document's `theme1.xml` / `styles.xml` unless `applyTheme` is explicitly passed.

---

## 8. Layer F — OOXML & PDF Editing Behavior

- **Part-Level Patching via `jszip` + `@xmldom/xmldom`**:
  - Load the `.docx`/`.xlsx`/`.pptx` ZIP archive, parse **only** the targeted XML parts (e.g., `word/document.xml`, `ppt/slides/slide2.xml`, `xl/worksheets/sheet1.xml`, `xl/sharedStrings.xml`), mutate the DOM nodes, and write back only the modified entries.
  - **`exceljs` Creation-Only Rule**: `exceljs` is used for creating **new** `.xlsx` files only (unless round-trip tests prove a specific operation is lossless). All edits to **existing** `.xlsx` files must be performed by patching XML via `jszip` + `@xmldom/xmldom` so charts, pivot tables, styles, and untouched parts are preserved.
  - **Untouched parts** (`styles.xml`, `theme1.xml`, `charts/*.xml`, `pivotTables/*.xml`, `embeddings/*`, `media/*`, `slideLayouts/*`, `slideMasters/*`, comments, headers/footers) are copied verbatim as raw ZIP entries.
- **Versioned Output Path**:
  - All `edit_*` tools default to writing `<dir>/<stem>.v2.<ext>` (incrementing `.v3`, `.v4`, ... if `.v2` exists) unless an explicit `out` path is provided. Overwriting the source path in-place requires explicit `out === path`.
  - Newly created/edited files are registered in `.coatcard/artifacts.json` just like `create_*`.
- **PDF Safe Ops, Digital Signature & Non-Redaction Warnings**:
  - `edit_pdf` uses `pdf-lib` + `@pdf-lib/fontkit` for additive/structural ops (text overlays, watermarks, page rotation/reordering/deletion, AcroForm field filling).
  - **Digital Signature Invalidation Warning**: Before modifying a PDF that contains digital signatures (`/Sig` fields, `/ByteRange`, or `/DocMDP`), `edit_pdf` must detect the signature and warn the user (requiring explicit confirmation) before performing any change that would invalidate the digital signature.
  - **Non-Redaction Warning**: Drawing an opaque rectangle over existing PDF text does **not** remove underlying text streams. If `edit_pdf` draws filled rectangles or is asked to redact, it returns a prominent warning: `"Overlay shapes do not redact underlying PDF text; true redaction is not supported in v1."`

---

## 9. Layer G — Verify Loop & LibreOffice Fallback

### 9.1 Bounded Verify Loop (Max 3 Rounds)
After creating or editing a document, the built-in Office skills guide the agent through a **max-3-round** verify loop:
1. **Validate**: Call `validate_document` (ZIP/XML/OOXML/PDF structural integrity).
2. **Render**: Call `render_preview` to generate page PNGs (via `pdfjs-dist` + `@napi-rs/canvas` for PDF, or `soffice` → PDF → PNG for Office if LibreOffice is installed).
3. **Inspect & Fix**: Inspect rendered PNGs (for overlap, clipping, overflow) or structured output; apply targeted edits if issues are found (up to 3 iterations).

### 9.2 What Cannot Be Verified or Preserved Without LibreOffice
When `soffice` is **not** installed on the host:
1. **XLSX Formula Recalculation Values**: `exceljs` writes formulas (`=SUM(...)`) and sets `fullCalcOnLoad: true`, but **cannot evaluate formulas** to populate cached `<v>` results. Downstream readers inspecting cached values will see stale or empty values until opened in Excel/LibreOffice.
2. **Office-to-PDF / PNG Visual Fidelity**: DOCX, XLSX, and PPTX cannot be rasterized to page/slide PNGs in pure JS—layout overflow, text clipping, table wrapping, chart rendering, and Windows font-substitution fidelity cannot be visually verified.
3. **Exact Page Counts for DOCX/PPTX/XLSX**: Page breaks and total page counts depend on Word/Excel/PowerPoint's layout engine and installed system fonts.

### 9.3 Exact User-Facing Warning Message
Whenever `render_preview` or `PreviewPanel.tsx` operates on an Office document (`.docx`, `.xlsx`, `.pptx`) without LibreOffice detected, surface this exact banner/warning:
> **Visual preview and formula recalculation require LibreOffice (not detected).**  
> Showing extracted text/structure only. Layout, text overflow, font substitution, and Excel formula results cannot be verified in-app. Open the file in Microsoft Office or [install LibreOffice](https://www.libreoffice.org/download/download-libreoffice/) for full page previews.

---

## 10. Layer H — Security & Prompt-Injection Defense (Code-Grounded)

### 10.1 Current Gaps in Code
1. **Raw Untrusted Output in `read_document`**: `packages/tools-office/src/read.ts:63-79` returns raw extracted text from `.docx`/`.pdf`/`.xlsx`/`.pptx` with **no** `<untrusted_document>` wrapper, **no** defanging, and **no** `redactSecrets()` call (unlike `<untrusted_codebase>` in `packages/rag/src/tools.ts:29-31` and `<mcp-result trust="untrusted">` in `packages/mcp/src/result.ts:51`).
2. **Lexical-Only Path Check**: `packages/tools-office/src/util.ts:5-10` uses `inside()` (`resolve` + `relative`), which does **not** resolve symlinks (`resolveInside()`) or block sensitive files (`isSensitivePath()` in `packages/tools-fs/src/safety.ts:42-66`).
3. **`UNTRUSTED_NOTICE` Blind Spot**: `packages/core/src/prompt.ts:24` warns about `"email, GitHub, Notion, the web, MCP servers or skill files"` — it does **not** mention local documents or Office/PDF files.
4. **Permission Escalation Risk (`bash`)**: In `packages/core/src/permissions.ts:124-167`:
   - `allow-all` mode (`permissions.ts:151`) auto-approves **every** tool call (`by: "mode:allow-all"`), meaning a prompt injection hidden inside a `.docx`/`.pdf` (e.g., white-on-white text) could trigger `bash: curl ...` (`NET_CMDS` in `packages/tools-fs/src/classify.ts:217,588`) with **zero user prompt**.
   - `auto-edit` and `plan` modes (`permissions.ts:156`) auto-approve `bash` commands classified as `risk === "read"` (e.g., `type .env` or exfil via DNS/URL-encoded read-classified commands if misclassified).

### 10.2 Concrete Defenses
1. **Untrusted Framing & Redaction (Helpers Only)**: Wrap all `read_document` and `read_structure` outputs in `<untrusted_document path="..." type="...">...</untrusted_document>`, strip/defang control characters and zero-width/bidi overrides, and pass output through `redactSecrets()` (`packages/tools-fs/src/safety.ts:95-110`).
   - **Important**: `<untrusted_document>` tags and defanging are **helpers only, not the security boundary** — a determined prompt injection in document content can still attempt to hijack model behavior regardless of XML framing. The real security boundary is the mandatory taint-based permission gate below.
2. **Update `UNTRUSTED_NOTICE`** (`packages/core/src/prompt.ts:24`): Add `"local files, Office documents, or PDFs"` to the untrusted data list.
3. **Symlink & Sensitive Path Guards**: Replace `inside()` in `packages/tools-office/src/util.ts` with `resolveInside()` + `isSensitivePath()` from `@coatcard/tools-fs/safety`.
4. **Zip-Bomb & XXE Guards**:
   - In `jszip` loaders: enforce max uncompressed size (`50 MB`), max entry count (`2,000`), and max compression ratio (`100:1`) before inflating entries.
   - In `@xmldom/xmldom`: reject `<!DOCTYPE` / `<!ENTITY` declarations before parsing to prevent XXE and billion-laughs attacks.
5. **Magic-Byte / MIME & Macro Refusal**:
   - Verify ZIP magic bytes (`PK\x03\x04`) for `.docx`/`.xlsx`/`.pptx` and `%PDF-` for `.pdf`.
   - Explicitly refuse macro-enabled extensions (`.docm`, `.xlsm`, `.pptm`) and reject OOXML packages containing `vbaProject.bin` (matching `apps/desktop/electron/openPolicy.mjs`).
   - Never fetch external relationships (`TargetMode="External"`, `HYPERLINK`, external images/DTDs).
6. **Mandatory Untrusted-Content Taint Guard (Security PR 1)**:
   - Track a persistent session taint flag (`untrustedContentSeen` / `tainted`) in `Agent` / `Permissions` context whenever any untrusted content (including `read_document`, `read_structure`, web/MCP results, etc.) enters the session.
   - **Gated Capabilities in Every Mode**: Once tainted, require **explicit user approval** for `bash`, `bash_bg`, network access, MCP/connector tools, and writes outside the workspace in **EVERY** permission mode, including `allow-all` (overriding `mode:allow-all` auto-approval).
   - **Non-Interactive CLI**: In non-interactive CLI mode (where there is no user to prompt), any tainted call to those gated capabilities is **denied**.
   - **Taint Persistence & Propagation**: Taint **must survive** context compaction, session resume (persisted in session state), and handoff to subagents or swarm workers (propagated into child agent/worker `Permissions` context at spawn/handoff time).

---

## 11. Privacy & Data Sent to `AiMagicBackend`

Because `Agent.send()` forwards conversation history and tool results to `AiMagicBackend` (the configured LLM provider), document processing surfaces specific data to the model backend:

- **What Is Sent**:
  1. **Extracted Text & Structure**: Text, Markdown, tables, and structural metadata returned by `read_document` and `read_structure` (after `<untrusted_document>` framing and `redactSecrets()`).
  2. **Rendered Page PNGs**: Page/slide images generated by `render_preview` (via `pdfjs-dist` + `@napi-rs/canvas` or optional `soffice`), sent as vision/image parts when inspected by the agent.
- **What Is Never Sent**:
  - **Raw Office/PDF binaries** (`.docx`, `.xlsx`, `.pptx`, `.pdf`) are **never** uploaded or sent to `AiMagicBackend` unless the user explicitly opts in.
- **User Disclosure**: This exact data-handling disclosure (extracted text/structure + rendered preview PNGs only; no raw binaries without explicit opt-in) is surfaced to the user in the UI/CLI privacy notice and documentation.

---

## 12. CLI Compatibility (`apps/cli`)

- **Identical in CLI & Desktop**: `SkillManager` (`"builtin"` skills), `read_document`, `read_structure`, `create_*`, `edit_*`, `validate_document`, `list_themes`, and `render_preview` all run in Node.js ESM (`apps/cli/src/main.ts`) with **zero Electron dependency**.
- **What Differs in CLI**:
  - `PreviewPanel.tsx` and `apps/desktop/sidecar/artifactOps.ts` do not exist in CLI; `apps/cli/src/preview.ts:10-58` only formats email previews.
  - In CLI, `render_preview` uses `pdfjs-dist` + `@napi-rs/canvas` (for PDF, or `soffice` → PDF → PNG if LibreOffice is on `PATH`), writes PNGs to `<cwd>/.coatcard/previews/<doc>/page-<N>.png`, and prints their paths + the §9.3 LibreOffice warning if `soffice` is absent.

---

## 13. Phase 2 Scope, Implementation Order & Test Design

### 13.1 Phase 2 Scope (Initial End-to-End Slice)
Phase 2 delivers the foundational security, theming, skill-loading, and DOCX vertical slice across both Desktop and CLI:
1. **CI**: Minimal GitHub Actions workflow (`.github/workflows/ci.yml`) running `pnpm install --frozen-lockfile`, `pnpm build` (`tsc -b`), and `pnpm test` (`vitest run`).
2. **Security PR (PR 1)**: Mandatory untrusted-content taint guard (gating `bash`, `bash_bg`, network, MCP/connector tools, and out-of-workspace writes in all modes including `allow-all`; denying in non-interactive CLI; surviving compaction, session resume, and subagent/swarm handoff), `<untrusted_document>` framing + defanging (helpers only), `redactSecrets()`, `UNTRUSTED_NOTICE` update, `resolveInside()` + `isSensitivePath()`, and zip-bomb/XXE/macro/magic-byte guards.
3. **Theme Schema**: Standalone `coatcard-doc-theme/1` (`theme.json`) schema, built-in presets, and `list_themes`.
4. **Built-in Skill Loading**: `"builtin"` `SkillSource` in `SkillManager` with precedence `project > project-claude > user > user-claude > builtin`, `sha256` pinning + UI/catalogue flagging for overrides, and built-in `docx` skill loading.
5. **End-to-End DOCX Flow**: One complete DOCX `read` (`read_document` / `read_structure`) → `edit` (`edit_docx`) → `validate` (`validate_document`) flow working end-to-end in **both** `apps/desktop` and `apps/cli`.

### 13.2 Full Ordered Implementation Plan
1. **Minimal GitHub Actions CI** (`.github/workflows/ci.yml`): `pnpm install --frozen-lockfile`, `pnpm build` (`tsc -b`), `pnpm test` (`vitest run`) on `windows-latest` / `ubuntu-latest`. *(~0.5 days)*
2. **Core Security, `builtin` Skills & `theme.json` + DOCX**:
   - Add `"builtin"` `SkillSource`, update `UNTRUSTED_NOTICE`, add `resolveInside` + zip-bomb/XXE guards + `<untrusted_document>` framing.
   - Implement `theme.json` (`coatcard-doc-theme/1`) + `list_themes`.
   - Implement `read_structure`, `edit_docx`, `validate_document`, and `docx` + `theme-factory` + `skill-creator` built-in skills. *(~4–5 days)*
3. **XLSX**: `edit_xlsx` (part-level `jszip` + `@xmldom/xmldom` cell/formula/sheet patching, `fullCalcOnLoad: true`, optional `soffice` recalc) + `xlsx` built-in skill. *(~3 days)*
4. **PPTX**: `edit_pptx` (slide XML patching, notes, reorder/duplicate, preserving masters/layouts) + `pptx` built-in skill. *(~3 days)*
5. **PDF Editing & Unicode Fonts**: Add `@pdf-lib/fontkit` + `@napi-rs/canvas`; implement `edit_pdf` (safe ops + non-redaction warning), `render_preview` (PDF.js + `@napi-rs/canvas` + optional `soffice`), and `pdf` built-in skill. *(~3–4 days)*
6. **`PreviewPanel.tsx` & Sidecar**: Extend `artifactOps.ts` `previewArtifact` and `PreviewPanel.tsx` to render page PNGs (or structured Markdown/table fallback + §9.3 warning banner). *(~2–3 days)*
7. **Evals**: Automated eval suite covering schema validity, formula preservation, OOXML validation, and prompt-injection defanging. *(~2 days)*

**Total Estimated Effort**: ~18–21 engineering days. **Recurring Runtime Cost**: `$0` (100% local pure-JS + optional local LibreOffice).

### 13.3 Round-Trip & Real-Office Fixture Test Design
Every `edit_*` tool must pass a **lossless round-trip and real-Office fixture test suite** in Vitest:
1. **Real Microsoft Office Fixtures**: Test against real `.docx`, `.xlsx`, and `.pptx` fixtures created in Microsoft Office containing **charts**, **pivot tables**, **macros** (`.docm`/`.xlsm`/`.pptm` and `vbaProject.bin` refusal), **comments**, and **tracked changes** (`w:ins`/`w:del`).
2. **Untouched Part Byte-Equality**: Run `edit_*` on a single paragraph/cell/slide of a real-Office fixture; unzip both original and `.v2` output and assert SHA-256 equality for all untouched ZIP entries (`styles.xml`, `theme1.xml`, `charts/*.xml`, `pivotTables/*.xml`, `comments*.xml`, media, rels).
3. **No Repair Prompt**: Assert that `validate_document` passes on every `.v2` output and that edited files open in Microsoft Office / LibreOffice **without a repair prompt** (verified via OOXML/relationship/content-type checks and LibreOffice headless open/convert verification when `soffice` is available).
4. **Theme Preservation**: Assert `theme1.xml` is unchanged after `edit_*` unless `applyTheme` is explicitly set.
5. **Security & Taint**: Assert zip-bomb (`> 100:1` ratio), XXE (`<!ENTITY`), `.docm`/`.xlsm`/`.pptm`, `vbaProject.bin`, and symlink-escape fixtures are rejected; assert `read_document` wraps output in `<untrusted_document>` and redacts injected secrets; assert taint gates `bash`, `bash_bg`, network, MCP/connector tools, and out-of-workspace writes across `allow-all`, non-interactive CLI denial, compaction, resume, and subagent/swarm handoff.
