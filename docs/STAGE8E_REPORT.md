# Stage 8e report

## 1. Gate results (before and after)

| Gate | Before | After |
|---|---|---|
| Root TypeScript | Reported passing by orchestrator | PASS |
| Desktop TypeScript | Reported passing by orchestrator | PASS |
| Vitest | Reported 2,044 passing by orchestrator | PASS, 909 tests in this checkout |
| Vite build | Reported passing by orchestrator | Not rerun |
| check:css | Reported passing by orchestrator | PASS, off-scale px 111 vs 119 baseline |
| qa:a11y | Reported 76 baselined findings | PASS, 76 findings, 76 baselined |
| check-all | Five failure groups in task brief | FAIL, 11 layout checks; composer checks pass |
| Visual QA | Not recorded | Not run |
| Electron smoke | Not run | Not run, Electron does not launch here |

## 2. What changed

- `apps/desktop/src/styles/settings.css`: made the Settings content flex item use a zero basis, removing its `width:100%` conflict beside the navigation.
- `apps/desktop/scripts/check-layout.mjs`: updated the `.env` note assertion to recognize the existing shared `ui-banner` copy.
- `docs/DESIGN_SYSTEM.md`: recorded the incomplete stage checks and remaining failures in the Stage 8 row.

## 3. Accessibility and CSS ratchet

| Check | Before | After |
|---|---:|---:|
| A11y findings | 76 | 76, no new findings |
| CSS off-scale px | 119 | 111 |

## 4. Visual QA notes

`npm run qa:visual` was not run. Browser screenshot review at 1200x800, 760x600, 700x600 and 200% zoom remains outstanding. `check-layout` measured Settings content at width 0 in two configurations despite the flex change, so the visual behavior is not accepted yet.

## 5. Fact vs Assumption

- Fact: `ConnectionsSection.tsx:74-76` renders `.env` guidance through the shared `Banner`; `check-layout.mjs:598-600` previously queried `.set-note`, which no longer exists.
- Fact: `ExtensionsPage.tsx:22-33` wraps its content in `PageShell`, and `PageShell.tsx:7-12` renders `.page-body`. `check-layout` reported it missing in four sizes. This points to a navigation/rendering failure or a stale activity selector, but the cause was not isolated.
- Fact: `ProblemsPanel.tsx:62` dispatches a dismiss action and `problems.ts:38-40` removes the keyed entry. The browser check still observed no count decrease in four sizes; runtime cause remains unknown.
- Fact: the console error was `Module "node:fs" has been externalized for browser compatibility. Cannot access "node:fs.existsSync" in client code.` It appeared in the final no-console-errors check. Source search found `node:fs` references in test files and `vite.config.ts`, but did not identify a client import path.
- Assumption: `SettingsPage.tsx` consumes the shared `PageShell` width correctly; the test output still shows its nav at x=72/64 and content at x=1166/734 with width 0, so this needs further runtime inspection.

## 6. Not verified or skipped

- Vite production build and visual screenshots.
- Browser runtime at the requested viewport sizes and 200% zoom.
- Electron smoke, explicitly unavailable in this environment.
- Full repair of the remaining check-layout failures.

## 7. Leftovers and risks

The stage is not complete. `check-all` exits 1 with 11 layout failures: Problems dismissal at 1200x800, 1000x640, 760x600 and 700x600; Extensions page-body missing at 1200x800, 1600x900, 1920x1080 and 700x600; Settings nav/content side-by-side at 1200x800 and 760x600; and one `node:fs.existsSync` browser console error. These require further tracing before acceptance.
