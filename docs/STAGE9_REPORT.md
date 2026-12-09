# Stage 9: Extensions

## 1. Gate results

| Gate | Before | After |
|---|---|---|
| Desktop TypeScript | Not run before editing | Pass on final recheck |
| Extensions unit tests | Not run before editing | Pass, 2 tests in `security.test.ts` |
| Vite build | Not run before editing | Pass; existing bundle size warning remains (691.58 kB main JS) |
| CSS ratchet | Baseline: 119 off-scale px | Pass: 111, down 8; no other rule grew |
| Extensions accessibility | 216 findings were baselined repo-wide | 0 findings in the 6 dark/light Extensions scenes |
| Extensions visual QA | Not run before editing | 20 screenshots across d1280, l1280, d900, d700z, d1920; 0 scene notes and 0 console errors |

The visual run listed one non-blocking missing `favicon.ico` request. Manual review covered the Skills, MCP, Agents, and New agent dialog views, including 200% zoom.

## 2. What changed

| File | Change |
|---|---|
| `apps/desktop/src/pages/ExtensionsPage.tsx` | Removed the duplicate page tab strip and used the sidebar selection as the page state. |
| `apps/desktop/src/pages/extensions/shared.tsx` | Removed the duplicate primitive implementations. |
| `apps/desktop/src/pages/extensions/helpers.tsx` | Kept workflow helpers and made the UI adapters delegate to shared primitives. |
| `apps/desktop/src/pages/extensions/AgentForm.tsx` | Moved New agent into a Dialog; adopted FormField, Input, Select, Textarea, Checkbox, and Segmented. |
| `apps/desktop/src/pages/extensions/McpAddForm.tsx` | Uses the Dialog adapter, FormField/Input/Checkbox/Segmented, and permanently masked secret inputs. |
| `apps/desktop/src/pages/extensions/SkillsTab.tsx` | Uses the shared Table for skill lists. |
| `apps/desktop/src/pages/extensions/McpTab.tsx` | Uses the shared Table and Switch; masks stored values and avoids rendering raw server errors, commands, endpoints, or logs. |
| `apps/desktop/src/pages/extensions/AgentsTab.tsx` | Uses the shared Table while preserving detail, run, enable/disable, and delete actions. |
| `apps/desktop/src/pages/extensions/security.ts` and `security.test.ts` | Added the single secret masking rule and tests. |
| `apps/desktop/src/styles/extensions.css` | Removed duplicate tab, banner, switch, and drawer styles; added dialog sizing. |
| `apps/desktop/src/styles/ui.css` | Made shared Dialog widths fit narrow and zoomed viewports. |
| `apps/desktop/scripts/visual-qa.mjs` | Updated Extension scene navigation after page tabs were removed. |
| `docs/DESIGN_SYSTEM.md` | Recorded Stage 9 progress and remaining table work. |

## 3. Accessibility and CSS numbers

- Accessibility: 216 repo-wide findings are baselined; Stage 9 dark/light scenes produced 0 new findings.
- CSS ratchet: off-scale px 119 baseline to 111 current. Gradient 10, blur 6, shadow 54, `!important` 14, duration literals 11, all unchanged.

## 4. Visual QA

- Captures: `apps/desktop/scripts/.qa-stage9/`.
- All three Extension types and the New agent dialog were captured in all five configs. The scene driver uses the sidebar items.
- The Add agent dialog fits the viewport width at 200% zoom and scrolls vertically. No console errors or failed scenes were recorded.

## 5. Facts and assumptions

- Fact: page content follows the sidebar selection at `apps/desktop/src/pages/ExtensionsPage.tsx:20`.
- Fact: MCP environment/header values go through `maskedSecret` at `apps/desktop/src/pages/extensions/McpTab.tsx:29`; command/endpoint and log text are suppressed at lines 108-119.
- Fact: Skills use the primitive Table at `apps/desktop/src/pages/extensions/SkillsTab.tsx:91`.
- Fact: shared Dialog widths are viewport-bounded at `apps/desktop/src/styles/ui.css:172-173`.
- Assumption: none material. Real MCP server behavior was not exercised; visual and accessibility checks use the documented mock transport.

## 6. Not verified or skipped

- Full `vitest`, `check-all.mjs`, Electron smoke, and full-app accessibility/visual suites were skipped under the parallel Stage 7-10 run rules.
- No real sidecar or MCP server was contacted.

## 7. Leftovers and risks

- All three Extension lists now use the shared Table. Stage 9 acceptance is complete for the scoped browser mock workflow.
- MCP details intentionally suppress command, endpoint, and log text because those fields can contain secrets. Connection failures use generic guidance instead of raw backend messages.
- Build retains the existing warning for a main JavaScript chunk above 500 kB.
- `styles/ui.css` and `scripts/visual-qa.mjs` are small supporting edits outside the page/CSS ownership paths. The primitive needed a narrow-viewport fix, and the existing visual scene script depended on the removed tabs.
