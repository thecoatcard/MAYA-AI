# check-layout baseline (Stage 0)

Command: `node scripts/check-layout.mjs <vite url>` against the working tree on 2026-11-18 while the Stage 1 (tokens) agent was editing `src/styles/*` concurrently. Two full runs on a private vite server.

| Run | ok | FAIL |
|---|---|---|
| 1 | 1295 | 2 |
| 2 | 1297 | 0 |

Consistent failures (failed in both runs): **none**. The audit's 36 failures (seven "even spacing (48px)" activity bar checks, "an MCP error opens the Extensions page" at 4 sizes, `tc-bar` sibling heights, one `useApp` render error) no longer reproduce.

Flaky (failed in run 1 only, so not triaged as product bugs):
- `1200x800` and `1000x640` "chat: thread scroll position preserved across activities (40 -> 97 / 112)". The assertion shrinks the window to 340 px high and sets `scrollTop = 40`; the script already carries a Stage 1 note that the mock thread got shorter with 13 px text. Likely cause: the thread is close to the near-bottom auto-follow zone after a layout settles, so the position is sometimes re-pinned to the bottom. Probably timing/threshold sensitivity of the assertion, not a product bug. Not edited. If it reappears after Stage 1/5, make the probe height-independent.

Transient environment failure seen in two earlier partial runs: the page showed the ErrorBoundary card with `useApp must be used inside <AppProviders>` (also seen once by the audit). It happens when vite hot-reloads `workbench/appContext.tsx` while files are being edited concurrently (stale context module), not on a quiet tree. Re-run if `ab-items=0` appears in a FAIL line.

A full run takes roughly 15 to 20 minutes on a loaded machine.

## Stage 3 (shell chrome) pin changes

Deliberate edits to `check-layout.mjs` (same assertions, new hooks): activity bar no longer has a Glide pill, so the glide position checks were replaced by "20px icons and a 2px accent bar on the active item"; bottom panel tabs are the Tabs primitive (`.ui-tab.is-on`, 2px underline instead of `.panel-glide`, `data-tab` kept); toasts are the ui `ToastViewport` (`.ui-toasts`, `.ui-toast`, dismiss button by aria-label, action `.ui-btn--link`, role=status/alert instead of an aria-live container). Status bar stays 24px and its controls are now 24px high. The status bar row fits against `clientWidth` (edge margin moved from padding to a transparent border).
