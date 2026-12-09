# Coatcard Desktop: UI audit

Scope: `apps/desktop` (Electron + React 19 + Vite). Audit date 2026-11-18. Read-only: no source file was changed.
Companion document: `docs/DESIGN_SYSTEM.md` (the target) and its migration plan.

## 0. How this audit was done, and what it can and cannot claim

| Item | Detail |
|---|---|
| App state audited | The files on disk at audit time, while another agent was concurrently editing `apps/desktop` (Settings redesign, Connections move, ConfirmDialog portal, taskbar overlap, image paste, task mode selector). Findings that touch that round are marked **Overlap: yes**. Re-verify those after it lands. |
| How it ran | Own Vite dev server on port 1530, `/?mock=1` (the in-memory mock transport). Headless Chrome driven over CDP, own user-data-dir. **Not** run in Electron, **not** against the real sidecar (no API keys were touched). |
| Screenshots | 415 PNGs captured, about 50 read in full. Dark (`coatcard-dark`) and light (`coatcard-light`) at 1280x800, 1920x1080, 900x700, 700x600; extra sets at 150% and 200% zoom, DPR 2 and 2560x1440; a partial high-contrast and solarized pass. They live in the session scratchpad (`.../scratchpad/ua/`), so they are **not durable**; names below (for example `d1280-chat-markdown-35`) are `<d|l><width>-<scene>`. Re-capture with the scripts in section 12. |
| Tools | Static scripts over `src/styles/*.css` and `src/**/*.tsx` (counts, duplicates, unused classes), runtime computed-style sampling over 548 text elements across 7 pages, a scripted accessibility pass (no axe-core was available offline), keyboard and zoom walkthrough, `vite build`, `scripts/check-css.mjs`, `scripts/check-layout.mjs`. |
| Window sizes | The task asked for 700 to 2560 wide. The code sets the Electron minimum to **900x600** (`electron/windowState.mjs:6-7`). 700 CSS px is reachable only through browser zoom (a 1400 px window at 200%) or web mode. "Responsive" in this app therefore means desktop window sizes, high DPI and zoom, not phones or tablets. |
| Not verified | See section 13. |

Severity: **P0** broken or unusable in a plausible situation; **P1** clearly inconsistent, ugly or inaccessible; **P2** polish.
Effort: S under half a day, M half a day to two days, L two to five days, XL more than five.

## 1. Summary

The foundations are better than the surface. The token architecture, theme validation, popover/dialog portalling, keyboard model of the workbench and the check scripts are solid and should be kept. The weaknesses are (a) a decorative styling layer stacked on top (`motion.css`), (b) every feature built from its own one-off controls instead of shared primitives, (c) the same content shown twice in side bar and page, and (d) two real layout and resilience bugs.

Top findings (details in section 3):

1. **UI-001 (P0)** The conversation area collapses to 150 px at 1280x800 and 36 px at the 900x600 minimum window once a turn has run, because the composer dock (about 270-314 px) and an auto-opened 240 px bottom panel take the rest.
2. **UI-002 (P0)** There is no error boundary anywhere. A failed lazy page chunk or a render exception blanks the whole window (seen once: `l700-tasks-list` is an empty page).
3. **UI-003 (P1)** Every activity shows the same content in the side bar and again in the page (Artifacts, Tasks, Memory, Extensions, Activity).
4. **UI-004 (P1)** Decorative layer: 14 gradient declarations, glow shadows, backdrop blur, gradient text, sheen sweep, ambient wash, floating hero, magnetic chips, count-up tickers.
5. **UI-005 (P1)** No shared primitives: 22 button-like classes, about 20 badge/chip classes, 5 search inputs, 5 popup systems, 2 toggle styles, 210 native `title` tooltips and one custom tooltip.
6. **UI-006 (P1)** Off-scale values at runtime: 11 font sizes (including 12.5 and 11.5), 7 font weights (550, 650, 680), 18 distinct padding/gap values (5, 7, 9, 10, 14, 18), 8 radii.
7. **UI-007 (P1)** Reduced motion freezes every spinner into a static ring (`theme.css:165-167`, `motion.css:17`): loading indicators vanish.
8. **UI-008 (P1)** Contrast: light-theme tinted chips measure 3.7-4.4:1; input and control borders are 1.5-1.7:1 in the two default themes (3:1 needed for non-text boundaries).
9. **UI-009 (P1)** Pointer-opened status-bar and context menus do not take focus, so Escape does nothing until the pointer moves away (CDP-observed; verify in Electron).
10. **UI-010 (P1)** At 200% zoom (640x400 CSS px) the activity bar clips the Settings icon and the chat hero collapses to a sliver.

Baselines on disk: `check-css` passes. `check-layout` against my server (full run): 1,215 ok, 36 FAIL: seven "even spacing (48px)" activity bar items and "an MCP error opens the Extensions page" at each of 4 window sizes, a `tc-bar` sibling-height check at 3 sizes, and one "no console errors: useApp must be used inside <AppProviders>" (a render error the script caught once). The tree was being edited concurrently, so treat the failures as unattributed until the script is re-run on a quiet tree. Bundle: main JS 637 kB (197 kB gzip) triggers Vite's 500 kB warning; CSS 142 kB (26 kB gzip).

## 2. Inventory

### 2.1 Surfaces

| Kind | Items | Source |
|---|---|---|
| Shell | Title bar (54 px), activity bar (48 px, 7 activities), side bar (200-520, default 280), editor, right panel (280-560), bottom panel (120 to 70%, default 240), status bar (24 px), sashes, skip link | `workbench/Workbench.tsx`, `Zone.tsx`, `Sash.tsx`, `ActivityBar.tsx`, `components/TitleBar.tsx`, `statusItems.tsx` |
| Activities (pages) | Chat (always mounted via `KeepMounted`), Tasks, Artifacts, Memory, Extensions (Skills / MCP servers / Agents tabs), Activity, Settings (9 sections: General, Appearance, Connections, Files, Agents, Data, Privacy, Shortcuts, About) | `pages/**`, `workbench/Workbench.tsx:44-60` |
| Side bar views | Conversations, Tasks, Artifacts (types + tree), Memory, Extensions, Activity, Settings | `workbench/views/*` |
| Bottom panel tabs | Terminal, Jobs, Problems, Output | `workbench/panels/*`, `builtin.tsx` |
| Right panel tabs | Plan, Task, Preview, Undo | same |
| Status bar items | 13 buttons (workspace, branch, tasks, problems, mode, model, voice, theme, layout x3, bell, backend) plus a mock-data badge | `workbench/statusItems.tsx` |
| Overlays | Popover (portal), ContextMenu (portal), StatusPopover (portal, `.sb-pop`), MentionMenu (portal), ConfirmDialog (portal), image dialog, Toasts (portal), notification list, artifact preview drawer (inline, not an overlay) | `components/*` |
| Chat message types | user bubble, assistant markdown (code, math, tables, task lists, callouts), worklog/steps, tool chips, permission card, plan card, question card, error card, email preview + revise panel, todo panel, mention chips, image tray | `components/*` |

### 2.2 Components and duplicates (static count of `className` use in TSX)

