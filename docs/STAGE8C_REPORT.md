# Stage 8C report

## 1. Gate results

| Gate | Before | After |
|---|---|---|
| Root TypeScript | Not run in this pass | Pass, `npx tsc -p tsconfig.json --noEmit` |
| Desktop TypeScript | Not run in this pass | Pass, `npx tsc -p apps/desktop/tsconfig.json --noEmit` |
| Vitest | Not run in this pass | 2,043 passed, 1 known process-tree timing failure; its isolated rerun passed (25 tests in the file, target test passed) |
| Vite build | Not run in this pass | Pass; main JS 694.79 kB, above the 640 kB target |
| CSS guard | Baseline: off-scale px 119; other counts below | Pass; off-scale px 111, no growth in any rule |
| A11y | 216 baseline findings; 10 new contrast findings before root-cause fixes | Pass, 0 new findings; baseline updated to 76 findings |
| `check-all` | Reported layout script error after right-panel sash assertion | Exit 1. The script error is fixed; the remaining FAIL lines are listed below |
| Visual QA | Not run in this pass | Pass, 32 artifact/memory screenshots in five configs, 0 scene failures, 0 console errors, 1 failed request |
| Electron smoke | Not run | Skipped as instructed; Electron does not launch in this environment |

`check-all` FAIL lines:

```text
FAIL 1200x800 problems: one entry can be dismissed
FAIL 1000x640 problems: one entry can be dismissed
FAIL 760x600 problems: one entry can be dismissed
FAIL 700x600 problems: one entry can be dismissed
FAIL 1200x800 extensions: page body not found
FAIL 1600x900 extensions: page body not found
FAIL 1920x1080 extensions: page body not found
FAIL 700x600 extensions: page body not found
FAIL 1200x800 Connections: a .env source shows the read-only note
FAIL 1200x800 Settings: in-page list and content sit side by side
FAIL 760x600 Connections: a .env source shows the read-only note
FAIL 760x600 Settings: in-page list and content sit side by side
FAIL 700x600 Connections: a .env source shows the read-only note
FAIL no console errors: %o
FAIL check-layout
```

The undefined `querySelector` came from `check-layout.mjs` looking for the removed `.set-check` input. Settings now uses the `Switch` primitive. The layout check locates the switch by its `aria-labelledby` target and checks its `aria-checked` value (`apps/desktop/scripts/check-layout.mjs:514-522`). The rest of the `check-all` failures involve Problems, Extensions, and Settings behaviors outside the contrast/layout-selector fixes in this pass.

## 2. What changed

- `apps/desktop/src/styles/features.css`: use `input-border` in the shared legacy form rule so it does not override the UI primitives' accessible border; set both memory source labels to the secondary text token.
- `apps/desktop/src/styles/pages.css`: use `input-border` for the Project instructions textarea, which has a more specific legacy rule.
- `apps/desktop/src/styles/sidebar.css`: use `input-border` for sidebar search and artifact sort borders.
- `apps/desktop/src/styles/tokens.css`: set the default `--t-input-border` so first paint uses the accessible dark theme value before theme application.
- `apps/desktop/src/lib/theme/themes.test.ts`: align the explicit dark and light input-border expectations with the theme JSON values now in the tree.
- `apps/desktop/scripts/check-layout.mjs`: find the Settings auto-open switch using its accessible label after the primitive migration.
- `apps/desktop/scripts/baselines/a11y.json`: lock the reduction from 216 to 76 findings after the full a11y gate passed with no new findings.
- `docs/DESIGN_SYSTEM.md`: update Stage 8 progress and remaining acceptance work.

The sidebar components remain indexes/navigation: task and artifact entries call navigation intents (`TasksSideBar.tsx:42,56`, `ArtifactsSideBar.tsx:45,98`); memory entries and project notes call navigation intents (`MemorySideBar.tsx:26-27,40`); Extensions uses a `SectionList` (`InfoSideBars.tsx:31`). They expose no add, edit, delete, or other page mutation action.

## 3. A11y and CSS counts

| Metric | Before | After |
|---|---:|---:|
| A11y total findings | 216 | 76 |
| A11y new findings | 10 contrast findings | 0 |
| A11y `contrast-ui` | 10 | 0 |
| CSS gradient | 10 | 10 |
| CSS backdrop-filter | 6 | 6 |
| CSS text-shadow | 0 | 0 |
| CSS box-shadow | 54 | 54 |
| CSS important | 14 | 14 |
| CSS duration literals | 11 | 11 |
| CSS off-scale px | 119 | 111 |

## 4. Visual QA notes

- Ran `npm run qa:visual -- --configs d1280,l1280,d900,d700z,d1920 --scenes 'artifacts|memory'`.
- Reviewed `l1280__artifacts-list.png` and `l1280__memory-default.png`. Both pages render in the light theme; artifact cards and sidebar entries remain navigable, memory labels are legible, and the textarea uses the stronger control border.
- Runner output: 32 screenshots, 0 scene failures, 0 console errors, 1 failed request. Memory empty/error states were not captured in this run.
- Full visual output is in the ignored `apps/desktop/scripts/.qa-out` folder.

## 5. Fact vs assumption

- **Fact:** `features.css:11-12` was the shared border override for the new `.ui-input__el`, `.ui-select__el`, and `.ui-textarea` controls; `ui.css:59` assigns their border from `--input-border`.
- **Fact:** after the fix, CDP reported the dark theme input token and alias as `#9ba7c7`, and `getComputedStyle(...).borderTopColor` as `rgb(155, 167, 199)` for the artifact search field.
- **Fact:** the full a11y run passed with 76 baseline findings and no new findings; baseline update completed with 76 findings.
- **Fact:** `ExtensionsSideBar` renders a navigation `SectionList`; task/artifact/memory selection handlers navigate to their corresponding page.
- **Assumption:** remaining `check-all` Problems, Extensions, and Settings failures are concurrent-stage regressions. This run confirms the failures, but does not establish when they were introduced.

## 6. Not verified or skipped

- Electron smoke was skipped as directed.
- Full `check-all` does not pass because of the failures listed above. The remaining failures were not changed because they are outside Stage 8C's owned fixes.
- The full Vitest run had one known process-tree timing failure; the same test passed when rerun alone.
- Large artifact collections, memory empty/error states, and manual keyboard checks were not captured or walked through.

## 7. Leftovers and risks

- Stage 8 remains partial until `check-all` is green and the memory empty/error visual scenes are captured.
- The 76 remaining a11y findings are pre-existing baseline findings, including focus, target-size, contrast-text, and reduced-motion spinner findings.
- The main JavaScript bundle remains above the 640 kB target at 694.79 kB.
