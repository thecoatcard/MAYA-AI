# Coatcard Workbench Plan (VS Code-style restructure)

Scope: `apps/desktop` (Electron + React 19 + Vite, GSAP, zod JSON-RPC sidecar). Analysis 2026-11-17. Plan only; no source changed.

## 1. Current state

### 1.1 Structure
| Area | Today | Coupling / notes |
|---|---|---|
| `App.tsx` (213 lines) | Owns `page` (useState), `sidebarOpen`, `workspaceOpen`, `useChat/useMode/useJobs/useTasks/useTaskInbox/useCheckpoints/useVoice/useWorkspace/useTheme`, narrow detection, intro timeline, sidebar Flip animation, all session/workspace callbacks | God component. Routing = `page === "x" && <X/>` in one `<main>`; switching unmounts the page. `useChat` lives in App, so chat data survives, but `ChatView` local `draft` is lost. `playIntro()` and `ghostOut` target class names (`.titlebar > *`, `.sidebar .nav-item`, `.chat > .page-header`, `.empty .workbench`), so markup moves break them. |
| Shell | Grid `54px 1fr 30px` (title/body/status); `.body` flex: `Sidebar` (fixed 252px) + `main.main` | No resizing anywhere. Sidebar mixes workspace picker, New, search, conversation list and the 7-item nav. |
| Narrow | `useNarrow()` = `matchMedia(max-width: 899px)`; `.narrow .sidebar` = overlay + scrim | Electron `MIN_WIDTH` is 900 (`electron/windowState.mjs`), so `.narrow` only fires in web/dev or zoom. Use container width instead. |
| `TitleBar` | Frameless drag region, `win_*` IPC controls, title, voice pill, theme toggle, sidebar toggle | Good base; add command center. |
| `Sidebar` | Workspace popover, New, search, sessions (rename/delete), nav with `Glide` pill + badges | Props are plain callbacks (low coupling): splits cleanly into nav vs history. |
| `ChatView` | Header, `EmptyState`/`MessageList`, `.dock` (PlanCard, PermissionCards, `TodoPanel`, `Composer`) | `ModeBar` (mode, Jobs, Undo) is injected into Composer as `toolbar`. Todos/plan/jobs are right/bottom panel candidates. |
| Pages | `PageShell` (60px header + body, GSAP entrance), lazy; Tasks/Artifacts/Extensions already list+detail two-pane | Each page draws its own header: double headers inside tabs. Two-pane pages map to side bar + editor. |
| `StatusBar` | 30px: backend state, mock badge, voice status | Needs workspace, mode, model, mic, notifications. |
| Popover / ConfirmDialog | Local absolute `.popover`; modal with focus trap | No portal, context menu, palette, or shortcut registry (only Composer Ctrl+Enter and voice push-to-talk keydown). Absolute popovers will clip in resizable panes. |
| Name clash | `components/Workbench.tsx` is the animated empty-state hero | Rename to `HeroWorkbench` in Stage 0. |

### 1.2 Motion
`lib/motion.ts` + `hooks/useMotion.ts` + `components/Motion.tsx` (Glide): Motion pref Full/Reduced/Off in localStorage (`withMotion(full, reduced)`, `prefersReducedMotion()`, `motionDuration()`, `subscribeMotion`), lazy Flip/ScrollTo, helpers `fadeUp/popIn/staggerIn/expand/collapse/ghostOut/themeFade/observeEnter/installPressFeedback`, hooks `useEnter/usePresence/useCollapse`, StrictMode-safe via `useGSAP`. Reuse as is. Gaps: no Draggable, and CSS (`--ease`, `--t-*`) and GSAP (literal `power3.*`, seconds) do not share easing/duration tokens.