| Family | Distinct implementations found | Notes |
|---|---|---|
| Button | `.btn` (110 uses) with `.small/.primary/.danger`, `.icon-btn` (41; `.sm/.outlined/.on/.danger`), `.win-btn`, `.sb-btn`, `.sb-act`, `.new-btn`, `.act-btn`, `.task-btn`, `.send`, `.link`, `.md-code-btn`, `.mchip-btn`, `.think-btn`, `.q-answer-btn`, `.speak-btn`, `.tp-btn`, `.ws-btn`, `.ext-tab-btn`, `.ab-item` | 22 button-like classes; 42 `border-radius: var(--r-pill)` declarations |
| Chip / badge / pill / tag | `.chip`, `.badge`, `.status-chip`, `.mode-chip`, `.nav-badge`, `.sb-badge`, `.ab-badge`, `.panel-badge`, `.count`, `.src-badge`, `.set-badge`, `.needs-badge`, `.tag`, `.fchip` (+`-n`, `-dot`), `.sb-chip` (+`-n`), `.pn-chip`, `.step-chip`, `.q-chip`, `.rv-chip`, `.em-chip`, `.mchip`, `.tool-chip`, `.tool-pill`, `.mode-pill`, `.voice-pill`, `.rv-pill` | about 26 classes for "small label". Filter chips exist twice (`.fchip` on pages, `.sb-chip` in side bars) |
| Card / row | `.card` (11), `.panel`, `.stat` (6), `.task`, `.ext-card`, `.mem-card`, `.empty-card`, `.err-card`, `.plan-card`, `.hero-card`, `.task-card`, plus row classes `.sb-row`, `.job-row`, `.rv-row`, `.em-row`, `.mm-row`, `.pb-row`, `.set-row`, `.vrow` | `.card` is defined in `pages.css:7`, restyled in `motion.css:31-37`, and used differently by each page |
| Input | `.field` (24), `.art-search`, `.mem-search`, `.pn-search`, `.sb-search`, `.ta-wrap`, 7 native `<select>`, 8 native checkboxes, 0 radios | 5 search inputs with 5 stylings; the Artifacts sort `<select>` renders with the OS arrow |
| Toggle | native checkbox (`accent-color`) in Settings, custom `.switch` in Extensions | two idioms for the same job |
| Segmented / tabs | `.seg` (7), `.segmented` (3, Settings Motion), `.ext-tabs`/`.ext-tab`, `.panel-tabs`/`.panel-tab`, `.view-toggle`, side-bar `Chips` | 6 implementations; only the panel tabs and ext tabs use `role=tab` (3 `tablist`s in total) |
| Popup | `.popover` (Popover.tsx, fixed + portal), `.ctx-menu` (ContextMenu.tsx), `.sb-pop` (StatusPopover.tsx), `.mm` mention menu, notification panel (`.np-*`) | 5 positioning/focus/animation implementations |
| Dialog | `.dlg` (ConfirmDialog), `.img-dlg`, `.drawer` (artifact preview), `.mode-confirm` (inline alertdialog in the mode popover), `.revise` panel | |
| Banner / toast / note | `.toast`, `.notice`, `.set-banner`, `.ext-banner`, `.perm-hint`, `.inline-err`, `.art-note`, `.empty-note`, `.warn` cards | 8 |
| Empty / loading | `.empty-card`, `.empty` hero, `.empty-note`, `.pn-empty` (11 uses), `.panel-empty`, `.mm-empty`, `.np-empty`, `.sb-empty`, `.skeleton-lines`, `.mm-skel-row` | |
| Tooltip | **None.** 210 native `title=` attributes; one CSS tooltip (`.ab-item[data-tip]`, `workbench.css:24-25`) | |
| Kbd | `.mm-keys kbd`, `.ctx-kbd`, `.q-opt` number badges, Shortcuts section | no shared style |

725 distinct static class names appear in TSX; 1,049 class selectors are defined across the CSS (unique per file, summed); 26 inline `style={{}}` blocks (mostly dynamic positioning and `--art` colour variables, acceptable).

### 2.3 CSS statistics (static script)

| File | Lines | KB | `px` literals | var() uses | Notes |
|---|---|---|---|---|---|
| chat.css | 228 | 23.9 | 174 | 402 | 24 px composer radius, 18 px bubble radius |
| features.css | 250 | 22.3 | 171 | 283 | 17 classes unused (all the `conn-*` set, `status-*`, `tone-*`) |
| theme.css | 169 | 15.6 | 83 | 221 | 63 custom properties, the only file with colour literals (48) |
| panels.css | 166 | 15.0 | 77 | 249 | |
| extensions.css | 153 | 13.1 | 103 | 172 | |
| sidebar.css | 117 | 11.6 | 54 | 190 | |
| settings.css | 106 | 10.7 | 48 | 164 | Being rewritten by the other agent |
| motion.css | 124 | 9.5 | 27 | 104 | the decorative layer; 7 of the 14 `!important` |
| email.css | 77 | 8.2 | 94 | 109 | |
| modes.css | 84 | 8.3 | 57 | 132 | |
| markdown.css | 84 | 7.2 | 66 | 101 | 19 unused classes (`tok-*`, `md-callout-*`) |
| workbench.css | 66 | 5.8 | 33 | 73 | |
| composerMenu.css | 60 | 5.8 | 28 | 96 | |
| pages.css | 49 | 4.8 | 69 | 57 | legacy generation: 12 px radii, `10px`/`14px` gaps; no media queries |
| images.css | 30 | 3.3 | 16 | 45 | |
| appearance.css, layout.css, math.css | 27/39/29 | 2.5 each | 32/14/14 | | |
| **Total (18 files)** | 1,858 | about 170 | **1,160** | **2,478** | 1,577 rules; **14 `!important`** (5 in the reduced-motion blanket, 7 in motion.css, 2 in workbench.css); **116 selectors defined more than once**, 59 of them across different files |

Lines are long (one rule per line), so line numbers below are per rule.

Duplicate selectors that matter: `.empty-copy` (chat.css:5, features.css:189-193, motion.css:58), `.chip` (chat.css:9, motion.css:66-67), `.composer` (chat.css:88-94, motion.css:27), `.card` (pages.css:7, motion.css:31-37), `.perm` (chat.css, motion.css, modes.css, email.css), `.bubble`, `.send:hover`, `.q-opt`. The cascade order (`main.tsx` import order) decides the look; moving a file changes the design.

Unused class definitions (not found as substrings in any source file; may include dynamic names, the Connections set is probably being moved by the other agent): `kind-auth, kind-models_auth, kind-network, kind-timeout` (chat), `src-agent, src-project, src-skill, src-user` (composerMenu), `conn-*`, `mode-badge`, `status-done/failed/running`, `testing`, `tone-accent`, `tone-bad` (features), `al-center, al-right, md-callout-*, tok-*` (markdown), `katex-display` (math), `glide-x, orbit-spin` (motion), `card-detail, card-row, two-col` (pages), `sb-section(s)` (sidebar), `bad-ic, ok-ic, warn-ic` (theme), `sash-h, sash-v, zone-x, zone-y` (workbench, probably built dynamically).

### 2.4 Typography actually used (runtime, 548 text elements over 7 pages)

| Property | Values (count) |
|---|---|
| font-size | 13px (141), 12px (120), 12.5px (77), 11.5px (69), 14px (52), 11px (35), 15px (34), 28px (9), 20px (8), 17px (2), 32px (1). **11 sizes**, 3 of them half-pixel. Tokens defined: 11 (`--fs-2xs`), 11.5 (`--fs-meta`), 12, 12.5 (`--fs-status`), 13, 14, 15, 17, 18, 20, 28, plus literals 13px/15px/15.5px/32px in CSS |
| font-weight | 400 (290), 650 (167), 600 (27), 700 (27), 500 (16), 550 (14), 680 (7). **7 weights**; 550/650/680 only exist if the font is variable |
| line-height ratio | 1.55 (423), 1.00 (94, controls), 1.50 (22), 1.10 (9) |
| letter-spacing | 0.84px (61), 0.46px (28), 0.66px (10), -0.56px (9), 0.56px (7), -0.3px (7), -0.64px, 0.72px. 8 values; 0.07em uppercase labels everywhere |
| family | Inter first in the stack (535), Cascadia Code (13). **No `@font-face` and no font file is shipped** (`public/` holds only worklets and `theme-boot.js`); the UI renders in whatever Inter or Segoe UI Variable is installed |

### 2.5 Spacing, radii, shadows actually used

- Padding/gap values (computed, top 18): 8px (471), 6px (295), 5px (201), 12px (174), 2px (168), 1px (138), 10px (133), 4px (110), 3px (62), 14px (56), 16px (53), 7px (24), 20px (15), 24px (14), 18px (13), 9px (8), 11px (4), 34px (2). Only 4, 8, 12, 16, 20, 24 sit on a 4 px grid; 5, 6, 7, 9, 10, 11, 14, 18 and 3 do not. In the stylesheets, `10px` (89) and `6px` (73) beat the token `--s-3` (98) / `--s-1` (75) in frequency.
- Radii (computed): 8px (195), 6px (142), 999px (86), 12px (45), 50% (27), 3px (8), 10px (4), 24px (1) plus compound bubble radii (18/18/6/18). Tokens: 6, 8, 12, 16, pill. Literals outside tokens: 2, 3, 4, 5, 10, 12, 16, 18, 24, 999.
- Shadows (computed): 6 distinct kinds in static view (`shadow-1` on cards, chips and bubbles; inset 1px ring; inset 2-3px accent bar; 24 px glow; one 6/18 shadow); in CSS 11 uses of `--shadow-1`, 10 of `--shadow-2`, 4 of `--glow`, 6 of `--glow-soft`, 9 focus rings `0 0 0 3px var(--ring)`.
- z-index: token scale 1/2/4/20/30/50/100 used consistently; stray `1` (chat.css) and `-1` (motion.css). Good.

