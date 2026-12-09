# Stage 8 report: Artifacts and Memory

## 1. Gate results

| Gate | Before | After |
|---|---|---|
| `npx tsc -p tsconfig.json --noEmit` | Not recorded | Pass |
| `npx tsc -p apps/desktop/tsconfig.json --noEmit` | Not recorded | Pass |
| Focused Vitest (`artifacts.test.ts`, `memories.test.ts`) | Not recorded | Pass, 13 tests |
| Vite production build | Not recorded | Pass; existing >500 kB chunk warning remains |
| `npm run check:css` | Baseline | Pass, no growth; off-scale px 119 -> 111 |
| `qa:a11y` for Artifacts and Memory | Baseline has 216 findings overall | Still reports new contrast and focus findings; see section 3 |
| Visual QA, five configs | Not recorded | 32 scenes, 0 console errors, 0 scene failures, 1 failed request (existing mock request) |
| `check-all`, full Vitest, Electron | Not run | Skipped per parallel Stage 8 instructions |

## 2. What changed

- `apps/desktop/src/pages/ArtifactsPage.tsx`: removed the inline preview drawer; artifact previews open in the shared workbench Preview panel. Replaced search, sort, actions and empty states with UI primitives. List mode now renders a semantic table with per-file actions and inline rename.
- `apps/desktop/src/pages/MemoryPage.tsx`: migrated add/edit/notes controls, feedback, empty state and row actions to UI primitives; removed the card wrapper from memory entries and kept separated notebook rows.
- `apps/desktop/src/styles/features.css`: removed card styling from memory rows, added notebook spacing and artifact table layout rules.
- `docs/DESIGN_SYSTEM.md`: recorded Stage 8 as partial and listed remaining work.
- `docs/STAGE8_REPORT.md`: this report.

## 3. Accessibility and CSS ratchet

- CSS ratchet: baseline off-scale spacing/radius/font-size values 119; current 111. Other reported rule counts stayed equal to baseline.
- A11y baseline: 216 findings total. The scoped Artifacts/Memory pass still reports control border contrast below 3:1, two legacy source labels slightly below 4.5:1, and the Memory side-bar search / sash focus findings. The control-border issue is shared theme token behavior; the side-bar findings are outside this run's owned files. No baseline was rewritten.

## 4. Visual QA notes

- Ran `node scripts/visual-qa.mjs --configs d1280,l1280,d900,d700z,d1920 --scenes 'artifacts|memory'`.
- Reviewed `d1280__artifacts-preview.png`: preview content is in the right panel with the artifact page using its available width; the unsupported office preview message appears in the shared panel.
- Reviewed `d1280__memory-default.png`: memory entries appear as flat rows with dividers; add and project-note areas remain usable. The list-mode table is implemented but was not separately screenshot-reviewed.
- All configured pages rendered; the tool reported 32 scenes, 0 console errors and 0 scene failures. Long-name, large-list, loading/error and image/code preview states were not separately forced in this pass.

## 5. Fact and assumption

- **Fact:** `openPreview(a.path)` is called by artifact row preview and side-bar preview intents in `apps/desktop/src/pages/ArtifactsPage.tsx:135,233`; the shared preview panel owns rendering.
- **Fact:** optimistic memory add, update and delete rollback behavior remains in `apps/desktop/src/pages/MemoryPage.tsx:92-126`.
- **Fact:** artifact rename/delete still use existing validation, confirmation and rollback paths in `apps/desktop/src/pages/ArtifactsPage.tsx:153-190`.
- **Assumption:** the single mock failed request in the visual manifest is the expected unsupported preview request; the visual QA scene itself had no scene failure.

## 6. Not verified or skipped

- Full `check-all`, full Vitest and Electron smoke were intentionally skipped by `p-parallel.md` for this parallel run. Electron is documented there as failing at startup on this machine.
- A11y findings were not re-baselined. Previewing each artifact subtype, long names, very large collections, and explicit loading/error response injection were not separately exercised.
- The existing focused artifact and memory helper suites pass. The new table row interaction was not given a component test and its list-mode screenshot still needs review.

## 7. Leftovers and risks

- The Artifacts and Memory side bars still repeat feature content. Their files were outside this run's owned scope; this leaves UI-003 partially open.
- Shared theme control borders and legacy memory source labels still have contrast findings; the memory side-bar search and sash retain focus findings.
- Stage 8 remains partial until the side bars become indexes only, the outstanding accessibility findings are addressed, and the unforced states receive visual coverage.