### 1.3 Styling / tokens
- 11 CSS files, ~1245 lines. `theme.css` defines **84 distinct custom properties**: ~57 colour/shadow/gradient tokens set in BOTH `[data-theme=dark]` and `[data-theme=light]` (themeable), and 27 theme-independent (radii 5, spacing 6, font sizes 7, line-heights 2, fonts 2, durations 3, easings 2).
- Only two themes, hard-wired to `data-theme` values `dark|light`; `useTheme` stores `light|dark|system`.
- Hex/rgba literals outside `theme.css` are few (`features.css` 4, `email.css` 4, `extensions.css` 2, `modes.css` 1, `EmailRevisePanel.tsx` 1). The real debt is **hard-coded sizes**: `layout.css` (54/30/252/36/40/42/60px, literal 15/12.5/11.5px fonts), px-literal counts `chat.css` 104, `features.css` 101, `extensions.css` 76, `email.css` 42, `modes.css` 40. `.nav-item` height 40px is duplicated in `layout.css` and `motion.css` (`.nav-glide`) and pinned by `layout.test.ts`.
- `theme.css` also duplicates derived values (`--grad`, `--glass`, `--wash`, `--glow`) as raw rgba in both blocks.
- Missing IDE tokens: activity bar, side bar, title bar, status bar, tabs, panel, sash, list, input, terminal, focus border, density, `--z-*` (z-index literals 20/30/50).
- `prefers-contrast: more` overrides exist but no real high-contrast theme.
- Startup flash: `data-theme` set in a `useEffect` after first paint; `main.mjs` `backgroundColor: "#0b0d12"` differs from dark `--bg` `#0a0e1b`.
- Persistence today: localStorage `coatcard.theme`, motion pref, `coatcard.artView`, extensions tab; Electron `window-state.json`. No layout state.

### 1.4 Blockers for moving panels
1. No "view" concept; pages mount only in `.main`, `page` state in App.
2. Chat is special-cased (not lazy, ~15 props); `draft` is local.
3. `Sidebar` hard-wires nav + history; intro/ghostOut depend on `.sidebar/.main/.body`.
4. Duplicate page headers.
5. `scripts/check-layout.mjs` indexes `.nav-item` by position (0..6 = Tasks..Settings); `layout.test.ts` pins nav CSS in `layout.css`/`motion.css`. Both need rewriting.
6. `.narrow` is media-query based and wired to `setSidebarOpen`.
7. No portal root for overlays.

## 2. Target architecture

### 2.1 Workbench anatomy
```
TitleBar (menu/command center | window controls)           existing, extend
+----+-----------+--------------------------+-----------+
| A  | Side Bar  | Editor area (tabs: Chat, | Right     |
| c  | per       |  Task, Artifact, pages)  | panel     |
| t  | activity  +--------------------------+ (Plan,    |
| .  |           | Bottom panel (Jobs/      | Todos,    |
|    |           |  Output/Activity)        | Preview)  |
+----+-----------+--------------------------+-----------+
StatusBar (workspace | mode | backend/model | mic | bell)
```
| Part | Exists? | Plan |
|---|---|---|
| Title bar | Yes | Keep drag region; add command-center button, layout toggles; theme toggle moves to palette/status bar. |
| Activity bar | No (nav inside Sidebar) | 48px rail: Chat, Tasks, Artifacts, Memory, Connections, Extensions, Activity top; Settings bottom. Reuse `Glide` indicator and `badges`. Clicking the active icon toggles the side bar. |
| Side bar | Partly | Per-activity views: Chat = workspace picker + New + search + history; Tasks = task list; Artifacts = file list/filters; Extensions = Skills/MCP/Agents tree; Settings = section list; Memory/Connections/Activity = simple lists. |
| Editor area | Partly (`.main`) | Tabs: `chat`, `task:<id>`, `artifact:<path>`, `page:<id>`. Lazy pages retained; `PageShell` header becomes slim tab toolbar. |
| Right panel | No | Plan, Todos, Artifact preview, Task detail. Default hidden; auto-reveal on a new plan. |
| Bottom panel | No | Jobs (from ModeBar), Output (`OutputsContext`), Activity feed (Problems-style: errors/needs-input), Tasks output. Default hidden. |
| Status bar | Thin | Left: workspace (click = picker), backend, mode (click = cycle). Right: model, mic/mute, notifications, theme, zoom. |
| Command palette, context menus | No | See 2.4. |

