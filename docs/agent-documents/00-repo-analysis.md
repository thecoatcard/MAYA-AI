# CoatcardAi (Maya AI) — Phase 0 Repository Analysis

> Grounded in `CoatcardAi/` source files as of Phase 0 reconnaissance.

---

## 1. Product Overview & Agent Role

**Maya AI** (`CoatcardAi/README.md`, `CoatcardAi/apps/desktop/package.json` `productName: "Maya AI"`, `CoatcardAi/apps/desktop/electron/main.mjs` `WINDOW_TITLE = "Maya AI"`) is a voice-first, local-first AI desktop assistant (with an accompanying terminal CLI) that operates inside a user-selected workspace directory.

The agent acts as an autonomous workspace assistant capable of:
- **Filesystem & Shell Operations**: Reading, searching, writing, and patching local files; running shell commands and background jobs (`packages/tools-fs`).
- **Office Document Creation & Reading**: Generating `.docx`, `.xlsx`, `.pptx`, and `.pdf` files, merging PDFs, and extracting text from existing Office/PDF documents (`packages/tools-office`).
- **Codebase Search**: Local semantic/RAG indexing and search (`@coatcard/rag`, optionally backed by local Ollama `nomic-embed-text`).
- **Web & External Integrations**: Web search/fetch (`packages/tools-web`), GitHub, Notion (`packages/tools-notion`), Gmail (`packages/tools-gmail`), and external SaaS apps via Composio (`apps/desktop/sidecar/composio.ts`, `docs/COMPOSIO.md`).
- **Sub-agents, Background Tasks & Voice**: Delegating to sub-agents and scheduled/background tasks (`apps/desktop/sidecar/server.ts`), with text chat and realtime voice (`@coatcard/voice`) sharing the same `ToolRegistry` and `Permissions` layer (`apps/desktop/sidecar/server.ts`, `apps/cli/src/main.ts`).

---

## 2. Tech Stack, Deployment Target & Runtime Limits

### Languages, Frameworks & Package Management
- **Language**: TypeScript `5.6` running on Node.js ESM (`@types/node` `22`, `tsx` for runtime TypeScript execution).
- **Package Manager**: `pnpm` workspaces (`CoatcardAi/package.json`, `CoatcardAi/pnpm-workspace.yaml`).
- **Frontend**: React `19.3` + Vite `8.3` (`CoatcardAi/apps/desktop/package.json`).
- **Desktop Shell**: Electron `45.3.3` (`CoatcardAi/apps/desktop/electron/main.mjs`).
- **Schema Validation**: `zod` v4.

### Deployment Target & Architecture
- **Desktop App + Sidecar**: Electron main process (`apps/desktop/electron/main.mjs`) spawns `apps/desktop/sidecar/server.ts` via `node --import tsx` (dev) or `ELECTRON_RUN_AS_NODE=1` (packaged), communicating over newline-delimited JSON-RPC on `stdio`.
- **Browser-Dev Bridge**: `apps/desktop/sidecar/bridge.ts` exposes `GET /events` (SSE) and `POST /rpc` for browser-based UI development.
- **Terminal CLI**: `apps/cli/src/main.ts` shares the core agent, tool registry, and permissions packages.
- **Packaging & OS Target**: **Windows x64 NSIS installer only** (`apps/desktop/package.json` `build.win.target: "nsis"`, `asar: false`; `apps/desktop/scripts/package-win.mjs` throws if `process.platform !== "win32"`). No macOS or Linux build targets are configured.
- **Docker**: `CoatcardAi/docker-compose.yml` is solely for optional local Ollama embeddings (`127.0.0.1:11434`, `nomic-embed-text`), not for hosting the app or a code sandbox.

### Limits (Time, Memory, Disk, Concurrency)
- **Agent Loop** (`packages/core/src/agent.ts`, `apps/desktop/sidecar/server.ts`):
  - `maxSteps`: `25` (interactive chat) / `60` (background tasks)
  - `MAX_REVISIONS`: `8`
  - `maxParallelTools`: `4` (read-only tools)
  - `maxToolOutputChars`: `12,000`