### 2.6 Gradients and decorative effects (file:line)

| Where | What |
|---|---|
| `theme.css:62-63` | `--grad`, `--grad-hover` (primary button fill, empty heading, session accents) |
| `theme.css:72` | `--grad-border` hairline gradient used as a border on cards, panels, stats, email preview (`motion.css:31-33`, `motion.css:108`) |
| `theme.css:73-76` | `--glass`, `--glass-strong`, `--wash` (radial accent wash), `--sheen`, `--glow-soft` |
| `theme.css:70` | `--glow` ring + 24 px accent shadow on primary hover, chips, send button |
| `theme.css:78` | user bubble gradient |
| `theme.css:159` | skeleton shimmer gradient; `composerMenu.css:25` and `email.css:38-39` more shimmers |
| `workbench.css:6` | `.editor { background: var(--wash), var(--editor-bg) }`: an accent-tinted glow behind every page |
| `motion.css:25` | title bar vertical gradient |
| `motion.css:27-28` | `backdrop-filter: blur(16px) saturate(1.3)` on the composer; blur(12px) on popovers, jump button, permission bar |
| `motion.css:35, 46-47, 67` | glow shadows on card hover, primary hover, send hover, chip hover |
| `motion.css:43-45` | animated sheen sweep across primary buttons on hover |
| `motion.css:58` | gradient-clipped heading text (`.empty-copy h2`) |
| `motion.css:99-104` | pulsing coloured ring around permission and question cards (box-shadow driven by `--attn`) |
| `motion.css:106-111` | stat tiles with 28 px numbers and gradient borders |
| `motion.css:114` | glow on the streaming caret |
| `components/HeroWorkbench.tsx:85-86, 136-138` | five floating cards plus a breathing radial glow, infinite loops |
| `components/EmptyState.tsx:19-23` | staggered entrance and `magnetic()` chips following the cursor |
| `workbench/intro.ts:9-21` | 0.8 s staggered launch intro over title bar, activity bar, side bar, hero, composer, status bar |

### 2.7 Icons

One icon set in `components/Icons.tsx` (61 exports, plus `workbench/icons.tsx`), 24 viewBox, **stroke width 1.8 fixed**, `stroke-linecap: round`. Used at **9 sizes**: 11, 12 (18 uses), 13 (19), 14 (156), 15 (23), 16 (59), 18 (12), 20 (4), 22 (9). Because the viewBox scales, the rendered stroke is 1.05 px at 14 px and 1.65 px at 22 px, so icon weight is inconsistent. 6 inline `<svg>` literals exist outside the icon files (`HeroWorkbench`, `MentionChips`, `MuteButton`, `StepRow`, `statusItems` x2).

### 2.8 Animation inventory

- CSS: 20 `@keyframes` (spin, pop, shimmer, pulse, fade, rise-in, jump-in, msg-in, bounce, bar, expand, wl-pulse, q-pulse, todo-pop, mm-shimmer, rv-shimmer, conn-pulse, caret, mark-pop, sb-load). Many are neutralised by `motion.css:4-11` because GSAP replaced them (dead code kept).
- CSS durations: tokens `--dur-fast/base/slow` = 120/160/200 ms are used 48/23/3 times, but literals remain: 350 ms (theme-fade), 240, 280, 260, 320, 200, 1/1.1/1.2/1.4/1.6/1.8 s loops, 7 s, 28 s and 35 s (hero orbit). 102 `ease`, 7 `ease-in-out`, one spring `cubic-bezier(.34,1.4,.64,1)`.
- GSAP (`lib/motion.ts`, 26 further direct `gsap.*` calls across 17 files): helpers `fadeUp, popIn, staggerIn, expand, collapse, springPress, installPressFeedback, countUp, magnetic, observeEnter, ghostOut, themeFade`, lazy Flip and ScrollTo. About 10 distinct literal durations (0.1 to 0.5 s), `power3.out` most common, none read from `--dur-*`, although `lib/tokens.ts` exists to do that.
- Page entrances: `PageShell.tsx:8-14` fades the header and staggers every `.page-body > *` by 60 ms on every page switch, plus `observeEnter` on lists.
- Infinite loops while idle on the empty chat: hero card float (2.6-3.8 s, repeat -1), glow breathing (3.4 s), orbit.
- Motion preference: Full / Reduced / Off (`lib/motionPref.ts`) plus `prefers-reduced-motion`. Good design, see UI-007 for the flaw.

## 3. Findings

Format: **ID [priority] title** then *Area*, *Evidence*, *Why*, *Fix*, *Effort*, *Overlap*.

### P0: broken or unusable

**UI-001 [P0] The conversation area is starved by the composer dock and the auto-opened bottom panel.**
*Area*: Chat, all window sizes.
*Evidence*: Measured `.thread` height after one turn ("run the demo work list files", which also starts a terminal command and auto-opens the panel): 1280x800 = **150 px** (dock 271, bottom panel 240, editor 481, page header 60); 1440x900 = 250; 1920x1080 = 430; **900x700 and 900x600 = 36 px** (dock 314 and the dock is taller than the editor at 600). Screenshots `d1280-chat-markdown-35`, `l1280-chat-markdown-70` (about 115 px of visible conversation), `d900-chat-markdown-35` (about 30 px of conversation with "Jump to latest" overlapping), `d1280-chat-panels-demo` and `d1280-rp-undo` (both panels open, about 85 px). The dock stacks: Progress/todo card (stays after completion at "2/2"), "Working folder: ... Manage" line (`Composer.tsx:113`), Manual/Jobs/Undo pills (`ModeBar.tsx`), the composer (58 px, 101 px when wrapped), and the hint line (`Composer.tsx:153`). `lib/workbench/autoOpen.ts:7` opens the panel whenever enabled, not narrow, not visible, not dismissed; it never checks available height. CSS: `chat.css:72` (`.dock`), `chat.css:88` (composer), `ChatView.tsx:61-64`.
*Why*: The core job of the app, reading the answer, gets 6-19% of the window. At the real minimum window (900x600) it is effectively unusable and the dock overflows the editor.
*Fix*: (1) Dock budget: the thread gets at least 45% of the editor height; completed todo/progress collapses to one line (or lives only in the right Plan panel, where it is already duplicated, see UI-016). (2) Move the working-folder note to the composer footer (shown once on an empty conversation, then only in the status bar, where the workspace already is). (3) Fold mode, Jobs and Undo into the composer toolbar or status bar instead of a separate pill row. (4) The hint line appears only while the textarea is focused and empty. (5) `shouldAutoOpen` also requires `editorHeight >= 640` and caps the auto-opened panel at 30% of editor height; never auto-open below that. (6) Pin with a `check-layout` assertion: thread height >= 240 px at 1280x800 after a turn with the panel open, >= 160 px at 900x600.
*Effort*: L. *Overlap*: no (the in-progress round does not touch the dock; it does touch the task mode selector, which is a different surface).

**UI-002 [P0] No error boundary: one failed chunk or render error blanks the whole window.**
*Area*: App shell, all pages.
*Evidence*: `grep ErrorBoundary|componentDidCatch|getDerivedStateFromError` over `src` returns nothing. `Workbench.tsx:50-57` wraps lazy pages in `<Suspense fallback={<PageFallback/>}>` only. During the 700x600 light run the lazy `TasksPage.tsx` chunk failed to load (`TypeError: Failed to fetch dynamically imported module`, an HMR race caused by the concurrent edit) and React logged "Consider adding an error boundary"; screenshot `l700-tasks-list` is a completely empty page. The same failure can happen in production after an update replaces hashed chunks, or from any render exception in 60+ components.
*Why*: Total loss of the UI with no message and no recovery. This is a production-readiness gap, independent of styling.
*Fix*: `ErrorBoundary` component with three scopes: page (inside the editor, "This page failed to load. Retry / Reload app / Copy details"), zone (side bar, right and bottom panels each isolated), root (last resort). For lazy imports, retry once on `ChunkLoadError`-style failures, then show the boundary. Log to the existing Problems/Output feed.
*Effort*: S-M. *Overlap*: no.