### 2.2 What "draggable" means (recommended scope)
| Tier | Feature | Decision |
|---|---|---|
| T1 | Drag sashes to resize; double-click reset; drag under min snaps to collapsed; keyboard arrows | Yes (Stage 1) |
| T2 | Drag to reorder editor tabs and activity icons; hide/show icons via context menu | Yes (Stage 5) |
| T3 | Drag a view (Todos, Jobs, Activity, Plan) between side bar / right panel / bottom panel with drop overlay | Yes (Stage 5), only for a registry of movable views |
| T4 | Free docking tree, arbitrary editor splits | No in v1 (docking tree = large state/test surface; chat is single-stream) |
| T5 | Detach to OS windows | No (`rpc_send` guard and sidecar assume one window) |

**Layout model: fixed zones, not a docking tree.** Zones `activityBar, sideBar, editor, rightPanel, bottomPanel` have fixed topology; zone contents are data (ordered view ids + active view). Covers ~95% of VS Code use, keeps landmarks stable, persistence and migration trivial. A tree (dockview/flexlayout style) needs every view remount-safe anywhere.

### 2.3 Layout engine decision
| Option | Size (min+gz, reported) | A11y | GSAP compat | Persistence | React 19 | License | Verdict |
|---|---|---|---|---|---|---|---|
| **In-house sash + zones** (~500 LOC) | 0 deps | We implement `role=separator`, aria-value*, arrows/Home/End | Full, we own DOM and tween only on toggle/release | Own schema (needed anyway) | n/a | n/a | **Recommended** |
| react-resizable-panels | ~10.5 KB (3rd-party report, v4.10) | Good (separator, keyboard) | OK via imperative API; inline flex-grow fights tweens | autoSave to localStorage; zone/view model still ours | Peer 18/19 | MIT | Fallback; only replaces sashes |
| allotment | ~25 KB | Weaker | Own DOM | Manual | Works | MIT | Skip |
| dockview | ~60 KB+ | Mixed | Own drag layer fights Flip | JSON built-in | 19 | MIT | Overkill (tree model) |
| flexlayout-react / rc-dock | ~40-50 KB | Weak | Own DOM | JSON | Less active | MIT | Skip |

Caveat: figures come from aggregator pages via web search; versions conflict between sources (4.12.x-4.14.x for react-resizable-panels) and none were confirmed on the npm registry. **Pin nothing from this document.** If the fallback is used: `npm view react-resizable-panels version time`, pick an exact version at least 14 days old, commit lockfile, `pnpm audit`.

Why in-house: we need zone/view/tab persistence and move logic regardless (a library replaces ~150 lines); GSAP must own sizes on toggle; zero supply-chain/bundle cost under strict CSP; existing patterns (`useGSAP`, Glide, `usePresence`) match. Use GSAP `Draggable` (lazy-loaded like Flip, in the free package) only for tab/view dragging; sashes use pointer events + `setPointerCapture`.

Implementation notes:
- `useSplit`: pointerdown -> capture; during drag write `--sb-w/--rp-w/--bp-h` on the workbench root in `requestAnimationFrame` (no React state per frame); commit to the store on pointerup. Grid: `grid-template-columns: var(--ab-w) var(--sb-w) minmax(0,1fr) var(--rp-w)`; collapsed = 0.
- Sash: 4px visible, 8px hit slop, token colours `--sash-idle/hover/active`.
- Limits: side bar 180-480 (default 280), right 240-560 (320), bottom 120px to 70% of column (240), editor min 360. Snap-collapse when dragged below 50% of min.

### 2.4 New primitives
- `lib/commands.ts` registry: `{id, title, category, keybinding?, when?, run}`; one source for palette, menus, shortcuts, status bar actions. One capture-phase `keydown` listener (`useKeybindings`).
- `CommandPalette` (Ctrl+Shift+P commands; Ctrl+P quick open sessions/tasks/artifacts); in-house fuzzy match (~40 lines).
- `PortalRoot` + `--z-*` scale; rebuild Popover/ConfirmDialog on it (flip/reposition).
- `ContextMenu` (`role=menu`, arrows, typeahead) on session rows, tabs, activity icons, panel headers.
- Shortcuts: Ctrl+Shift+P palette, Ctrl+P quick open, Ctrl+B side bar, Ctrl+J bottom panel, Ctrl+Alt+B right panel, Ctrl+N new conversation, Ctrl+W close tab, Ctrl+Tab next tab, Ctrl+Alt+1..8 activities, Ctrl+, settings, Ctrl+K Ctrl+T theme, Ctrl+= / - / 0 zoom, F6/Shift+F6 pane cycle, Esc closes overlays. Reuse the existing mode-cycle shortcut in Composer (do not duplicate). Single-key bindings only when no input is focused; Composer Ctrl+Enter and voice push-to-talk keep priority.