- **Model Pool** (`packages/models/src/pool.ts`):
  - `maxTotalMs`: `90s`
  - `attemptTimeoutMs`: `60s`
- **Shell Execution** (`packages/tools-fs/src/index.ts`, `shell.ts`, `jobs.ts`):
  - `DEFAULT_TIMEOUT_S`: `120s`, `MAX_TIMEOUT_S`: `600s`
  - `MAX_OUTPUT`: `20,000` chars
  - `MAX_RAW_BYTES`: `128 MiB`
  - `MAX_JOBS_PER_WORKSPACE`: `5`
- **IPC & Prompt Context**:
  - Sidecar/Electron IPC `MAX_LINE`: `24 MiB` (`apps/desktop/electron/main.mjs`, `apps/desktop/sidecar/bridge.ts`)
  - `PROJECT_INSTRUCTIONS_MAX_BYTES`: `16 KiB` (`packages/core/src/instructions.ts`)
  - `MemoryStore`: `200` entries max, `500` chars per entry (`packages/core/src/memory.ts`)

### Native Binaries
- **Bundled**: Only `node-pty@1.1.0` (for interactive terminal support) is bundled.
- **Not Bundled**: **No LibreOffice (`soffice`), Poppler (`pdftoppm`/`pdftotext`), or Python runtime** is bundled in the Electron installer. (`packages/tools-web/src/search.ts` optionally invokes system `py -3`/`python`/`python3`/`ddgs` if already installed on the host.)

---

## 3. Agent Architecture

### Model Provider (`packages/models`)
- `geminiPoolFromEnv` (`packages/models/src/pool.ts#L508`) is an alias for `aimagicPoolFromEnv`, routing all model requests through **AiMagicBackend** (`https://aimagicbackend.onrender.com`, `packages/models/src/aimagic.ts`) authenticated via `AIMAGIC_TOKEN` JWT (`/v1/generate` and `/v1/generate/stream` SSE).
- Requests are wrapped in `fallbackPool` for model/slot failover, cooldowns, and optional hedging.
- Direct `gemini()` (`packages/models/src/gemini.ts`) exists in the codebase but is unused by `geminiPoolFromEnv`.
- **System Instruction Cap**: `packages/models/src/aimagic.ts#L5,237-244` caps `systemInstruction` at `8,192` chars; any overflow is spilled into a synthetic user/model history pair.

### Orchestration Loop (`packages/core/src/agent.ts`)
`Agent.send()` executes the following cycle:
1. Calls `repairHistory()`, creates a checkpoint, and appends the user message (plus any image attachments).
2. Loops up to `maxSteps`:
   - Re-evaluates the dynamic `system` getter.
   - Runs `compactHistory()` if context exceeds token thresholds.
   - Selects thinking budget (`autoThinking` + `looksComplex`).
   - Streams or generates the model response.
   - Executes returned tool calls: tools with `risk === "read"` (and not listed in `serialTools`) run concurrently up to `maxParallelTools = 4`; all other tools run serially under `permLock` and `Permissions` gating.

### Tool Definition & Registry (`packages/core/src/registry.ts`, `types.ts`)
- Tools implement `Tool<T>` with a Zod `schema` (converted via `z.toJSONSchema()` or `jsonSchema` override), `risk` (`read | write | external | destructive`), optional dynamic `riskFor`, `preview`, `approvalNote`, `editable`, and `touches`.
- `ToolRegistry` caches sorted `ToolSpec[]` for prompt-cache stability and supports `replaceNamespace()` (used for dynamic MCP/Composio tool updates).