### P1: clearly inconsistent, ugly or inaccessible

**UI-003 [P1] Side bar and page repeat each other in every activity.**
*Area*: Artifacts, Tasks, Memory, Extensions, Activity (and partly Settings).
*Evidence*: `d1280-artifacts-grid`: the side bar already has Search, Sort, Types filter (checkboxes) and the file tree; the page repeats Search, Sort, type filter chips, a grid of the same files, and a second Refresh. `d1280-tasks-mixed`: side bar list grouped by status + filter chips + search; page shows the same tasks as cards plus four stat tiles that restate the filter counts, plus a detail pane. `d1280-memory`: side bar lists the 3 memories, page lists them again. `d1280-ext-skills`: side bar items "Skills / MCP servers / Agents" and page tabs "Skills / MCP servers / Agents" with the same counts twice. `d1280-activity`: side bar filters "All events / Tool calls / Tasks / Voice / Errors" and stat tiles with the same five counts. Files: `workbench/views/*SideBar.tsx` vs `pages/*Page.tsx`.
*Why*: Two controls for one state, two places to look, inconsistent counts (see UI-019), wasted width. It is the strongest source of the "dashboard" feel.
*Fix*: Give each side is a role: **side bar = index and navigation** (the list or tree, plus filters), **page = the selected item's content or the primary workflow**. Concretely: Artifacts side bar = tree and type filter only, page = grid/list + preview (remove duplicate search/sort from one of them); Tasks side bar = the list, page = New task form + selected task detail (drop the card list and stat tiles); Memory side bar = list, page = editor/add form; Extensions side bar = the three kinds, page without tabs; Activity side bar = filters, page = timeline (drop the tiles). See the page patterns in `DESIGN_SYSTEM.md` section 12.
*Effort*: L. *Overlap*: partly (Settings only; it already uses one list + one panel and is fine).

**UI-004 [P1] A decorative styling layer sits on top of the token system.**
*Area*: global. *Evidence*: section 2.6 (all file:line). Screenshots `d1280-chat-empty` (gradient heading and button, glow, floating cards), `d1280-tasks-list` (gradient New task button, gradient-bordered stat tiles), `d1280-activity` (stat tiles), `d1280-chat-approved-build`. `motion.css` (loaded last, 124 lines) overrides earlier files rather than being their definition, so `.card`, `.panel`, `.composer`, `.popover`, `.chip` are each styled in two or three places.
*Why*: Competes with content, reads as a generic AI dashboard, costs paint time (backdrop blur, animated box-shadow) and makes the system impossible to reason about.
*Fix*: Remove `--grad*`, `--glass*`, `--wash`, `--sheen`, `--glow*`, `--grad-border` and every consumer; solid accent fill for primary; 1 px solid borders for surfaces; elevation only on floating layers; no gradient text, no sheen, no wash, no blur. Add a `check-css.mjs` rule that fails on `gradient(` outside an allow-list (skeleton only if kept), `backdrop-filter`, `text-shadow`, and any `box-shadow` colour from the glow family. Then fold `motion.css` into the owning files and delete it.
*Effort*: M-L. *Overlap*: no.

**UI-005 [P1] No shared primitives; every feature rebuilt its own controls.**
*Area*: global. *Evidence*: section 2.2 (22 button-like classes, about 26 small-label classes, 5 search inputs, 5 popup systems, 2 toggles, 6 segmented/tab idioms, 8 banner-like classes). Visible in `d1280-settings-appearance` vs `d1280-ext-skills` (two switch looks) and `d1280-artifacts-grid` (native select next to custom chips).
*Why*: Every state (hover, focus, disabled, loading, error) has to be re-implemented and re-verified per control, and most are not (see UI-014).
*Fix*: Build `src/ui/` primitives (Button, IconButton, Input, Select, Checkbox, Switch, Segmented, Tabs, Badge, Tooltip, Kbd, Banner, Field, Skeleton, Spinner, EmptyState, Menu) with one CSS file (`styles/ui.css`), then migrate screen by screen (migration plan in `DESIGN_SYSTEM.md` section 18). Replace the 210 `title=` tooltips on icon buttons with the Tooltip primitive (delay 400 ms, keyboard-focus aware, shows the shortcut).
*Effort*: XL (spread across stages). *Overlap*: partly (the Settings round introduces its own `settings/ui.tsx`, 1.8 kB: fold it in later).

**UI-006 [P1] Typography, spacing and radii are off-scale in practice.**
*Area*: global. *Evidence*: section 2.4-2.5. Examples: `.chip` `padding: 11px 22px` (chat.css:9) then `9px 18px` (features.css:191); `.composer` radius 24 px; `.bubble` 18 px; `.empty-card-icon` radius 16; `.art-icon` radius 10 (`pages.css`); `.empty-copy h2` 32 px (motion.css:58) vs the 28 px token. `font-weight: 650/680` have no effect on a static Segoe UI and are only meaningful with a variable Inter that is not shipped.
*Why*: Inconsistent rhythm is the first thing that separates a hand-built UI from Linear or Vercel. It also makes density tuning impossible.
*Fix*: Adopt the scales in `DESIGN_SYSTEM.md` (sizes 11/12/13/14/16/20/24, weights 400/500/600, spacing 4 px grid, radii 4/6/8/12/pill), codemod the 1,160 `px` literals toward tokens file by file during each stage, and ship Inter variable (woff2, `font-display: swap`) so weights resolve identically on every machine.
*Effort*: L (mechanical but wide). *Overlap*: partly (settings.css).

**UI-007 [P1] Reduced motion turns spinners into static rings.**
*Area*: loading states, accessibility. *Evidence*: `theme.css:165-167` (`.spin { animation: none }` inside `prefers-reduced-motion`), `motion.css:17-18` (same for `data-motion="reduced"|"off"`, plus skeletons). Verified with `prefers-reduced-motion: reduce` emulated while a command was running: 2 `.spin` elements, computed `animation-name: none`, 0 running animations. Screenshot `reduced-motion-running`.
*Why*: A partially drawn static ring looks like a rendering bug and removes the only "busy" cue for users who need reduced motion. Reduced motion means removing large or spatial movement, not all feedback (WCAG 2.3.3 is about motion animation; essential progress indicators are allowed).
*Fix*: Keep a rotating spinner at a slower, small-amplitude rate or replace with a 3-dot opacity pulse; keep an indeterminate progress bar; always pair with text ("Running..."). Define `--spinner` behaviour once in the Spinner primitive; reduced mode sets `animation-duration: 2s` instead of `none`.
*Effort*: S. *Overlap*: no.

**UI-008 [P1] Colour contrast gaps (text on tinted chips in light, borders in both defaults).**
*Area*: accessibility. *Evidence*: computed from rendered styles (light theme): status chip "Done"/"enabled" 3.86:1, `status-chip.tone-accent` 4.22, `mode-chip` "Auto-edit" 3.81, `sb-chip-n` counts 3.74 (4 items on Tasks, 3 on Memory), art-kind "Slides" 4.17, status bar "Ready" 4.24, nav-badge warn 4.34, `src-badge` 4.46 (need 4.5:1 for 11-12 px text). Token math (`src/themes/*.json`): all six themes pass 4.5:1 for primary and secondary text on base, raised and overlay and for statuses on raised (lowest: light `status.info` 4.95; light `syntax.com` on code 4.66). But `border.strong` on `surface.base` is **1.72 (dark), 1.51 (light)**, `border.default` 1.32 / 1.20; only the high-contrast theme reaches 10:1. Input borders use `--border-strong` (`theme.css:90`).
*Why*: WCAG 2.2 SC 1.4.11 asks 3:1 for the boundary of an input when it is the only cue. Inputs are hard to find on the near-black surface (`d1280-memory`: the "Add a memory" textarea has almost no edge).
*Fix*: Add an `input.border` / `control.border` semantic token at 3:1 against its surface (dark about `#5b6a96`, light about `#8a93ad`), keep decorative dividers at 1.3-2:1. Chips: solid tinted fill + text colour chosen from the same hue at 4.5:1 (`color-mix` of status colour 18% over raised, text = status colour mixed 25% toward `text.strong` in dark / `text.primary` in light). Add the pair table to `themes.test.ts`.
*Effort*: M. *Overlap*: no.

