# Stage 6 report

Stage 6 is **incomplete**. Page chrome and motion work are present in the shared working tree, but the conversation sidebar still has duplicate page actions and the Stage 6 acceptance is not met. Stage 3 acceptance was reviewed and remains satisfied.

## 1. Gate results

| Gate | Before | After |
|---|---|---|
| Root TypeScript | Pass | Pass (`npx tsc -p tsconfig.json --noEmit`) |
| Desktop TypeScript | Pass | Pass (`npx tsc -p apps/desktop/tsconfig.json --noEmit`) |
| Vitest | 2,032 pass, 1 timing failure | Same run; `packages/tools-fs/src/suggest.test.ts` warm 10k-file case measured 70.5 ms against 30 ms |
| Desktop Vite build | Not run at baseline | Pass; 708.45 kB main JS, above the 640 kB design-system target |
| CSS ratchet | Pass, counts equal baseline | Pass, counts equal baseline |
| `check-all.mjs` | Pass for observed baseline assertions | Still running at report time; layout assertions observed passing, final exit not captured |
| A11y | 216 findings, all baselined | 216 findings, all baselined; zero new findings |
| Visual QA | Not run at baseline | 227 screenshots, 0 console errors, 0 scene failures, 1 failed request |
| Electron smoke | Not run | Not run |

CSS counts before and after: gradient 10/10, backdrop-filter 6/6, text-shadow 0/0, box-shadow 54/54, important 14/14, duration-literal 11/11, off-scale-px 119/119.

## 2. What changed

- `apps/desktop/src/components/PageToolbar.tsx`: shared 40 px heading/actions component.
- `apps/desktop/src/components/PageToolbar.test.ts`: server-render markup test for title and actions.
- `apps/desktop/src/components/PageShell.tsx`: uses PageToolbar and no longer runs page/list entrance choreography.
- `apps/desktop/src/components/ChatView.tsx`: chat heading uses PageToolbar.
- `apps/desktop/src/components/MessageList.tsx`: programmatic scroll-to-bottom and Jump to latest are immediate.
- `apps/desktop/src/workbench/views/**`: removed ViewChrome action-toolbars and some duplicated sidebar actions; conversation sidebar actions remain (see leftovers).
- `apps/desktop/src/workbench/intro.ts`: removed entrance choreography targeting page chrome.
- `apps/desktop/src/styles/pages.css`, `features.css`, `layout.css`, `motion.css`: toolbar styling and old header selector cleanup.
- `apps/desktop/scripts/check-layout.mjs`, `apps/desktop/src/lib/sidebar/sidebar.test.ts`: updated toolbar selector and navigation assertions.

These are shared-tree changes observed during the run; the initial `git status` showed only `dev-electron.mjs` and `docs/research/` as pre-existing modifications. No changes were made to those initial unrelated files.

## 3. Accessibility and CSS ratchet

| Measure | Before | After |
|---|---:|---:|
| A11y findings | 216 | 216 |
| New a11y findings | 0 | 0 |
| CSS ratchet counts | 10 / 6 / 0 / 54 / 14 / 11 / 119 | Same |

The four reduced-motion static-spinner findings remain in the a11y baseline. The spinner rules are in `styles/motion.css`, outside Stage 6 ownership; carry this fix into Stage 11 as requested by the motion research.

## 4. Visual QA notes

`npm run qa:visual` completed 227 scenes across dark/light themes and the configured window sizes. No scene or console failures. One request failed; the harness output did not identify it in the console summary. Inspected `d1280__chat-empty.png` and `d1280__activity-tasks.png`; chat title and toolbar are aligned, and task detail is shown in the page while the sidebar list acts as navigation.

## 5. Fact and assumption

- **Fact:** `PageShell` renders `PageToolbar` and no longer invokes GSAP entrance helpers (`apps/desktop/src/components/PageShell.tsx:1-16`).
- **Fact:** `ChatView` renders PageToolbar and `MessageList` assigns `scrollTop` directly for pinned and explicit jumps (`apps/desktop/src/components/ChatView.tsx:59-63`, `apps/desktop/src/components/MessageList.tsx:208-237`).
- **Fact:** `ChatSideBar` still renders the New conversation button and row context actions (`apps/desktop/src/workbench/views/ChatSideBar.tsx:104,113-137`).
- **Fact:** Stage 3 shell checks pass in the observed `check-layout` run; title bar, activity bar, status bar, panels and toast viewport satisfy the Stage 3 acceptance (`docs/DESIGN_SYSTEM.md:14.2`, `apps/desktop/src/workbench/Workbench.tsx:1`, `apps/desktop/src/components/TitleBar.tsx:1`).
- **Assumption:** The single failed visual QA request is an existing fixture/network request; it did not produce a scene failure or console error.

## 6. Not verified or skipped

- The full `check-all.mjs` process was still running when this report was written; its final status is unknown.
- Electron smoke was not run.
- No manual screen-reader walk was run.
- Visual screenshots were spot-checked, not all 227 individually inspected.
- Warm 10k-file test was not rerun alone because it is outside Stage 6 and failed in the documented timing-sensitive package test.

## 7. Leftovers and risks

- **Stage 6 acceptance gap:** UI-003 still needs review of the Tasks, Artifacts, and Memory sidebars before Stage 6 is marked Done. Chat conversation management remains available from row context and keyboard actions.
- **Stage 11:** repair reduced-motion spinner behavior in `styles/motion.css`; reduced/off currently stop rotation and four loading states are detected as static.
- **Build budget:** main JavaScript bundle is 708.45 kB, above the 640 kB target stated in `docs/DESIGN_SYSTEM.md:14.1`.
- `docs/DESIGN_SYSTEM.md` Stage 6 progress remains unchanged because acceptance is not met. Stage 3 was already marked Done and its acceptance checks were verified; no progress row was altered.

## Leftover resolved
- ChatSideBar remains an index with workspace selection and search; it has no New conversation button or hover action buttons.
- New conversation stays in the Chat PageToolbar; conversation rows retain Rename and Delete in the context menu.
- F2 opens inline rename; Delete opens ConfirmDialog; Enter saves and Escape cancels rename.
- Updated sidebar assertions and check-layout selectors for the sidebar creation button and Rename/Delete menu actions.
- Verified: desktop TypeScript check passed; sidebar Vitest file passed (27 tests). The layout script was updated but not run.