### Context Construction & Compaction
- `buildSystemPrompt` (`packages/core/src/prompt.ts`) orders the prompt for prefix caching:
  1. **Stable prefix**: identity, `UNTRUSTED_NOTICE`, `RESPONSE_STYLE`, `ASK_GUIDANCE`, `EMAIL_GUIDANCE`, `guidance[]`.
  2. **Workspace anchor**: `cwd` + `NATIVE_FEATURES_GUIDANCE`.
  3. **Dynamic tail**: `loadProjectInstructions` (`packages/core/src/instructions.ts`), `cachedProjectContext` (`packages/core/src/project.ts`), `modeNote`, `MemoryStore.promptBlock()` (`packages/core/src/memory.ts`), `skills.catalogue()`, `agents.catalogue()`, and `webGuidance()`.
  - Re-evaluated per model call via `get system()` in `apps/desktop/sidecar/server.ts`.
- **Compaction** (`packages/core/src/compaction.ts`): `compactHistory` summarizes older turns beyond `keepTurns = 4` once history exceeds `thresholdTokens = 80,000`, preserving a deterministic `continuationRecord`.

### Streaming
- `aimagicModel.stream()` parses backend SSE chunks into `StreamDelta` (`text | thought | reset`).
- `apps/desktop/sidecar/rpc.ts#L518-524` emits JSON-RPC notifications (`text.delta`, `text.reset`, and throttled `step` for thoughts) over sidecar stdout, forwarded by `electron/main.mjs` (`sidecar-line` IPC) or `sidecar/bridge.ts` (`GET /events` SSE).

---

## 4. File Upload, Storage, Download & Preview Flows

### Chat Attachments (Text & Images)
- **Text Attachments** (`apps/desktop/src/components/Composer.tsx`):
  - Client-side limit: `MAX_ATTACH = 200 * 1024` (200 KB).
  - Reads via `f.text()`; rejects binary files containing `\u0000` (instructing the user to place them in the working folder and `@mention` them).
  - Inlines file contents directly into the prompt (`Attached file <name>:\n\`\`\`\n...\n\`\`\``).
- **Image Attachments** (`apps/desktop/src/lib/images.ts`, `hooks/useImageTray.ts`, `components/Images.tsx`, `lib/attachmentCache.ts`, `packages/core/src/images.ts`, `apps/desktop/sidecar/rpc.ts`):
  - Supports `image/png`, `image/jpeg`, `image/webp`, `image/gif` via paste, drop, or file picker.
  - Renderer downscales non-GIF images with dimension > `2048px` (`MAX_SIDE`) before base64 encoding.
  - Limits (`IMAGE_LIMITS`): `5 MB`/image, `4` images/message, `12 MB` total/message, `50 MB`/session-or-task.
  - Sidecar validates magic bytes (`sniffImageMime`), persists under `<cwd>/.coatcard/attachments/<scope>/`, serves via `attachments.get` (cached in renderer `attachmentCache` LRU of `32`), and exports to workspace root via `attachments.saveToFolder`.

### Artifacts, Office Tools & External Open
- **Artifact Tracking & Operations** (`apps/desktop/sidecar/artifacts.ts`, `artifactOps.ts`, `apps/desktop/src/pages/ArtifactsPage.tsx`, `lib/artifacts.ts`):
  - `ARTIFACT_TOOLS` (`write_file`, `create_pptx`, `create_docx`, `create_xlsx`, `create_pdf`, `merge_pdf`) record generated files in `.coatcard/artifacts.json`.
  - `listArtifacts` merges the index with top-level and `outputs/` files (depth ≤ 2) up to `ARTIFACT_CAP = 200`.
  - Supports rename, recoverable trash (`.coatcard/trash`), reveal in OS file manager, and external open.
- **External Open Policy** (`apps/desktop/electron/openPolicy.mjs`):
  - `OPENABLE_EXT` allows `.pptx`, `.docx`, `.xlsx`, `.pdf`, images, `.md`, `.txt`, `.csv`, `.json`, `.log`, `.ppt`, `.doc`, `.xls`, `.rtf` via OS default handler.
  - `NEVER_OPEN_EXT` blocks macro-enabled Office files (`.docm`, `.xlsm`, `.pptm`), `.html`/`.htm`/`.svg`, and scripts/executables (reveal-only).