**UI-009 [P1] Pointer-opened menus do not take focus; Escape is inert.**
*Area*: status bar menus (workspace, mode, theme, notifications), side bar context menu. *Evidence*: with real CDP mouse events at 1280x800 (theme menu in both motion modes, mode and workspace menus in default motion): after clicking the theme or mode status item, `.ctx-menu` is visible, `focusInMenu: false`, focus stays on the status button, and Escape leaves the menu open (3 of 3 status menus; the sidebar right-click menu leaves focus on the list row). The title bar "More options" `Popover` and the composer mode `Popover` do close with Escape. `ContextMenu.tsx:42-46` focuses the menu in a layout effect right after starting a GSAP `popIn`, and Escape is handled only by the menu's own `onKeyDown` (`ContextMenu.tsx:84-95`), so if the focus call is lost the menu never hears the key. Keyboard activation (Enter on the trigger) was not verifiable because the CDP harness cannot synthesise the click from Enter.
*Why*: Menus must be dismissable with Escape and keep focus management predictable (WAI-ARIA menu button).
*Fix*: Move Escape and outside-dismiss to a document-level capture listener while open (as `Popover` does), focus the menu container after the entrance frame (`requestAnimationFrame`) or without animating visibility, and return focus to the trigger on close. Unify `Popover`, `ContextMenu`, `StatusPopover`, `MentionMenu` on one `Menu` primitive.
*Effort*: M. *Overlap*: no. *Confidence*: medium, re-check manually in Electron.

**UI-010 [P1] Short and zoomed windows: activity bar clips and the chat hero collapses.**
*Area*: shell at 150-200% zoom. *Evidence*: `z-zoom200-1280x800-settings` and `-chat` (640x400 CSS px): the Settings gear sits under the status bar (activity list 7 x 48 = 336 px against 322 px available). `.ab-list` has no overflow handling. The chat hero is a 40 px sliver above the dock. 150% of a 900x600 window (600x400 CSS) shows the same. No horizontal page overflow at any zoom (checked 853x533, 640x400, 600x400, 960x540).
*Why*: Users who need 200% zoom, a common accessibility setting, cannot reach Settings from the activity bar (Ctrl+, still works).
*Fix*: Activity bar scrolls (`overflow-y: auto`, thin scrollbar) with Settings pinned; below 480 px height collapse item height 48 to 40. Hide the hero illustration below 560 px editor height (show only the heading and suggestions), and see UI-001 for the dock.
*Effort*: S. *Overlap*: no.

