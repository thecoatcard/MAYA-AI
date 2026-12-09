# apps/desktop/scripts

Run everything from `apps/desktop`. The browser scripts need Chrome (`--chrome PATH` or `CHROME_PATH`; default is the standard Windows location) and a Vite dev server. Pass a base URL of a running `vite` (for example `http://127.0.0.1:1420`), or leave it out and `visual-qa`, `a11y-check` and `check-all` start their own server on a free port and stop it afterwards. All of them use the in-memory mock transport (`?mock=1`), never the real sidecar.

| Script | npm script | Purpose |
|---|---|---|
| `check-css.mjs` | `check:css`, `check:css:update` | Strict hard-coded colour guard plus the decoration / off-scale ratchet |
| `unused-css.mjs` | | Report-only inventory of CSS class selectors without a matching whole-token reference in source, HTML or scripts (including tests); common class prefixes/suffixes in template literals are treated as dynamic users |
| `check-layout.mjs` | `check:layout` | Measured layout assertions (about 1,200) in headless Chrome. Arg: base URL |
| `check-composer.mjs` | | Composer behaviour checks. Args: base URL, screenshot dir |
| `check-all.mjs` | `check:all` | css + layout + composer. Arg: base URL (`npm run check:all -- http://127.0.0.1:1420`) |
| `visual-qa.mjs` | `qa:visual` | Screenshots of the audit scenes in five window configs |
| `a11y-check.mjs` | `qa:a11y`, `qa:a11y:baseline` | Accessibility ratchet |
| `lib/cdp.mjs` | | Shared CDP / vite helpers for `visual-qa` and `a11y-check` |

## check-css

Two parts. The colour rule is strict: no `#hex`, `rgb()`, `hsl()` outside theme files (exceptions in `ALLOW`, which may only shrink). The ratchet counts, per CSS file: `gradient(`, `backdrop-filter`, `text-shadow`, `box-shadow` (count only), `!important`, literal `ms`/`s` durations in `transition`/`animation`, and off-scale `px` in padding/margin/gap/border-radius/font-size (scales from `docs/DESIGN_SYSTEM.md` sections 4 and 5: spacing 0/2/4/6/8/12/16/24/32/40/48, radii 0/4/6/8/12/999, font sizes 11/12/13/14/16/20/24). It compares them with `scripts/baselines/css.json` and fails only when a count grows. `tokens.css`/`theme.css` are exempt from the duration and off-scale counts, and `theme.css`, `tokens.css` and `base.css` are compared as one group so splitting a file is not growth.

`npm run check:css:update` rewrites the baseline. It refuses to raise any count (add `--allow-growth` only for a reviewed exception). **The baseline should only go down**: run it after a cleanup and commit the smaller file.

## visual-qa

`node scripts/visual-qa.mjs [url] [--out DIR] [--configs d1280,l1280,d900,d700z,d1920] [--scenes REGEX] [--chrome PATH]`

Configs: `d1280` 1280x800 dark, `l1280` light, `d900` 900x600 dark, `d700z` 700x600 dark at 200% zoom (device scale 2), `d1920` 1920x1080 dark. Scenes: chat empty / markdown / math / approval / tools / plan / question / error / email / progress, panels demo (`demo=panels`), toasts, every activity (plus its drawer side bar below 760 px), the nine Settings sections, Tasks (list, running, mixed with a failing task), Artifacts (list, no results, preview), Memory, Extensions (three tabs, add dialog), status bar menus, context menu, confirm dialog. Output: `DIR/<config>__<scene>.png` and `DIR/manifest.json` (scene, config, file, consoleErrors, failedRequests, note). Default `DIR` is `scripts/.qa-out` (git-ignored). Motion is set to Off so frames are stable. Exit codes: 0 clean, 1 console errors or a scene failed, 2 runner error. A `note` in the manifest means a scene could not reach its state (for example a button was renamed); fix the script rather than ignoring it. Failed requests (such as the missing favicon) are listed but do not fail the run.

Screenshots are for human review; keep them outside git.

## a11y-check

`node scripts/a11y-check.mjs [url] [--baseline] [--quick] [--scenes REGEX] [--out DIR]`

Not axe-core: a reconstruction of the UI audit's scripted pass. Rules are listed at the top of the file (missing names and labels, title-only names, focus indicator on keyboard Tab stops, ARIA role / target validity, rendered contrast 4.5 text and 3 UI, targets under 24 px, spinners under reduced motion). It audits about 25 scenes in dark and light (`--quick`: dark only), dumps the Tab order per page into `a11y.json`, and prints per-rule totals. Findings are keyed `theme|scene|rule|element`. Normal mode fails (exit 1) only on keys that are not in `scripts/baselines/a11y.json`; `--baseline` records the current findings (exit 0). Exit 2 means a runner error or a missing baseline. Update the baseline only after fixes (findings went down) or an intentional rename that changed keys, and review the diff. Note that `contrast-text` skips text on gradients and gradient-clipped text, so it under-reports until Stage 5 removes them.

## Baselines (`scripts/baselines/`)

- `css.json`: per-rule per-file counts. Only goes down.
- `a11y.json`: finding keys. Only goes down.
- `layout.md`: triage of `check-layout` (pass / fail counts and known failures) at the time of Stage 0. Update when a stage deliberately changes pinned values (activity row, title bar, status bar).