### Preview Flows
- **Workspace / Artifact Preview** (`apps/desktop/sidecar/artifactOps.ts` `previewArtifact`, `apps/desktop/src/workbench/panels/PreviewPanel.tsx`):
  - Only previews **images** (≤ `2 MB`, base64 dataUrl) and **text/markdown** (≤ `64 KB`, secret-redacted).
  - `.docx`, `.xlsx`, `.pptx`, and `.pdf` all return `{ kind: "unsupported", reason: "no preview for this file type" }`.
- **Email Preview**: Uses `apps/desktop/sidecar/preview.ts` + `apps/desktop/src/components/EmailPreview.tsx` in a sandboxed iframe.

### Existing Office Tools (`packages/tools-office/src/*.ts`)
All Office tools are 100% pure-JS (`packages/tools-office/package.json`):
- `create_docx` (`docx.ts`, `docx` `^9.15.4`): Block-based (`heading`, `paragraph`, `bullets`, `numbered`, `table`, `code`, `pagebreak`, optional `toc`, `header`, `pageNumbers`).
- `create_xlsx` (`xlsx.ts`, `exceljs` `^4.4.0`): Multi-sheet, formulas (`=` prefix, sets `fullCalcOnLoad: true`), header freeze/autofilter, number formats, auto-fit column widths.
- `create_pptx` (`pptx.ts`, `pptxgenjs` `^4.0.1`): 16:9, layouts (`title`, `section`, `content`, `two-column`), bullets/text with heuristic `fitSize`/`paginate` overflow splitting, tables, charts (`bar`/`line`/`pie`/`doughnut`), local `imagePath`, speaker notes.
- `create_pdf` & `merge_pdf` (`pdf.ts`, `pdf-lib` `^1.17.1`): A4 with StandardFonts (`Helvetica`/`Courier`), WinAnsi/Latin-1 only (CJK/emoji replaced with `?` because `@pdf-lib/fontkit` is not installed).
- `read_document` (`read.ts`): Plain-text/TSV extraction only (`mammoth` for `.docx`, `pdfjs-dist` `getTextContent` for `.pdf`, `exceljs` for `.xlsx`, `jszip` XML `<a:t>` regex for `.pptx`), capped at `200k` chars.

**Current Office Gaps**: No in-place edit/update tools for DOCX/XLSX/PPTX/PDF (only create + `merge_pdf`); no visual page/slide-to-PNG rendering or in-app preview; no formula evaluation/recalculation (only `fullCalcOnLoad: true` for Excel on open); no Unicode TTF font embedding in PDF; no chart/image extraction in `read_document`; no image embedding in DOCX/XLSX/PDF.

---

## 5. Code Execution Sandbox Status

- **Shell Execution (`packages/tools-fs/src/shell.ts`, `jobs.ts`)**: **There is NO OS/container/VM code execution sandbox.** `bash` and `bash_bg` spawn native host shells (`pwsh`, `powershell.exe -ExecutionPolicy Bypass`, `cmd.exe`, `bash`, `sh`) directly under the user's OS privileges.
- **Existing Guardrails**:
  - Electron's **UI renderer** is sandboxed (`sandbox: true`, `contextIsolation: true`, `nodeIntegration: false` in `apps/desktop/electron/main.mjs#L221-225`).
  - Filesystem tools enforce `resolveInside` + `isSensitivePath` (`packages/tools-fs/src/safety.ts`).
  - Shell execution uses `scrubEnv()`, `validateCwd()`, `128 MiB`/timeout caps, and `killTree`.
  - `Permissions` (`packages/core/src/permissions.ts`) + `RuleStore` (`packages/core/src/rules.ts`) gate execution and block `allow-always` for `EXEC_LIKE` tools and prefix rules for interpreters (`python`, `node`, `pwsh`, `bash`, `curl`, etc.).