## 3. Persistence and state
### 3.1 Schema (zod, versioned)
```ts
Layout = { v: 1,
  zones: { sideBar|rightPanel|bottomPanel: { visible, size, views: ViewId[], active: ViewId } /* bottom also maximized */ },
  activityBar: { order: ActivityId[], hidden: ActivityId[], active },
  editor: { tabs: TabRef[], active: string|null, pinned: string[] },
  density: "comfortable"|"compact", zoom: number /* steps -3..+5 */ }
```
- ViewId/ActivityId come from a static **view registry** (id, title, icon, default zone, allowed zones, component). Unknown stored ids are dropped; new registry views are appended to their default zone.
- **Scope:** global for sizes, visibility, density, zoom, activity order, view placement; per-workspace (key = cwd hash) for open tabs and active session (restored with `sessions.load`).
- **Store:** `LayoutStore` external store + `useSyncExternalStore` (same pattern as motion pref). Persist to `localStorage["coatcard.layout.v1"]`, debounced 250 ms, sync read for first paint. Optional userData mirror via guarded IPC (`layout_get/set`, atomic rename like `windowState.mjs`) in Stage 8.
- **Safety:** `safeParse`, fall back to defaults, keep the corrupt blob under `coatcard.layout.corrupt`; `migrate` chain with a test per step; command `Workbench: Reset Layout` plus a Settings button.
- **Clamping:** on root ResizeObserver, derive effective sizes (editor >= 360: shrink right panel, then side bar, then bottom). Stored sizes are overwritten only by user drags, so growing the window restores them. Container width < 720 auto-hides the right panel; < 560 side bar becomes an overlay (replaces `useNarrow`). Revisit `MIN_WIDTH` 900 after Stage 8.

## 4. Theme system

### 4.1 Token architecture (3 layers)
1. **Primitive palette** (inside each theme file): raw colours only.
2. **Semantic tokens** (the only layer CSS may use, ~90 names): `surface.{base,sunken,raised,overlay}`, `titleBar.*`, `activityBar.{bg,fg,activeFg,inactiveFg,badgeBg,badgeFg,indicator}`, `sideBar.{bg,fg,headerFg,border}`, `editor.{bg,fg}`, `panel.{bg,border}`, `statusBar.{bg,fg,warnBg,errorBg}`, `tab.{activeBg,inactiveBg,border,hover}`, `list.{hover,active,activeFg}`, `input.{bg,border,focus,placeholder}`, `button.{primaryBg,primaryFg,secondaryBg}`, `text.{primary,secondary,muted,link,onAccent}`, `border.{subtle,default,strong,focus}`, `accent.{base,soft,ring}`, `status.{ok,warn,bad,info}`, `chat.{userBubbleBg,userFg,assistantBg,codeBg,codeHead}`, `terminal.{bg,fg,cursor,ansi0..15}`, `syntax.{kw,str,com,num,fn,type,attr,var,add,del}`, `kind.{pptx,docx,xlsx,pdf,image}`, `mode.*` (from `modes.css`), `sash.{idle,hover,active}`, `shadow.{1,2,3}`, `scrim`.
3. **Non-colour tokens** (overridable by a theme): radii, spacing, density (`--row-h`, `--control-h`, `--pad-x`), type scale, `--z-*`, motion (`--dur-fast/base/slow`, `--ease-out/in-out/spring`), mirrored in `lib/tokens.ts` so GSAP reads the same values from `getComputedStyle`.
The existing 84 variables stay as **aliases** during migration (`--panel: var(--sideBar-bg)`), removed in Stage 8. Gradients/glow/glass derive from `accent.*` with `color-mix()`, so a theme only declares base colours.