**UI-011 [P1] Title bar is 54 px and carries controls that duplicate the status bar and activity bar.**
*Area*: shell. *Evidence*: every screenshot. Title bar: wordmark + conversation title, "Voice off" pill, bottom/right panel toggles, mic, theme toggle, overflow menu (whose items are Settings, Activity, Project instructions, Working folder, Hide side bar, Show panel, Show right panel, `titlebar-menu-retry`). The status bar repeats the layout toggles (3), theme, voice, and the activity bar already has Settings. The title bar also has a vertical gradient (`motion.css:25`). 54 px is 6.75% of an 800 px window (VS Code's Windows title bar is about 30 px).
*Why*: Vertical space and attention; three places for the same toggle; the voice pill is the loudest object at the top of every page though voice is optional.
*Fix*: Title bar 36-40 px: sidebar toggle, wordmark/title (once), window controls. Move voice into the composer and status bar, theme and layout into the status bar and a View menu. Remove the overflow menu's duplicates. Note the in-progress taskbar-overlap fix touches window bounds, not this.
*Effort*: M. *Overlap*: partly (taskbar overlap).

**UI-012 [P1] The same title appears three times.**
*Area*: Chat, Tasks, Artifacts, Memory, Extensions, Activity, Settings. *Evidence*: `d1280-tasks-list`: "Tasks" in the title bar, "TASKS" in the side bar header, "Tasks" as the page H1 (60 px header), then a description line. Chat: "demo markdown" in the title bar, the page header and the active session row. The page header (`PageShell.tsx:15`, 60 px) only restates what the activity bar and side bar already say.
*Why*: Three vertical bands (54 + 60 px) before content; low information density.
*Fix*: Page header becomes a 40 px toolbar that carries only context actions (New task, Refresh, filters, selected item title); the title bar shows the app name only; the side bar header names the view. Drop the subtitle paragraph or move it to an empty state.
*Effort*: M. *Overlap*: partly (Settings page header).

**UI-013 [P1] Error card in chat is misaligned and re-uses a generic icon.**
*Area*: Chat error state. *Evidence*: `d1280-chat-error`: the card is 560 px wide and centred in an 816 px column (x 524-1084), while user bubbles are right-aligned and assistant content left-aligned at x 396. The quota error uses an inbox glyph and a yellow left rule; the "Try again in 7s" button is a disabled-looking ghost. `ErrorCard.tsx`, `chat.css` `.err-card`.
*Why*: Errors are the moment users look hardest; the layout reads as an unrelated widget.
*Fix*: Left-align to the assistant column, full column width, banner pattern (status icon, title, message, hint, actions), countdown as text on the primary action.
*Effort*: S. *Overlap*: no.

**UI-014 [P1] Interaction states are incomplete and inconsistent.**
*Area*: global. *Evidence*: counts: `:focus-visible` rules per file (chat 3, extensions 5, modes 5, panels 6, workbench 5, theme 2, most others 0); inputs and the composer textarea have `outline: none` and rely on a wrapper ring (tab walk: `textarea`, search input report `outline: none`; the thread row (`.vrow`) gets a 1 px outline while buttons get 2 px); disabled style is one rule (`opacity: .5`, `theme.css:108`) so disabled buttons keep hover colours elsewhere; no `success` state anywhere except copy buttons; loading state exists on a few buttons (`aria-busy` appears 6 times). Active state is `translateY(1px) scale(.99)` on `.btn` but removed in `motion.css:9`.
*Why*: The brief requires default/hover/focus/active/disabled/loading/success/error on every interactive element.
*Fix*: Primitives own the full state matrix (see `DESIGN_SYSTEM.md`). One focus-ring rule. A test page (`?ui=1`, dev only) that renders every primitive in every state for visual QA.
*Effort*: part of UI-005.

**UI-015 [P1] Touch/click targets below 24 px.**
*Area*: status bar, sidebars, inputs. *Evidence* (WCAG 2.2 SC 2.5.8 target size, 24 px): status bar buttons 20 px high (`sb-btn`, 13 of them), side bar filter checkboxes 13x13 (Artifacts types), search inputs 22 px high, `.link` "Manage" 20 px, `.art-name` 23 px, extension `switch` 38x22.
*Why*: Desktop-only does not remove the accessibility rule; the status bar is the densest offender.
*Fix*: status bar items 24 px tall hit area (padding, not larger text), checkbox 16 px with 24 px label hit area, switch 32x20 inside a 24 px-high hit target, inputs 28 px minimum.
*Effort*: S-M. *Overlap*: no.

**UI-016 [P1] The same feature has three or four entry points.**
*Area*: Jobs, Undo, Plan/Progress, mode. *Evidence*: `d1280-rp-undo` and `d1280-bp-jobs`: Progress 1/3 appears in the chat dock **and** the right Plan panel; Jobs is a composer pill, a bottom tab and a status item; Undo is a composer pill, a right tab and (in `d1280-composer-undo`) a popover; Mode is a composer pill, a status item and Settings; layout toggles are in the title bar, the status bar and the overflow menu.
*Why*: Redundancy adds chrome and makes state (badges) drift.
*Fix*: One canonical home per feature (Jobs: bottom panel + status count; Undo: right panel + command; Plan/Progress: right panel with a one-line chat summary; Mode: composer toolbar, mirrored read-only in the status bar). Remove the others.
*Effort*: M. *Overlap*: partly (the task mode selector).

**UI-017 [P1] Settings: row layout breaks at narrow widths; label/description pattern is inconsistent.**
*Area*: Settings. *Evidence*: `d900-settings-general` (editor 572 px): "When the app opens" has a 150 px empty gap before its control; at 640 px (`z-zoom200-1280x800-settings`) the section list becomes a horizontal strip whose items overflow (measured `.set-nav-item` right edges at 656-1003 px inside a 592 px editor) and "Agents and permissi..." is clipped with no scroll affordance. `d1280-settings-general`: "Show pop-up notifications" bold label runs straight into its description in one line.
*Why*: Settings is the page users open when something is wrong.
*Fix*: Row = label+description left (max 60 ch), control right; below 640 px stack with 8 px gap; the section strip scrolls with fade edges or becomes a select. Description always on its own line.
*Effort*: M. *Overlap*: **yes** (Settings redesign in progress; re-audit after it lands).

**UI-018 [P1] Tasks page: triple listing, count disagreement, stale spinner.**
*Area*: Tasks. *Evidence*: `d1280-tasks-mixed`: side bar chips "Running 0 / Needs input 1" while the page tile says "1 RUNNING" and the status bar "1 running" (a task waiting for input is both). The failed task's detail shows the plan item "Make the change" with an active spinner next to a red Failed badge (`d1280-tasks-mixed`, `d700-tasks-mixed`). The page lists tasks as cards beside a detail pane while the side bar lists the same tasks. `pages/TasksPage.tsx:319-323` (tiles) and `workbench/views/TasksSideBar.tsx`. The spinner may partly be mock data (`mock/mockTransport.ts`), but the renderer should never show a live spinner for a terminal task.
*Why*: Contradictory numbers destroy trust in the queue.
*Fix*: One definition of "running" (state machine in `lib/tasks.ts`, reused by side bar, page and status bar); terminal tasks render in-progress items as "stopped"; see UI-003 for the layout.
*Effort*: M. *Overlap*: partly (task mode selector sits in the New task form).

**UI-019 [P1] Hero empty state: infinite idle animation, gradient heading, pill chips.**
*Area*: Chat empty. *Evidence*: `d1280-chat-empty`, `d1280-hero-settled`; `HeroWorkbench.tsx:85-86` loops forever (float 2.6-3.8 s, glow 3.4 s), `EmptyState.tsx:23` makes chips follow the cursor, `motion.css:58` gradient heading, `chat.css:9` 999 px chips with spring easing. A first-launch intro timeline also staggers the entire shell (`intro.ts`).
*Why*: Constant background animation costs battery and attention for a screen shown many times a day; it is the clearest "AI product" cliche.
*Fix*: Static empty state: one line of text, 4 suggestion rows (left-aligned, 32 px, keyboard-selectable), workspace and mode summary. No illustration, no loops, no intro.
*Effort*: S-M. *Overlap*: no.

**UI-020 [P1] Light theme details.**
*Area*: light theme. *Evidence*: `l1280-chat-approval` (warn card background is a muddy beige from `color-mix` over a warm tint; the `EXEC` tag outline is orange on beige), `l1280-chat-markdown-0` (accent wash tints the top of the editor lavender), `l1280-ext-skills` (tinted chips with 3.9:1 text), `l1280-tasks-mixed`. Light theme otherwise works and is consistent with dark.
*Fix*: remove the wash, use neutral raised surfaces with a 4 px status stripe or icon instead of tinted fills, fix chips per UI-008.
*Effort*: S (follows UI-004/008).

### P2: polish

| ID | Area | Evidence | Fix | Effort |
|---|---|---|---|---|
| UI-021 | Native `<select>` | 7 uses (Artifacts sort, Output filter, ...) rendered with OS arrow (`d1280-artifacts-grid`, `d1280-rp-undo`) | Select primitive (button + listbox) | M |
| UI-022 | Focus ring styles | 2 px outline (buttons), 1 px outline (`.vrow`), 3 px ring + border (composer), pseudo-element (sash) | one ring spec (`--focus-border`, 2 px, offset 2) | S |
| UI-023 | Uppercase tracked labels | letter-spacing 0.84/0.66/0.46/0.56 px on "NEW TASK", "PLAN", "STEPS", status chips, side bar headers | sentence case, 12 px / 600, one label style | S |
| UI-024 | Radius vocabulary | 24 px composer, 18 px bubble, 16 px empty card, 12 px cards, pills for filters | 4/6/8/12/pill per spec | S (in migration) |
| UI-025 | `lib/tokens.ts` drift | `TOKEN_DEFAULTS` says `--statusbar-h: 30px` and `--sidebar-w: 252px`; CSS is 24 px and 280 (`theme.css:34`, `lib/layout/schema.ts`) | regenerate from CSS or delete the fallback table | S |
| UI-026 | `!important` | 14 (reduced-motion blanket, theme-fade, Glide, workbench drag cursor) | acceptable for the first two; remove the Glide ones | S |
| UI-027 | Dead CSS | about 60 unused classes, 20 keyframes of which many are neutralised | delete during each stage; add an unused-class script to `check-css` | S |
| UI-028 | Broken `aria-controls` | `button#ext-tab-mcp`, `#ext-tab-agents` point to `ext-panel-mcp` / `ext-panel-agents` that are not in the DOM when the tab is inactive | render hidden panels or drop `aria-controls` | S |
| UI-029 | Tooltips | 210 native `title` attributes (slow, unstyled, not on keyboard focus) | Tooltip primitive | M (part of UI-005) |
| UI-030 | No command palette | planned in `docs/WORKBENCH_PLAN.md` section 2.4, not present; shortcuts exist for panes and activities | out of scope here, noted as a gap | L |
| UI-031 | Plan doc is stale | `WORKBENCH_PLAN.md` says 2 themes, 11 CSS files, 252 px side bar; reality is 6 themes, 18 CSS files, 280 px | update after the redesign | S |
| UI-032 | Page entrance choreography | every page switch fades the header and staggers 60 ms per block (`PageShell.tsx:8-14`) | instant switch; fade 100 ms at most | S |
| UI-033 | Permission pulse | `--attn` drives a box-shadow ring every frame via GSAP (`motion.css:99-104`), repaint per frame | static 2 px emphasis border + one-shot highlight | S |
| UI-034 | Favicon | `GET /favicon.ico` 404 in web mode (the only console error in 13 scenario runs) | add favicon or `<link rel="icon" href="data:,">` | S |
| UI-035 | Bundle | main chunk 637 kB (197 kB gzip, over Vite's 500 kB limit); a 183 kB shared chunk named `Icons` (it holds more than icons); katex 259 kB (lazy, fine) | split chat vs shell, review what sits in `Icons-*.js`, keep lazy plugins | M |
| UI-036 | Loading state of the side bar | `d1920-chat-empty` caught the shell in its loading frame: skeleton bars in the side bar, empty editor with no placeholder (single frame, harness timing) | editor skeleton (or nothing) so loading frames are not blank | S |
| UI-037 | Memory page | each memory is a bordered card with a source chip and tags (`d1280-memory`); with 50+ items this is a long card stack | notebook list: one row per memory, hairline dividers | M |
| UI-038 | Activity page | 5 stat tiles for 2 events (`d1280-activity`), timeline in a 2 px rail | table-like time-grouped log with a filter in the toolbar | M |
| UI-039 | High-contrast theme | `hc-tasks-list`, `hc-chat-approval`: the high-contrast theme still draws the gradient primary button, the accent wash behind the editor, translucent tinted chips and a 3 px glow ring on the composer; the disabled Start button is at 50% opacity on black | the decorative layer must reduce to nothing in `hc` (UI-004 removes it everywhere); verify with `forced-colors` too | S |

## 4. What is already good (keep it)

- **Three-layer token architecture** (`theme.css:1-8`: `--t-*` theme colours, semantic aliases and derived tokens, non-colour tokens) plus a **validated theme engine** (`lib/theme/schema.ts`, `registry.ts`, `themes.test.ts`) with six themes. Computed contrast of all six palettes passes 4.5:1 for text roles (lowest 4.66). The design system keeps this architecture.
- **`scripts/check-css.mjs`**: passes; colours cannot leak out of `theme.css` and `src/themes`. **`scripts/check-layout.mjs`**: about 200 check sites producing 690+ assertions in one run (sash behaviour, pane overlap at 4 window sizes, row heights, toasts, popovers portalled) in real Chrome. Extend, do not replace.
- **Workbench ergonomics**: sashes with `role=separator`, keyboard resize, persisted sizes with clamping, F6 pane cycling (verified: titlebar > activity bar > side bar > editor > status bar), Ctrl+B / J / Alt+B / Alt+1..7 / Ctrl+, verified working, skip link, roving tabindex in the activity bar, logical tab order (30 stops walked).
- **Overlay engineering**: `Popover` is portalled, fixed-positioned, flips, clamps, follows resize (`Popover.tsx`); `ConfirmDialog`, `Toasts`, `ContextMenu` are portalled; `check-layout` asserts it. `d1280-confirm-dialog` looks right (centred, dimmed backdrop, clear destructive action).
- **Motion preference** (Full/Reduced/Off) respected by GSAP helpers (`withMotion`, `prefersReducedMotion`), lazy plugins, StrictMode-safe `useGSAP`. The structure is right; the amount of motion and the reduced fallback (UI-007) are what to change.
- **Performance groundwork**: windowed side bar lists (`lib/sidebar/windowing.ts`, `VirtualList`), `content-visibility` rows in the message list (`cv`), lazy KaTeX and page chunks, `container-type` on the composer.
- **Permission card pattern** (`d1280-chat-approval`): risk tag, the exact command in mono, Allow once / Always allow `<prefix>` / Deny, keyboard shortcuts on question options (1-9, Esc). Clear and honest; restyle, do not redesign.
- **Copy**: specific, honest microcopy ("Nothing from a project runs until you approve it", "Showing the first part of the file", "mock data" pill so demo data is never mistaken for real data).
- **Status bar** with priority-based collapse (`lib/workbench/statusFit.ts`), counts and tones; the idea is right, only the sizing (UI-015) and the redundancy (UI-016) need work.
- **Artifact type colours** (`--kind-*`) are functional colour: keep, but mute the icon tile background.
- **Markdown/code/math/table rendering** reads well in both themes (`d1280-chat-math`, `l1280-chat-markdown-35`).

## 5. What looks generic or "AI dashboard", with concrete replacements

| Pattern | Where | Replace with |
|---|---|---|
| Gradient primary buttons with sheen sweep | `theme.css:139-140`, `motion.css:43-47` ("New conversation", "New task", Start, Send) | Solid `--accent` fill, 1 px darker border, 8 % lighter on hover, no animation beyond colour |
| Gradient-bordered cards, stat tiles, panels | `motion.css:31-37, 108` | 1 px `--border` on `--panel`, no hover glow; hover only changes border colour to `--border-strong` |
| Four big-number stat tiles with count-up tickers | `TasksPage.tsx:319-323`, `ActivityPage.tsx:21-23`, `motion.css:106-111` | Inline summary text ("1 running, 1 needs input, 1 done") in the toolbar; counts live in the filter control; no tickers |
| Gradient heading text + floating-card hero with glow | `motion.css:58`, `HeroWorkbench.tsx` | Plain `--fg-strong` 20 px heading, 4 suggestion rows, no illustration |
| Pill chips that float toward the cursor | `EmptyState.tsx:23`, `chat.css:9` | Left-aligned suggestion list (rows, 32 px, hover background) |
| Ambient accent wash behind every page | `workbench.css:6`, `theme.css:74` | Flat `--editor-bg` |
| Glassmorphism (blur) on composer, popovers, jump button | `motion.css:27-30` | Solid `--panel` / `--panel-2`; blur removed |
| Glow shadows and 24 px accent halos | `--glow`, `--glow-soft` | Removed; elevation only for floating layers |
| 24 px pill composer and 18 px bubbles | `chat.css:32, 88` | 8 px radius composer (full-width, border-only), user message as a quiet filled block (`--panel-2`), assistant text on the canvas |
| Pulsing attention ring | `motion.css:99-104` | Static 2 px left border in the status colour |
| Uppercase tracked micro-labels everywhere | 8 letter-spacing values | Sentence case 12 px / 600 labels |
| Coloured left rules on every card | `.task`, `.ext-card`, `.session.active` inset bars | Status dot + text; selection = background + 2 px accent bar on list rows only |
| Orbiting / floating idle animation | hero, `orbit-spin` | None |
| Staggered entrance on every page switch and a launch intro | `PageShell.tsx`, `intro.ts` | Instant; at most a 100 ms fade |

## 6. Responsive audit (desktop window sizes, DPI, zoom)

| Check | Result |
|---|---|
| Real window minimum | 900x600 (`electron/windowState.mjs:6-7`). `WORKBENCH_PLAN.md` still says to revisit; the brief says about 700. Reaching 700 CSS px needs zoom. Decide explicitly and set both Electron and `check-layout` sizes |
| Side bar auto-hide | The side bar collapses to an overlay below about 760 px (works: `d700-*` screenshots). At 900 px the 280 px side bar leaves a 572 px editor |
| Horizontal overflow | None at the document level at 853x533 (150%), 640x400 (200%), 600x400, 960x540, 1280x800 DPR 2, 2560x1440 |
| Vertical squeeze | The defect class is vertical, not horizontal: UI-001 (dock) and UI-010 (activity bar, hero) |
| 1920x1080 | Fine: the 820 px chat column and the 1100/1280 px page columns centre, leaving 300-480 px dead gutters (`d1920-tasks-mixed`). Acceptable; consider a 1440 px max for data pages |
| 2560x1440 | Fine structurally (`z-w2560-*`); text stays 13-14 px, so very large monitors look sparse; no density option |
| DPR 2 | Crisp; hairline borders at 1 px are legible; icon stroke weight issue (UI-006 / 2.7) visible at 14 px |
| Zoom 150%/200% | Layout holds, text stays readable, see UI-010 |

## 7. Accessibility audit

Method: scripted checks over the 7 pages in dark and light (visible interactive elements only), tab walk of 70 stops on Chat, computed-style contrast, emulated reduced motion. Axe-core was not available offline, so this is not a conformance claim.

| Check | Result |
|---|---|
| Accessible names on buttons, links, role=button/tab/menuitem | 0 failures on all 7 pages in both themes. Icon-only buttons carry `aria-label` |
| Form labels | 0 unlabeled inputs; search boxes use `aria-label` (placeholder-only fields: none) |
| Roles and ids | 0 invalid roles, 0 duplicate ids; 2 broken `aria-controls` (UI-028) |
| Heading structure | one H1 per page (the page title) but the side bar title is an H2 before it (`H2:Tasks, H1:Tasks`) and Settings has H1 > H2 > H3 consistently; the always-mounted Chat is excluded from the accessibility tree while another page is shown (my visibility filter did not see its headings), not verified with a screen reader |
| Landmarks | `nav` (activity bar), regions for the side bar views, `main`-like editor with a skip link; `role=log` on the conversation |
| Contrast (rendered) | dark: only gradient-backed text could not be sampled (buttons, heading), no real failures found; light: 10 items between 3.7 and 4.5:1 (UI-008). The composer placeholder uses `--dim` (7.5-8:1 dark, 5.8-6.2:1 light, pass) |
| Focus visibility | 2 px accent outline on buttons, chips, activity items, skip link; inputs, textarea and sashes use other indicators (box-shadow on a wrapper, pseudo-element); `.vrow` rows 1 px |
| Tab order | skip link, title bar, activity bar, side bar, sash, editor (chips, mode pill, composer), status bar. Logical; `F6` pane cycling verified. The sash is a tab stop (expected for a focusable separator) |
| Keyboard flows verified | Ctrl+B, Ctrl+J, Ctrl+Alt+B, Ctrl+Alt+2, Ctrl+, , F6 x5, Shift+Tab mode cycle inside the composer, Enter to send, Escape closing the title bar popover and the composer mode popover |
| Keyboard flows **not** verified | Enter/Space activation of buttons (the CDP harness cannot dispatch it faithfully), menu arrow navigation, dialog focus trap and focus return (see UI-009), drag and drop, voice push-to-talk |
| Reduced motion | `prefers-reduced-motion` honoured by CSS and GSAP; spinner flaw UI-007; no CSS animations running at idle under either preference (the GSAP loops in the hero are invisible to `document.getAnimations()`, so they were not measured) |
| Target size | UI-015 |
| High contrast | `high-contrast` theme exists; contrast math passes; screenshots `hc-*` captured only partially; `forced-colors` rules exist in 4 CSS files but were not exercised |
| Colour-only cues | Status chips pair colour with text; task status uses icon + text; artifact types use colour + text; OK |

## 8. Console, network, performance

- Console: across all runs the only error/warning entries were `favicon.ico` 404 (UI-034) and the React/dynamic-import failure behind UI-002. No React key, act or hydration warnings, no CSP violations in dev mode.
- Failed requests: only the favicon. `net::ERR_ABORTED` entries are navigation cancellations by the harness.
- Build: `vite build` 2.9 s. JS: `index` 637 kB (197 gzip), `katex` 259 kB (78 gzip, lazy), shared `Icons` chunk 183 kB (66 gzip), `ExtensionsPage` 45 kB, `SettingsPage` 42 kB, `Flip` 24 kB; CSS `index` 142 kB (26 gzip), KaTeX CSS 25 kB, 20+ KaTeX font files (woff2 and woff and ttf, lazy).
- Rendering concerns (inspection only, no profiler run): (1) `backdrop-filter` on the composer and popovers over a scrolling thread; (2) per-frame `box-shadow` animation on permission/question cards (`--attn`); (3) infinite GSAP loops on the empty chat; (4) streaming markdown re-parse per delta (`lib/markdown.tsx`, 20 kB, with streaming tests) and `CountUp` tickers in the worklog (`WorkLog.tsx:73`); (5) staggered entrance animations on long lists via `observeEnter`. Positives: windowed side bar lists and `content-visibility` message rows. Long-list thread virtualisation and a streaming frame-time measurement are not done.

## 9. Page-by-page notes

| Page | State | Main issues |
|---|---|---|
| Chat empty | `d1280-chat-empty`, `l1280-chat-empty` | UI-019 hero; folder line, pills and hint around the composer (UI-001); gradient button in the side bar |
| Chat conversation | `d1280-chat-markdown-*`, `d1280-chat-tools-*`, `d1280-chat-math`, `d1280-chat-progress` | UI-001; user bubble gradient/18 px; "Jump to latest" gradient pill over content; worklog (`Working on it`) mixes thinking text into the thread; code, table and math rendering good |
| Approval / plan / question / error / email | `d1280-chat-approval`, `-plan`, `-question`, `-error`, `-email` | Cards are clear but each uses its own radius, border, tag and button styles (UI-005); pulsing ring (UI-033); error card misaligned (UI-013); the question card's "Answer" button sits top-right while "Skip" is bottom-left (two primary zones) |
| Tasks | `d1280-tasks-*` | UI-003, UI-018, gradient tiles, New task button duplicates the form below it |
| Artifacts | `d1280-artifacts-*` | UI-003; native select; preview drawer shows "No preview for this file type" in a nested bordered box inside a bordered drawer (card in card); good type colours |
| Memory | `d1280-memory*` | UI-003, UI-037; textarea border contrast (UI-008) |
| Extensions | `d1280-ext-*` | UI-003 (tabs twice); warning callout inside a card inside a card in the New agent form (`d1280-ext-agent-new`); two toggle idioms; counts as pill badges everywhere |
| Activity | `d1280-activity` | UI-003, UI-038 |
| Settings | `d1280-settings-*`, `d900-settings-*` | UI-017; every section is a bordered card (cards-in-page pattern); Connections is a long stack of nested bordered boxes. **Overlaps the in-progress round** |
| Panels | `d1280-bp-*`, `d1280-rp-*` | Tabs are consistent and compact (good); UI-016; native select in Output; Jobs row has a text-only "Hide output" and a boxed Stop button in different styles |
| Status bar and menus | `d1280-sb-*` | UI-009, UI-015; popovers sized and shadowed consistently with each other (good) |
| Dialogs | `d1280-confirm-dialog`, `d1280-ctx-menu` | Visually correct; context menu focus UI-009. **ConfirmDialog portal overlaps the in-progress round** |

## 10. Overlap with the in-progress round (re-verify after it lands)

| Round item | Related findings |
|---|---|
| Settings sections redesign | UI-017, part of UI-003/005/006 (`settings.css`, `pages/settings/*`) |
| Connections move into Settings | `conn-*` classes show as unused in `features.css` (UI-027, possibly already migrated) |
| ConfirmDialog portal | Confirmed portalled on disk (`ConfirmDialog.tsx:2,32`); `check-layout` asserts it; nothing further found |
| Taskbar overlap | UI-011 (title bar height) is separate; the overlap concerns window bounds |
| Image paste | Not exercised (no image paste path in mock); `images.css` and `Images.tsx` are inventoried only |
| Task mode selector | UI-016, UI-018 (the New task form is where it lives) |

## 11. Risks and sequencing notes

- Fix the two P0 items before any visual work; they are independent of styling and make every later screenshot comparison meaningful.
- `scripts/check-layout.mjs` and `layout.test.ts` pin activity bar row height, side bar row heights (28-32) and pane minimums; any density change must be reflected there in the same commit.
- The cascade order in `main.tsx` is load-bearing (UI-004, section 2.3); split and delete, never reorder.

## 12. How to reproduce the captures

Scripts used (session scratchpad, plain Node over CDP, no dependencies beyond Node 22+ `WebSocket`): `cdp.mjs` (launch Chrome with `--headless=new`, own `--user-data-dir`, device metrics override, screenshot), `chatscen.mjs`, `pagescen.mjs`, `a11y.mjs`, `kbzoom.mjs`, `measure.mjs`, `runtime.mjs`, `cssstats.mjs`, `inv.mjs`, `themecontrast.mjs`. They are not in the repository (only two documents were allowed); the design system plan proposes adding a `scripts/visual-qa.mjs` in Stage 0. Mock triggers worth knowing: send "demo markdown", "math", "run the build" (approval + terminal + job), "make a plan", "ask me", "email me", "progress", "panels demo", "bquotab" (quota error), and a task prompt containing "fail".

## 13. Not verified

- Anything in real Electron: window chrome and controls, title bar drag region, DPI scaling on a physical high-DPI display, taskbar overlap, native file dialogs, OS font fallback (the machine's installed fonts decide how "Inter" renders; no `@font-face` is shipped).
- The real sidecar (`dev:web`): mock data only. Real streaming speed, long conversations (hundreds of messages), large artifact folders and real error payloads were not tested.
- Screen reader behaviour (NVDA, Narrator), forced-colors mode, voice features, drag and drop, image paste.
- Keyboard activation of menus and dialogs (harness limitation); UI-009 needs manual confirmation.
- Performance: no profile, no frame-time or memory measurement; section 8 lists hypotheses only.
- The four non-default themes (`dark-modern-like`, `solarized-dark-like`, `monokai-like`, `high-contrast`) were checked by contrast arithmetic and a few screenshots only, not page by page.
- Other agent's work in progress: any finding marked overlap may already be fixed on disk by the time this is read; the 36 `check-layout` failures may be caused by it.

## 14. Maya AI startup and voice follow-up (2026-11-21)

- REA captured the mock workbench at 900×600 (`ev_4179c4bb01d83316d074adca250784060ea36094759fa30ae474f11824262da9`). It also inspected the Electron main and preload sources (`ev_7a1f998fb12af3f774f0f33de05ca954389ff52be2d90ff652aefa2a680cd052`). The Electron analysis establishes static API and IPC relationships only.
- Source review found that Live voice opened the mic before backend acknowledgement, a released push-to-talk key could be missed during setup, and concurrent incoming chunks could initialize multiple playback contexts. The renderer now waits for acknowledgement, cleans up cancelled microphone work, and shares one playback setup.
- The workbench now ignores global navigation shortcuts while a modal is open, skips hidden or inert focus targets, and renders the shell without the launch animation or unused scroll plugin.
- REA verified the built guide at 700×600 with reduced motion (`ev_26415053edaff13bdb5de4a24655dc8e01925e5629aefeb32b9e3c4577a3e942`). Playback, stop, dismissal and reopening from Settings passed. The narration was served locally, with HTTP 206 on the media request. The browser scenario used mock data and did not exercise a real Gemini Live session.
