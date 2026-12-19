# Hybrid file generation

The desktop and background tool registries share `render_file`. The app validates structured input, runs one Python worker per request and checks a SHA-256 digest before publishing a new file. Existing specialist tools remain available for styled templates, detailed spreadsheet edits and checkpointed PDF books.

## Local development

Use Python 3.12 and run these commands from the monorepo root. The Python interpreter must be available on PATH as python on Windows or python3 elsewhere.

```powershell
python -m pip install -r packages/tools-office/worker/requirements.txt
python -m playwright install chromium --only-shell
python -B -m unittest discover -s packages/tools-office/worker
pnpm exec vitest run packages/tools-office apps/desktop/sidecar/taskArtifacts.test.ts
pnpm exec tsc --noEmit -p apps/desktop/tsconfig.json
```

Windows packaging runs worker/bundle.py, installs pinned libraries into a temporary environment, builds coat-render.exe and includes Chromium under the application resources folder. Packaging requires network access. For an unpacked application smoke test run `pnpm --filter @coatcard/desktop package:win --product-only`.

## Usage

Send a tool request like this one.

```json
{"path":"outputs/brief.pdf","expected":1,"pages":[{"title":"Overview","body":"नमस्ते Hello"}]}
```

The extension determines the format. PDF, PPTX and DOCX accept pages. XLSX accepts sheets with names and rectangular rows. CSV accepts rows. Text, HTML, Markdown and JSON use content. ZIP accepts files with relative paths and string content. Counts include header rows. Only PDF, PPTX, CSV and XLSX measure counts. A Word page break cannot guarantee physical page count.

Use a new output path for every revision. Supply parentId with replacement pages or use a PPTX replace object with slide, find and text. Slide numbers start at one. A replacement must match exactly one run. PDF source conversion reconstructs text and may lose images, tables and character shaping. Use the original generation specification when available.

## Storage and recovery

Each successful generation stores its source material, theme color, verification results and parent ID under .coatcard/renders in the workspace. Treat this folder as private. Generated files survive deletion of metadata but version lookups and verified chat downloads require the manifest and the original file path. The desktop download action checks workspace, ID and SHA-256. Files above 16 MiB remain accessible on disk. PDF preview shows the first page when it fits the preview limits.

For rollback remove renderFile from the officeTools array and its routing guidance in packages/tools-office/src/index.ts. Existing Office tools and generated documents remain independently usable. Preserve manifests when rolling back.

## Quality limits

PDF fitting retries two smaller scales when pages exceed the requested count. Other count mismatches fail before publication. The model receives repair guidance. Slide overflow checks estimate wrapping. Spreadsheet checks reject some invalid formulas without running Excel. ReportLab fallback accepts ASCII only. Chromium uses installed system fonts for Hindi. Confirm target fonts on the deployment machine.
