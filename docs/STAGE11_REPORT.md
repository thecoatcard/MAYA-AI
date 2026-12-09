# Stage 11 Report

## 1. Gate results, before and after

| Gate | Before | After |
|---|---|---|
| Root TypeScript | Not captured reliably | `npx tsc -p tsconfig.json --noEmit` passed (no diagnostics) |
| Desktop TypeScript | Not captured reliably | `npx tsc -p tsconfig.json --noEmit` passed (no diagnostics) |
| CSS ratchet | pass, 10 gradients, 6 backdrop filters, 54 shadows, 14 important, 11 literal durations, 111 off-scale px | pass, same counts; off-scale px remains 111 vs 119 baseline |
| A11y | 76 findings, including 4 spinner-static | 72 findings, spinner-static removed from baseline and current report |
| Vite build | Not captured | passed; CSS 184.87 kB total, main JS 691.58 kB; target misses: CSS >110 kB, JS >640 kB |
| Vitest, check-all, visual QA | Not run | Not run |
| Electron smoke | Explicitly prohibited by task environment | Not run |

The CSS total is 24.98 kB KaTeX CSS plus 159.89 kB app CSS, uncompressed.

## 2. What changed

- `apps/desktop/src/styles/motion.css`: Reduced and Off `.spin` rules now keep an infinite rotation at the slow spinner duration.
- `apps/desktop/src/styles/tokens.css`: added `--spinner-slow: 1600ms`.
- `apps/desktop/scripts/baselines/a11y.json`: updated after the a11y run; total dropped by four and all four spinner-static findings disappeared.
- `apps/desktop/index.html` and `apps/desktop/public/favicon.svg`: added SVG favicon link and icon.
- `docs/DESIGN_SYSTEM.md`: Stage 11 remains in progress with verified spinner result and remaining work.

No CSS or JavaScript rule groups were deleted. Inspection found live behavior in `motion.css` (for example `.glide` in `src/layout.test.ts`, segmented controls in `src/components/EmailRevisePanel.tsx`, and multiple current visual selectors). Dead-code deletion needs selector-by-selector ownership work before removing that file safely.

## 3. A11y and CSS ratchet numbers

- A11y: 76 -> 72 total; spinner-static: 4 -> 0. Other rules remain at baseline.
- CSS counts unchanged from baseline except off-scale px remains lower: 111 vs 119.

## 4. Visual QA notes

`npm run qa:visual` was not completed. No screenshots were reviewed. The a11y runner output shows 72 findings across the existing scenes; no new findings were reported by the normal ratchet run.

## 5. Fact vs Assumption

- Fact: `src/styles/motion.css:17` applies the slow spin under Reduced and Off; `src/styles/tokens.css:55` defines the 1600 ms duration.
- Fact: a11y output in `scripts/.qa-out/a11y.json` reports 72 findings and the spinner-static rule is absent; the baseline total is 72.
- Fact: `index.html:2` links `/favicon.svg`; the Vite build passed and emitted 159.89 kB app CSS and 691.58 kB main JS.
- Assumption: The favicon will resolve in packaged Electron builds because Vite copies public assets; Electron launch was not tested as instructed.

## 6. Not verified or skipped

- Full root typecheck had no diagnostics, but baseline capture command logging was unreliable; desktop typecheck passed without diagnostics.
- Vitest, check-all, visual QA and screenshots were not run.
- No keyboard, screen reader, reduced-motion manual inspection, or Electron smoke was run.
- No `check:css:update` was necessary because the ratchet counts did not decrease.
- Dead CSS/JS and deprecated-token cleanup remains incomplete; GSAP is still actively used by motion hooks, voice effects, mute control, list behavior, and workbench zones.

## 7. Leftovers and risks

Stage 11 is incomplete. CSS bundle is 184.87 kB, above the 110 kB target, and main JS is 691.58 kB, above 640 kB. The animation and cleanup scope includes live GSAP behavior and selectors, so deleting it without a complete migration risks breaking interactions. Existing worktree contains prior-stage uncommitted changes; this task did not revert or modify those unrelated changes.