- **What Adding a Sandbox Would Take**:
  1. **OS-Native Sandboxing**: Windows AppContainer / Job Objects (or macOS Seatbelt / Linux `bwrap` if cross-platform is added) around `shell.ts` child processes.
  2. **In-App WASM/JS Runtime**: Bundling Pyodide / QuickJS / WASI for isolated script/document-processing execution without touching the host OS.
  3. **Remote Sandbox**: Offloading untrusted code execution (and heavy document rendering) to `AiMagicBackend` or a dedicated remote container service.

---

## 6. Design Tokens, Brand Colors, Fonts, Logos & Templates

### Desktop UI Design Tokens & Themes
- **Token System** (`CoatcardAi/apps/desktop/src/styles/tokens.css`, `fonts.css`, `src/themes/*.json`):
  - 3-layer CSS token architecture (`--t-*` primitives, semantic aliases, non-color tokens).
  - **Built-in Themes**:
    - `coatcard-dark.json` (default): `#0a0e1b` base, `#8e9bff` accent, `#b08cff` alt.
    - `coatcard-light.json`: `#f4f6fb` base, `#4f58e0` accent.
    - Also includes `dark-modern-like.json`, `high-contrast.json`, `monokai-like.json`, and `solarized-dark-like.json`.
  - **Document Kind Colors**: `--kind-pptx` (`#fb923c` / `#c2570c`), `--kind-docx` (`#60a5fa` / `#1d6fd1`), `--kind-xlsx` (`#4ade80` / `#15803d`), `--kind-pdf` (`#ff7b7b` / `#c62828`).
  - **Theme Schema** (`apps/desktop/src/lib/theme/schema.ts`, `coatcard-theme/1`): Strict validation that **rejects unknown token keys** — adding new theme tokens requires updating both the schema and CSS.
- **Fonts**: Self-hosted `Inter Variable` woff2 (`@fontsource-variable/inter`) + `Cascadia Code` monospace stack (`apps/desktop/src/styles/fonts.css`).
- **Logos & Icons**: `apps/desktop/public/favicon.svg` (`#2563eb` rounded rect with white mark), `apps/desktop/electron/icon.png`, `apps/desktop/src/components/Icons.tsx` (24x24 stroke SVGs).

### Office Palettes, Email Themes & Templates
- **Office Palettes**: Hardcoded navy `#1F3A5F` across `docx.ts`, `xlsx.ts`, `pptx.ts`, and `rgb(0.12, 0.23, 0.37)` in `pdf.ts`. Only `pptx.ts` accepts `theme: { primary, accent, font }` (defaulting to `1F3A5F`, `2E86AB`, `Calibri`) with a 7-color chart palette. **No shared `theme.json` or document template/preset system exists.**
- **Email Themes** (`packages/tools-gmail/src/email/util.ts`, `render.ts`): 4 named themes (`indigo` `#4f46e5`, `emerald` `#047857`, `slate` `#334155`, `sunset` `#c2410c`) plus custom `#rrggbb` `accent` with WCAG contrast check, `NEUTRAL` light/dark-mode CSS, and 11 structured blocks.

---

## 7. Tests, CI, Security Controls & Multi-Tenancy

### Tests & CI
- **CI**: **No CI workflows exist** (`.github/workflows/*` is absent).
- **Root Test Runner** (`CoatcardAi/package.json`, `CoatcardAi/vitest.config.ts`):
  - `test: "vitest run"`, `build: "tsc -b"`.
  - `vitest.config.ts`: `30s` timeouts, `maxWorkers` capped at `2–6`, excludes `**/outputs/**` and `**/.claude/**`.
