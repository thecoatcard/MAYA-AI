# Stage 8b report

## 1. Gate results (before and after)

| Gate | Before | After |
|---|---|---|
| `npx tsc -p tsconfig.json --noEmit` | Not run | Not run |
| `npx tsc -p apps/desktop/tsconfig.json --noEmit` | Not run | Failed to launch from the desktop directory because the supplied relative path resolved incorrectly |
| Focused MCP security test | Not run | Passed, 3 tests |
| `npx vitest run` | Not run | Not run |
| `vite build` | Not run | Not run |
| `npm run check:css` | Not run | Not run |
| `npm run qa:a11y` | Not run | Not run |
| `node scripts/check-all.mjs` | Not run | Not run |
| Electron smoke | Not run, as instructed | Not run |

## 2. What changed

- `apps/desktop/src/pages/extensions/security.ts`: added bounded core secret redaction for diagnostics.
- `apps/desktop/src/pages/extensions/security.test.ts`: added readable command and redacted bearer token coverage.
- `apps/desktop/src/pages/extensions/McpTab.tsx`: displays redacted server errors, commands/endpoints, and stderr while env/header values remain masked.
- `apps/desktop/src/themes/*.json`: updated the six `input.border` values to each theme's secondary text token value.
- `apps/desktop/src/styles/features.css`: changed the Memory assistant source badge text to the foreground token.

## 3. Accessibility and CSS ratchet

- Before totals: not collected. The attempted baseline run did not produce a usable report.
- After totals: not collected. A11y and CSS checks were not run.
- No a11y baseline was updated because the full finding list was not verified.

## 4. Visual QA notes

- `npm run qa:visual` was not run. No images were reviewed.

## 5. Fact vs assumption

- Fact: the focused MCP security test passed, including bearer-token redaction and readable command text, in `apps/desktop/.stage8b-test.log`.
- Fact: `docs/DESIGN_SYSTEM.md:518` records Stage 8 as partial, including sidebar duplication and outstanding contrast/focus findings.
- Fact: `apps/desktop/scripts/check-layout.mjs:507` checks the right-panel sash minimum; the reported undefined `querySelector` failure was not reproduced or repaired.
- Assumption: secondary text colors provide sufficient 3:1 control-border contrast on each theme surface. This needs verification by the a11y gate.

## 6. Not verified or skipped

- Full TypeScript, test, build, CSS, a11y, check-all and visual QA gates.
- Root cause and correction for the check-layout exception.
- UI-003 audit and cleanup of Tasks, Artifacts, Memory and Extensions sidebars.
- Updating the Stage 7-10 progress rows with reviewed acceptance results.

## 7. Leftovers and risks

- Stage 8b acceptance is not met. Do not treat this run as complete.
- The MCP detail fields use best-effort redaction. A full gate and review of configuration shapes are still needed.
- The Stage 8 progress row still notes duplicate Artifacts/Memory sidebar content. Stage 9 still says MCP commands and logs are hidden, so the progress table needs a verified update.
