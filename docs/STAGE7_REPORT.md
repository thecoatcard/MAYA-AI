# Stage 7 report: Tasks and Activity

## 1. Gate results

| Gate | Before | After |
|---|---|---|
| Root TypeScript | Not run | Pass, `npx tsc -p tsconfig.json --noEmit` |
| Desktop TypeScript | Initial run had an unrelated Settings type error during parallel edits | Pass on recheck, `npx tsc -p apps/desktop/tsconfig.json --noEmit` |
| Focused Vitest | No Stage 7 tests | Pass, 4 tests in `src/pages/TasksPage.test.ts` |
| CSS ratchet | Baseline | Pass, no count increased |
| Visual QA | No Stage 7 captures | Pass, 20 screenshots across d1280, l1280, d900, d700z, d1920; 0 console errors, 0 scene failures, 1 expected missing request |
| Accessibility | Baseline 216 findings across the full suite | Scoped Tasks and Activity run: 13 existing-baseline findings across dark/light page and running scenes; no findings beyond the 216-item baseline |

Full Vitest, full `check-all.mjs`, full visual QA, and Electron smoke were skipped under the Stage 7 parallel-run instructions. Electron is documented as not launching in this environment.

## 2. What changed

| File | Change |
|---|---|
| `apps/desktop/src/pages/TasksPage.tsx` | Shared toolbar and state primitives; mixed text/image attachment picker; stopped terminal plan/step indicators; concise queue summary. Existing task, permission, plan, approval, run, stop, rename and delete behavior retained. |
| `apps/desktop/src/pages/ActivityPage.tsx` | Toolbar filter backed by the existing persisted activity filter, loading/error/empty states, and a semantic activity table. |
| `apps/desktop/src/pages/TasksPage.test.ts` | Covers mixed attachment prompt composition and terminal todo display. |
| `apps/desktop/src/styles/features.css` | Stack task detail below 1100 CSS px so it remains usable at 900px and 700px zoom; styles text attachment chips. |
| `docs/DESIGN_SYSTEM.md` | Stage 7 remains In progress with outstanding visual coverage recorded. |

## 3. Accessibility and CSS ratchet

- CSS off-scale values: baseline 119, current 111. Other ratchet counts stayed equal: gradient 10, blur 6, text-shadow 0, box-shadow 54, `!important` 14, literal durations 11.
- Accessibility: 216 full-suite baseline findings; the scoped run reported 13 across its selected dark/light scenes and introduced no finding beyond that baseline. The counts use different scene scopes and are not a direct before/after comparison.

## 4. Visual QA notes

- `node scripts/visual-qa.mjs --configs d1280,l1280,d900,d700z,d1920 --scenes '^(tasks-list|tasks-running|tasks-mixed|activity-activity)$' --out .qa-stage7-final`
- Reviewed dark 700px zoom Tasks mixed state: the failed task's unfinished plan items show stopped markers, without a live spinner. At 900px, task detail stacks below the list. Activity table and filter remain readable at 900px; light Tasks and 1920px Tasks layouts remain orderly.
- The standard runner does not create empty, loading, many-row, or needs-input task scenes. Those screenshots remain outstanding. Activity's empty/loading/error branches are implemented; those runtime states were not individually captured.
- The one failed request in the manifest is the known mock/favicon request; scene failures and console errors were zero.

## 5. Fact and assumption

- **Fact:** `apps/desktop/src/pages/TasksPage.tsx:34-42` composes text attachments and converts active plan items to stopped when the task is terminal.
- **Fact:** `apps/desktop/src/pages/TasksPage.tsx:160-161` accepts mixed files and images from one picker; text files are limited to 200 KB and binary text is rejected.
- **Fact:** `apps/desktop/src/pages/ActivityPage.tsx:21-34` exposes the persisted filter in the toolbar and renders events in a semantic table with loading, error, and empty states.
- **Fact:** `apps/desktop/src/styles/features.css:199-215` stacks the task detail pane below 1100px and styles file attachments.
- **Assumption:** The 1100px breakpoint is a suitable threshold for all future window layouts; the requested 900px and 700px zoom cases were captured successfully.

## 6. Not verified or skipped

- Real backend file ingestion and image attachment behavior; visual QA uses mock transport.
- Screen reader walkthrough, keyboard review of every approval flow, Electron behavior, and Activity empty/error captures.
- Full test suite and full visual/a11y suites, per parallel-run instructions.

## 7. Leftovers and risks

- Stage 7 is not complete until empty/loading/needs-input/many-row task states and remaining Activity states are captured and reviewed.
- Text attachments are embedded into the task prompt, matching the chat composer behavior; very large prompts can still reach the existing backend prompt limit.
- Parallel edits were present in shared styles and other pages. Stage 7 changes in `features.css` were limited to task layout and attachment styling.