- **Desktop QA Scripts** (`CoatcardAi/apps/desktop/package.json`):
  - `test` (`vitest run --root .`), `check:css`, `check:layout`, `check:all` (`apps/desktop/scripts/check-all.mjs`), `qa:visual`, `qa:a11y`.
- **Test Coverage**: 100+ `*.test.ts` files across `apps/cli/src/`, `apps/desktop/{electron,sidecar,src}/`, and `packages/{core,mcp,models,rag,tools-*,voice}/src/`, plus `apps/cli/src/bench.ts`.

### Security Controls
- **Path & Environment Guards** (`packages/tools-fs/src/safety.ts`):
  - `isSensitivePath` blocks `.env*`, `.ssh/*`, `.aws/credentials`, keys/certs.
  - `insideLexical` blocks `\0`, `..`, and NTFS `:` streams.
  - `resolveInside` uses `realpath.native` + `lstat` to block symlink and dangling-link escapes.
  - `scrubEnv` + `redactSecrets` strip/mask credentials in subprocesses and outputs.
- **Config Guard** (`packages/core/src/configGuard.ts`): `guardConfigDirs` blocks non-read tools and shell commands from modifying `.coatcard/{skills,agents,commands,mcp.json,trust.json,mcp-state.json,mcp-cache}` or `.claude/{skills,agents,commands}`.
- **RuleStore & Permissions** (`packages/core/src/rules.ts`, `packages/core/src/permissions.ts`):
  - Per-workspace `<cwd>/.coatcard/permissions.json` (`32 KB` / `200`-rule caps).
  - `NEVER_PREFIX` blocks prefix rules for interpreters/network tools (`bash`, `pwsh`, `node`, `python`, `curl`, etc.); `SHELL_META` blocks chained/redirected commands.
  - `Permissions` enforces modes (`manual`, `plan`, `auto-edit`, `allow-all`), `canAlwaysAllow` (disallowed for `external`/`destructive`/`EXEC_LIKE`), `AUTO_EDIT_TOOLS` workspace containment, and `applyPatch` strict `patchSchema`.
- **Secrets & Auth** (`apps/desktop/electron/secretStore.mjs`, `apps/desktop/electron/authIpc.mjs`, `apps/desktop/sidecar/outputRedact.ts`):
  - Electron main-process `safeStorage` in `<userData>/secrets.json` (fails closed).
  - `AIMAGIC_TOKEN` cleared on HTTP 401.
  - `outputRedactionEnv` masks sidecar stdout secrets while preserving `GMAIL_USER` and non-credential `npm_*`.
- **Untrusted Input Framing**: `UNTRUSTED_NOTICE` (`packages/core/src/prompt.ts`) + `<mcp-result trust="untrusted">` (`packages/mcp/src/result.ts`), `<untrusted_web>` (`packages/tools-web/src/safety.ts`), `<untrusted_notion>` (`packages/tools-notion/src/index.ts`), and untrusted skill bodies (`packages/core/src/skills.ts`).

### Multi-Tenancy
- Single-user desktop app with switchable AiMagic account (`AIMAGIC_TOKEN` / `AIMAGIC_EMAIL`).
- **Per-workspace**: Sessions (`apps/desktop/sidecar/sessions.ts`) and `permissions.json` live under `<cwd>/.coatcard/`.
- **Per-OS-user (NOT keyed by AiMagic email)**: `workspace.json` (`apps/desktop/sidecar/workspace.ts`) and `MemoryStore` (`packages/core/src/memory.ts`, `<userData>/memory.json`).
- **Per-account**: `composio.ts` (`apps/desktop/sidecar/composio.ts`, `docs/COMPOSIO.md`) isolates in-memory read-only trust by `${baseUrl}|${AIMAGIC_EMAIL}` and relies on `AiMagicBackend` mapping `AIMAGIC_TOKEN` to a Composio user ID.

---

## 8. Phase 1 Gaps, Risks & Open Questions for the User