### 4.2 Theme file format (JSON, VS Code-like)
```jsonc
{ "$schema": "coatcard-theme/1", "id": "dark-modern-like", "name": "Dark Modern-like",
  "type": "dark",                       // dark | light | hc-dark | hc-light
  "colors": { "editor.bg": "#1f1f1f", "sideBar.bg": "#181818" },
  "tokens": { "radius.md": "6px" },     // whitelisted keys, number+unit only
  "syntax": { "kw": "#569cd6" }, "terminal": { "ansi": ["#000000", "..."] } }
```
- zod validation: whitelisted keys; colour values only `#rgb[a]|rgb()|rgba()|hsl()` by strict regex (no `var()`, `url()`, `;`, `{}`, `\`); sizes `^\d+(\.\d+)?(px|rem|em|ms)$`; max 64 KB; unknown keys dropped with a warning; missing colours inherit from the base theme of the same `type`. No scripts, no fonts, no URLs. Applied through `style.setProperty` on `:root` (never by injecting CSS text).
- Built-ins in `src/themes/*.json`; user themes in localStorage `coatcard.themes.user` (userData mirror later).

### 4.3 Built-ins and contrast validation
Coatcard Dark (current navy), Coatcard Light (current), Dark Modern-like, Solarized-like Dark, Monokai-like, High Contrast. Original palettes (names with "-like"); do not copy upstream theme files (license).
`scripts/check-themes.mjs` + `themes.test.ts` (pure math, no browser): per theme enforce WCAG 2.x ratios: text/surfaces >= 4.5 (HC >= 7), secondary and muted text >= 4.5, `text.onAccent` on accent >= 4.5, status colours as text >= 4.5, statusBar/activityBar fg on bg >= 4.5 (icons >= 3), focus ring and accent UI >= 3, syntax vs code bg >= 4.5, terminal ANSI vs terminal bg >= 3; fail on missing required tokens or invalid values.

### 4.4 UI and startup
- Settings > Appearance and palette "Preferences: Color Theme": list with live preview on arrow/hover (revert on Esc, commit on Enter), follow-system light/dark pair, import (file picker/drop), export (JSON download), delete user themes, reset.
- **No-flash startup:** a synchronous `public/theme-boot.js` in `<head>` (packaged CSP is `script-src 'self'`, so no inline) reads `localStorage["coatcard.theme.cache"]` (precomputed variable map) and sets variables + `color-scheme` before first paint. After each apply, renderer sends `theme_set_bg` IPC (guarded like other `win_*`) with `editor.bg`, stored in `window-state.json`, used as `BrowserWindow.backgroundColor` next launch; fixes the `#0b0d12` vs `#0a0e1b` mismatch.
- Content pick-up: KaTeX (`math.css` sets colour and rule colours from tokens), `lib/highlight.ts` classes (rename `--tok-*` to `--syntax-*`), tool/terminal-style output (`terminal.*` tokens on `.tool-output` and the bottom Output view; tiny in-house ANSI-to-span renderer, no xterm), SVG/charts (hero already uses `var()`), skeletons, email preview, scrollbars.
- Keep `themeFade()` for switches; skip under Motion Off.

### 4.5 Hard-coded migration list (worst first)
| File | Problem | Action |
|---|---|---|
| `styles/layout.css` | px constants (54/30/252/36/40/42/60), literal fonts 15/12.5/11.5, raw 8px radii | `--titlebar-h`, `--statusbar-h`, `--activitybar-w`, `--row-h`, `--control-h`, `--fs-*`, `--r-*`; shell/nav rules move to `workbench.css` |
| `styles/chat.css` (104 px) | literal spacing/radii | `--s-*`, `--r-*`, `--chat-max-w` |
| `styles/features.css` (101 px, 4 colours) | colours + sizes | tokenise colours first |
| `styles/extensions.css` (76 px, 2 colours) | same | same |
| `styles/email.css` (42 px, 4 colours), `EmailRevisePanel.tsx` (1) | literal colours | tokenise; drop inline colour |
| `styles/modes.css` (40 px, 1 colour) | per-mode colours | `mode.*` tokens |
| `styles/theme.css` | `--grad/--glass/--wash/--glow` raw rgba x2 | derive via `color-mix()` |
| `electron/main.mjs` | literal `backgroundColor` | see 4.4 |
Guard: `scripts/check-tokens.mjs` (also a vitest) fails on any colour literal in CSS/TSX outside token/theme files and on px values in colour/shadow properties; small allow-list.

## 5. Animation plan (GSAP)
Everything goes through `lib/motion.ts` (`withMotion`, `motionDuration`, `subscribeMotion`), so Full/Reduced/Off is honoured by construction. New helpers in `lib/motion-workbench.ts`; durations/easings read from tokens.

| Interaction | Technique | Rules |
|---|---|---|
| Panel open/close | `gsap.to(root, {"--sb-w": size, duration: .22, ease: "power3.out"})` plus content `autoAlpha` | The one place layout animates, once per toggle; `contain: layout` on panes; Reduced = 80 ms opacity, Off = instant |
| Sash drag | None on panes (direct rAF writes). Sash handle uses CSS transform/opacity transitions on hover | Never tween layout while dragging; no per-frame React state; overlay shield during drag; `user-select: none` |
| Snap/collapse on release | One tween from released size to snapped size or 0 | |
| Activity indicator | Reuse `Glide` (vertical) as `.activity-glide`; update pinned-height test | transform only |
| Tab/view reorder | GSAP `Draggable` (lazy) for pointer tracking; reorder data array on drop, then `Flip.from` siblings | never mutate DOM order by hand; kill in `useGSAP` cleanup |
| View switch | `ghostOut` + `fadeUp` .18 s; suppress `PageShell` stagger when merely switching tabs | StrictMode-safe: compare to previous value (as `usePresence`) |
| Palette/menus | `popIn` y -6, scale .98; scrim fade; exit via `usePresence` | focus set before tween |
| Status changes | token colour CSS transition; `countUp` on badges | |
| Intro | Update `playIntro` selectors (`.activitybar .ab-item`, `.sideview`, `.statusbar`); skip on restored sessions | |
Rules: transform/opacity only (plus the size CSS variable on toggle), no `box-shadow`/`filter` tweens, `gsap.context` everywhere, kill tweens on preference change, pause when `document.hidden`.

## 6. Accessibility and UX
- Landmarks: `header` title bar; `nav aria-label="Activity bar"` as toolbar with roving tabindex; `aside` Side bar; `main` editor; `aside` Right panel; `section` Panel; `footer role=status`.
- Sashes: `role="separator" aria-orientation aria-valuenow/min/max aria-label tabindex=0`; arrows 16 px, Shift+arrow 64 px, Home/End min/max, Enter toggles collapse.
- Tabs follow the ARIA tabs pattern (roving tabindex, arrows, Ctrl+W/Delete close, menu key).
- F6 / Shift+F6 cycles title bar, activity bar, side bar, editor, right, bottom, status bar; per-pane focus memory; visible ring from `border.focus`.
- High Contrast built-in; auto-suggest on `prefers-contrast`; `forced-colors` fallbacks (`ButtonText/Highlight`) for sashes and indicators.
- Zoom Ctrl+= / - / 0 via `webFrame.setZoomLevel` (IPC) or root CSS `zoom`; stored in layout; sizes are CSS px so clamping re-runs. Density Comfortable/Compact via `--row-h/--control-h/--pad-x` (compact 28 px rows).
- Every drag action has a keyboard/menu twin: "Move View to ...", "Move Tab Left/Right".
- `aria-live=polite` for panel toggles and theme changes.

## 7. Staged execution plan
"Runnable" after each stage = `vite build`, `vitest run`, app starts. Eff = dev-days for one engineer.

### Stage 0: Token consolidation, no visual change (Eff 2)
- Goal: semantic token layer with aliases; layout constants to tokens; `--z-*`, `--dur-*/--ease-*` + `lib/tokens.ts`; rename hero to `HeroWorkbench`.
- Files: `styles/theme.css` (split into `tokens.css`, `themes/dark.css`, `themes/light.css`), `layout.css`, `features.css`, `email.css`, `extensions.css`, `modes.css`, `EmailRevisePanel.tsx`, `components/Workbench.tsx` (+ `EmptyState` import), new `lib/tokens.ts`, `scripts/check-tokens.mjs`.
- Accept: screenshots identical (dark/light, 3 sizes); no colour literals outside token files; `layout.test.ts` green. Risk: alias typos (low). Parallel: with Stage 6a.

### Stage 1: Layout engine + shell + persistence, existing pages inside (Eff 4-5)
- Goal: `Shell` grid (title bar, activity rail wired to `page`, side bar zone hosting current `Sidebar`, editor zone = current `<main>`, status bar); side-bar sash with collapse; `LayoutStore` + zod + migrations + reset; container-width `compact` flag replacing `useNarrow`.
- New: `components/workbench/{Shell,Sash,ActivityBar,Zone}.tsx`, `lib/layout/{schema,store,clamp,migrate}.ts`, `hooks/useSplit.ts`, `hooks/useContainerWidth.ts`, `styles/workbench.css`. Edit: `App.tsx` (extract `useAppController` for session/workspace/task callbacks; render `<Shell>`), `Sidebar.tsx` (drop nav), `layout.css`, `motion.css`.
- Accept: resize/collapse/restore across reload; Glide pill, page switching, intro intact; overlay side bar when compact; reset works.
- Tests: `lib/layout/*.test.ts`; update `layout.test.ts`. Risk: intro selectors, ghostOut refs. Parallel: none (foundation).

### Stage 2: Side bar per activity; history/workspace move (Eff 4)
- Goal: view registry; side bar views (`chat.history`, `tasks.list`, `artifacts.list`, `extensions.tree`, `settings.sections`, simple Memory/Connections/Activity); pages become editor tabs; `PageShell` header slimmed.
- Files: `lib/layout/registry.ts`, `components/workbench/{SideBar,EditorTabs,ViewHost}.tsx`, split list panes out of `TasksPage.tsx`/`ArtifactsPage.tsx`/`ExtensionsPage.tsx` into `views/*`, `Sidebar.tsx` -> `views/ChatHistoryView.tsx`, `PageShell.tsx`, `App.tsx`.
- Accept: every prior capability reachable; Chat stays mounted but hidden (`display:none` + `inert`) when its tab is inactive so draft/scroll survive; selected task/artifact shared through a small `selection` store.
- Risk (medium): list/detail state is local to pages; lift selection first. Parallel with Stage 3/4 once registry ids are agreed.

### Stage 3: Bottom panel, right panel, status bar (Eff 4)
- Goal: right panel (Plan/Todos/Preview moved out of `ChatView` `.dock`), bottom panel (Jobs from `ModeBar`, Output from `OutputsContext`, Activity feed, Tasks output), richer `StatusBar`.
- Files: `ChatView.tsx`, `ModeBar.tsx`, `TodoPanel.tsx`, `PlanCard.tsx`, `StatusBar.tsx`, `components/workbench/{Panel,RightPanel}.tsx`, `hooks/useNotifications.ts` (wraps `chat.notice`).
- Accept: hidden by default, persisted; permission/question cards stay inline in chat (never hidden in a collapsed panel); needs-input badges on panel tabs; auto-reveal on a new plan.
- Risk: discoverability of plan/permissions (high UX). Parallel with Stage 2/4.

### Stage 4: Command palette, shortcuts, context menus (Eff 3)
- Files: `lib/commands.ts`, `hooks/useKeybindings.ts`, `components/{CommandPalette,ContextMenu,PortalRoot}.tsx`, `Popover.tsx` and `ConfirmDialog.tsx` onto the portal and z-scale; commands registered per stage.
- Accept: section 2.4 shortcuts work without conflicting with Composer/voice; keyboard-only palette; focus restored on close.
- Tests: fuzzy match, keybinding parser, conflicts table. Parallel with 2/3.

### Stage 5: Drag and drop (tabs, activity icons, views between zones) (Eff 4-5)
- Files: `hooks/useDragReorder.ts` (Draggable + Flip), `components/workbench/DropOverlay.tsx`, `lib/layout/moveView.ts` (+ tests), "Move to" menu items.
- Accept: reorder and zone moves persist across reload; invalid drop reverts; Esc cancels; menu alternative exists. Risk: Draggable vs React reconciliation (medium). Depends on 2 and 3.

### Stage 6: Themes (Eff 4)
- 6a (any time, pure libs): `lib/theme/{schema,apply,contrast,sanitize}.ts`, `themes/*.json`, `scripts/check-themes.mjs`, `themes.test.ts`.
- 6b (after Stage 1): `useTheme` rewrite (theme id + follow-system pair), `public/theme-boot.js`, `index.html`, `main.mjs` bg IPC + `preload.cjs`, Settings Appearance UI, palette commands, import/export.
- Accept: no flash on reload; six themes pass AA tests; hostile theme files rejected (tests with `url()`, `;}`, oversize); live preview reverts on Esc.

### Stage 7: Animation pass (Eff 2-3, after 1-5)
- Files: `lib/motion-workbench.ts`, `lib/motion.ts` (token readers), `motion.css`, intro selectors in `App.tsx`, call sites. Accept per section 5; Reduced/Off verified manually; `?strict=1` shows no double-plays or leaks; extend `lib/motion.test.ts`.

### Stage 8: Audit and hardening (Eff 3)
- Rewrite `scripts/check-layout.mjs`: selector `.nav-item` -> `.ab-item` (and `.activity-glide`); sizes 1400x900, 1200x800, 1000x640, 900x600 (+125% zoom); assert sash drag changes `--sb-w`, clamps at min/max, collapse by double-click and keyboard, editor never < 360, no horizontal overflow, pill aligned to active icon, existing sibling-control height checks, panel toggles, reload persistence, reset layout.
- Update `layout.test.ts`: glide base class, `.ab-item` height equals `.activity-glide` height, sash a11y attributes present, no colour literals outside tokens.
- Electron smoke (existing smoke mode in `main.mjs`): render, no console errors, frameless OK, `theme-boot.js` allowed by packaged CSP, screenshots at 3 sizes x 2 themes. Optional userData layout mirror; review `MIN_WIDTH`; remove alias tokens; update README.

### Parallelism
```
S0 -> S1 -> S2 --\
 |      \-> S3 ---> S5 -> S7 -> S8
 |       \-> S4 --/
 \-> S6a (any time) -> S6b (after S1)
```
Ownership: A = engine/store/shell (`lib/layout/*`, `components/workbench/{Shell,Sash,Zone}`, `App.tsx`, `workbench.css`); B = views/pages (`components/workbench/views/*`, `pages/*`, `Sidebar`); C = commands/menus/portal (`lib/commands`, `CommandPalette`, `ContextMenu`, `Popover`, `ConfirmDialog`); D = themes (`lib/theme/*`, `themes/*`, `useTheme`, `theme-boot.js`, `main.mjs` bg, Settings Appearance); E = motion (`lib/motion*`, `motion.css`, intro). `App.tsx` and `layout.css` are single-owner (A); others integrate through the registry only.

## 8. Risks and non-goals
Risks: App.tsx refactor regressions (extract `useAppController` first, keep behaviour identical); hidden pane state loss on tab switch (keep chat mounted); permission/plan cards hidden in collapsed panels; Draggable vs React; CSP for `theme-boot.js`; CSS-variable grid cost during drag (measure; fallback = drag a ghost line, commit on release); screenshot baseline churn; scope creep into T4/T5.
Non-goals: free docking tree or arbitrary editor splits, multi-window/detached panels, extension-contributed views or theme marketplace, in-app code editor/file tree, keymap editor UI (data-driven only), real PTY/xterm terminal (output panel only).

## 9. Open questions (recommended defaults)
1. Draggable scope. Default: sashes + tab/icon reorder + move views between zones (T1-T3); no free docking or detach.
2. Editor model: tabs vs single view. Default: tabs, one persistent Chat tab; setting to keep single-view behaviour.
3. Built-in themes. Default: Coatcard Dark/Light, Dark Modern-like, Solarized-like Dark, Monokai-like, High Contrast (original palettes).
4. Layout engine. Default: in-house; fall back to react-resizable-panels (exact pin verified via `npm view`, >= 14 days old) only if Stage 1 slips.
5. Persistence scope. Default: localStorage global layout + per-workspace tabs; add userData mirror only if cross-profile reset/export is needed.