### Key Gaps & Risks
1. **Office Document Skills (Word, Excel, PowerPoint, PDF)**:
   - `packages/tools-office` only supports creation (`create_docx`, `create_xlsx`, `create_pptx`, `create_pdf`, `merge_pdf`) and plain-text reading (`read_document`).
   - Missing: in-place editing/updating of existing `.docx`/`.xlsx`/`.pptx`/`.pdf` files, formula recalculation, Unicode TTF font embedding in PDFs (`@pdf-lib/fontkit` absent), image embedding in DOCX/XLSX/PDF, and in-app visual preview of Office/PDF artifacts.
2. **LibreOffice / Poppler / Python Dependencies on Windows Desktop vs. Backend**:
   - `apps/desktop` ships only for Windows x64 (`nsis`, `asar: false`) with **no bundled LibreOffice (`soffice`), Poppler (`pdftoppm`), or Python**.
   - Any Phase 1 Office skill or visual QA pipeline that relies on `soffice` (for PDF/PNG conversion and formula recalculation), `pdftoppm` (for page/slide image inspection), or Python (`python-docx`, `openpyxl`, `python-pptx`, `pypdf`) will fail on end-user Windows machines unless those runtimes are bundled, executed remotely on `AiMagicBackend`, or replaced with pure-JS/WASM alternatives.
   - Additionally, `python` and `node` are in `NEVER_PREFIX` (`packages/core/src/rules.ts`) and skills cannot auto-approve scripts (`packages/core/src/skills.ts`), meaning skill-driven script execution would trigger repeated manual permission prompts.
3. **Code Execution Sandbox**:
   - `bash`/`bash_bg` run directly on the host OS without container/VM/AppContainer isolation. Running untrusted or agent-generated document-processing scripts carries host-side risk unless sandboxed (OS-level, WASM/Pyodide, or remote).
4. **Shared `theme.json` & Brand Consistency**:
   - `apps/desktop/src/lib/theme/schema.ts` (`coatcard-theme/1`) rejects unknown keys, and `packages/tools-office` hardcodes `#1F3A5F` (except `pptx.ts` `theme` param). Introducing a unified `theme.json` for Office/document templates requires deciding how it maps to (or stays separate from) the desktop UI theme schema.
5. **CI & Evals**:
   - No `.github/workflows/*` CI exists, and there is no formal Phase 1 eval harness for Office/PDF quality, visual layout, or skill accuracy beyond `vitest`, `apps/desktop/scripts/check-all.mjs`, and `apps/cli/src/bench.ts`.

### Open Questions for the User
1. **Runtime Strategy for Office Rendering & Python**: For Phase 1 Word/Excel/PowerPoint/PDF skills and visual inspection, should we (a) keep everything 100% pure-JS/WASM inside Electron, (b) bundle portable Python/Poppler/LibreOffice into the Windows NSIS installer, or (c) offload conversion/rendering/sandboxed execution to `AiMagicBackend`?
2. **Execution Sandbox Scope**: Is OS-level/WASM sandboxing in scope for Phase 1 desktop script execution, or should Phase 1 rely on existing `Permissions` prompts + pure-JS `tools-office` tools (or remote backend execution)?
3. **Document `theme.json` Design**: Should a new `theme.json` for Office/PDF outputs be a standalone document-styling config (e.g., workspace `.coatcard/theme.json` or built-in presets), or should it also sync with `coatcard-theme/1` UI themes?
4. **In-App Office/PDF Preview**: Should `PreviewPanel.tsx` gain in-app rendering for `.pdf`/`.docx`/`.xlsx`/`.pptx` in Phase 1 (e.g., PDF.js canvas or converted page PNGs), or is external-open via `openPolicy.mjs` sufficient for now?
5. **Evals & CI**: Do you want a dedicated Office/skill eval suite (and GitHub Actions CI) added in Phase 1, and if so, what target metrics (schema validity, formula evaluation, visual/slide overflow checks) matter most?
