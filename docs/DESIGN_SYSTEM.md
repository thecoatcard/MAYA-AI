# Coatcard design system

Status: proposal, 2026-11-18. Written against the audit in `docs/UI_AUDIT.md` (finding IDs `UI-0xx` refer to it). Scope: `apps/desktop` (Electron + React 19 + Vite). No source was changed by this document.

Contents: 1 Direction, 2 Architecture and compatibility, 3 Colour, 4 Typography, 5 Spacing, radii, elevation, borders, 6 Density, 7 Iconography, 8 Layout primitives and window sizes, 9 Component specs, 10 Motion, 11 Page patterns, 12 Don'ts, 13 Token reference, 14 Migration plan, 15 Progress checklist, 16 Decisions and open questions.

## 1. Direction

Coatcard is a daily-use work tool that sits next to an editor and a terminal. The reference points are Linear (density, restraint, keyboard-first), Vercel and Stripe (clear hierarchy, honest status, tabular data) and Notion (calm reading surfaces, document-like lists). In five lines:

1. **Quiet chrome, loud content.** Surfaces are flat and separated by 1 px borders; colour is information (status, selection, focus), not decoration.
2. **One accent, used sparingly.** Primary action, selection, focus, links, progress. Nothing else is tinted.
3. **Density with a floor.** 13 px UI text, 32 px controls (28 px compact), 24 px minimum hit area, 4 px grid.
4. **Every state is designed.** Default, hover, focus, active, disabled, loading, success, error, empty, on every interactive element, from one shared primitive.
5. **Motion explains, never decorates.** 120-200 ms for state changes, nothing animates on page switch or while streaming, reduced motion keeps meaning.

Platform note: this is a desktop Electron app. "Responsive" means window sizes from the Electron minimum (900x600 today, `electron/windowState.mjs:6-7`; 700 CSS px is reached only through zoom) up to 2560 px wide, DPR 1-2 and 100-200% zoom, not phones or tablets. Section 8 gives the size classes.

## 2. Architecture and compatibility

The existing three-layer token system stays (`theme.css:1-8`):

| Layer | Today | Rule going forward |
|---|---|---|
| 1 Theme | `--t-*` colours set by a theme (`src/themes/*.json`, validated by `lib/theme/schema.ts`), six themes: coatcard-dark, coatcard-light, dark-modern-like, solarized-dark-like, monokai-like, high-contrast | Unchanged. Themes keep working with no edits except one optional-token value (`input.border`, section 3.2). Do not add required tokens |
| 2 Semantic | `--bg`, `--panel`, `--panel-2`, `--fg`, `--dim`, `--border*`, `--accent*`, `--ok/--warn/--bad/--info` plus derived tokens | Names stay. Derived decorative tokens are deleted (section 13.3). New derived tokens are `color-mix()` of layer 1 only |
| 3 Non-colour | radii, spacing, type scale, sizes, z-index, motion in `theme.css:25-46`, mirrored for GSAP in `lib/tokens.ts` | Values change (sections 4-6, 10); names stay where the meaning stays; retired names keep a deprecated alias for one release |
| 4 Component (new) | none | Each primitive declares its own `--btn-*`, `--input-*`, `--menu-*` variables, defaulting to layers 2-3. Screens never set component variables except through a documented prop (for example `--tone`) |

Naming: primitive (`--s-3`) -> semantic (`--panel`) -> component (`--btn-h`). Components consume layers 2 and 3 only; no colour literal anywhere outside `theme.css` and `src/themes/**` (already enforced by `scripts/check-css.mjs`, which is extended in Stage 0).

Theme compatibility rules:
- Every new colour is derived with `color-mix()` from existing layer-1 tokens, so all six themes and user themes work without edits.
- Per-brightness strengths follow the existing pattern (`--accent-soft-pct`, overridden under `[data-theme="light"]` and `[data-theme="hc"]`).
- The `hc` theme turns every soft tint into a solid surface with a visible border; no gradients or translucency ever render in `hc` (UI-039).
- Schema back-compat: `accent.gradFrom/gradTo` and `chat.userBubbleFrom/To` stay in the schema (user themes may contain them) but the app consumes only `accent.base` and `chat.userBubbleFrom` as a solid colour. Mark them deprecated in `lib/theme/schema.ts` and drop them in the next schema version.

## 3. Colour

### 3.1 Roles

| Role | Token | Used for | Never for |
|---|---|---|---|
| Canvas | `--bg` (`surface.base`) | App chrome, editor canvas, side bar | cards |
| Raised | `--panel` (`surface.raised`) | right/bottom panels, cards, inputs on canvas, dialogs | nesting inside another raised surface |
| Overlay | `--panel-2` (`surface.overlay`) | menus, popovers, tooltips, selected/hovered rows inside panels, user message block | page backgrounds |
| High / pressed | `--elev-3` (`surface.high`) | pressed state, active row in an overlay | resting surfaces |
| Hover | `--hover` (`list.hover`) | hover background of rows, ghost buttons, menu items | selection |
| Text strong | `--fg-strong` | page and dialog titles, selected tab label | body text |
| Text | `--fg` | body and UI text | |
| Text dim | `--dim` | secondary text, placeholders, inactive tabs, meta (contrast 5.8-8:1 on raised in the two default themes) | disabled-looking primary actions |
| Divider | `--border-soft` / `--border` | separation inside a surface / edge of a surface (decorative, about 1.2-1.7:1) | the boundary of an input (use `--input-border`) |
| Emphasis border | `--border-strong` | hover on bordered controls, popover edge | |
| Control boundary | `--input-border` (optional theme token `input.border`) | inputs, checkbox, switch off-state, segmented outline: **at least 3:1** on its surface | dividers |
| Accent | `--accent` (`accent.base`), `--accent-fg` on it | primary button fill, selection bar, active tab underline, link, focus ring, progress | decoration, headings, resting icons, borders at rest, gradients, glows |
| Accent soft | `--accent-soft` | selected row background, toggled icon-button background | large areas |
| Status | `--ok` `--warn` `--bad` `--info`, `--danger-solid` + `--on-solid` | state text and icons, chip tint, banner edge, destructive solid button | primary actions; never colour alone (always icon or text) |
| Focus | `--focus-border` | the 2 px focus outline, everywhere | |
| Scrim | `--scrim` | modal backdrop (no blur) | |

Surface nesting rule: a surface may sit one level above its parent (canvas > raised > overlay). A card inside a card is not allowed; use a hairline divider or spacing. A banner inside a card has no border of its own, only a tinted background.

Kind colours (`--kind-*`) are data colours for file types; use them for a 16 px icon and the kind label text, never for tile backgrounds.

### 3.2 Required token changes

| Token | Dark (`coatcard-dark`) | Light (`coatcard-light`) | Why |
|---|---|---|---|
| `input.border` (optional theme token, already supported: `--input-border`, `theme.css:90`) | `#5b6a9a` (3.64:1 on base, 3.40 raised, 3.06 overlay) | `#7a84a3` (3.43 on base, 3.71 white, 3.26 overlay) | UI-008; ratios computed from the palettes, check again after any palette edit. Other four themes: derive the same way; `high-contrast` already passes |
| Chip tone recipe (derived, no theme change) | fill `color-mix(tone 14%, panel)`; text `tone` | fill `color-mix(tone 10%, panel)`; text `color-mix(tone 75%, fg)` | Computed contrast >= 5.6:1 dark, >= 5.98:1 light for ok/warn/bad/info/accent, replacing 3.7-4.4:1 today. Implemented by `--tone-fill-pct` and `--tone-fg-pct` per brightness |
| `--accent-hover` | `color-mix(accent 88%, white)` | `color-mix(accent 88%, black)` | solid replacement for `--grad-hover` |
| `--user-bg` | `--panel-2` | `--panel-2` | solid replacement for the gradient bubble |

## 4. Typography

Font stack: `Inter` (self-hosted variable woff2 in `public/fonts`, `font-display: swap`, weights 400-600) then `"Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif`. Currently nothing is shipped, so rendering depends on the machine (UI-006). Mono: `"Cascadia Code", "JetBrains Mono", ui-monospace, Consolas, monospace` (unchanged). Turn off `ss01`; keep `cv11` only if verified visually. Numbers in counts, times, sizes and tables use `font-variant-numeric: tabular-nums`.

| Token | Size / line | Weight | Use |
|---|---|---|---|
| `--fs-2xs` | 11 / 16 | 500 | badges, kbd, captions. Smallest text allowed |
| `--fs-xs` | 12 / 16 | 400-500 | meta, labels, status bar, tooltips, panel tab titles, table headers |
| `--fs-sm` | 13 / 20 | 400-500 | **default UI text**: buttons, inputs, rows, menus, settings descriptions |
| `--fs-base` | 14 / 22 (1.55) | 400 | chat and document body, long-form text in dialogs |
| `--fs-lg` | 16 / 24 | 600 | dialog titles, empty-state titles, section titles on pages |
| `--fs-xl` | 20 / 28 | 600 | page title when a page needs one (Settings section title, About) |
| `--fs-2xl` | 24 / 32 | 600 | rare (first-run, About) |

Weights: `--fw-regular: 400`, `--fw-medium: 500` (controls, labels), `--fw-semibold: 600` (titles, active tab, section headings). 550/650/680/700 are retired (UI-006); with a static fallback font they snap to 600 or 700 anyway.
Line height: headings `--lh-tight: 1.3`, UI text `--lh-ui: 1.4`, prose `--lh-body: 1.55`. Controls use fixed heights, so their line-height is 1.
Letter-spacing: none, except `-0.01em` at 20 px and above. Uppercase tracked labels are retired; section labels are sentence case 12 px / 600 / `--dim`.
Measure: chat prose column 760 px (about 100 characters at 14 px; code blocks may be wider via horizontal scroll), forms and settings text 60 characters (`max-width: 60ch`).

Retired size tokens and their replacement: `--fs-meta` (11.5) and `--fs-status` (12.5) -> `--fs-xs`; `--fs-md` (15) -> `--fs-base`; `--fs-title` (18) -> `--fs-lg`; literal `13px/15px/15.5px/32px` -> nearest token.

## 5. Spacing, radii, elevation, borders

### 5.1 Spacing (4 px base)

| Token | px | Use |
|---|---|---|
| `--s-0h` | 2 | hairline gaps inside dense clusters only (icon + badge) |
| `--s-1` | 4 | icon gap, tight padding |
| `--s-1h` | 6 | gap in button/chip contents, dense row padding. Half step, only these |
| `--s-2` | 8 | default gap, control padding-x (sm), menu padding |
| `--s-3` | 12 | control padding-x (md), card gap, row padding-x |
| `--s-4` | 16 | card padding, section gap inside a page, dialog gap |
| `--s-5` | 24 | page padding, dialog padding, gap between sections |
| `--s-6` | 32 | gap between page sections |
| `--s-7` | 40 | |
| `--s-8` | 48 | rare: empty-state vertical offset |

Banned values: 1, 3, 5, 7, 9, 10, 11, 14, 18, 20, 22 px as padding, margin or gap. Mapping for the codemod: 3->4, 5->4 or 6, 7->8, 9->8, 10->8 or 12, 11->12, 14->12 or 16, 18->16, 20->16 or 24. (`--s-5` = 24 and `--s-6` = 32 keep their existing values so no existing `var(--s-n)` use changes meaning.)

### 5.2 Radii (small set)

| Token | px | Use |
|---|---|---|
| `--r-2xs` | 4 | badges, kbd, checkbox, tooltip, inline code |
| `--r-xs` | 6 | buttons, inputs, selects, menu items, segmented, rows |
| `--r-sm` | 8 | cards, panels, popovers, menus, toasts, banners, composer |
| `--r-md` | 12 | dialogs only |
| `--r-pill` | 999 | status dots, count badges, switch track, avatar |

`--r-lg` (16) is removed; `--r-md` keeps its 12 px value but is restricted to dialogs (today it is used on cards and chips, `pages.css`, `motion.css:37`). Compound bubble radii (18/18/6/18), 24 px composer and 16 px empty-state tiles are retired. Radius never nests larger inside smaller: child radius = parent radius minus padding, floored at 4.

### 5.3 Elevation

| Level | Surfaces | Treatment |
|---|---|---|
| 0 Flat | canvas, panels, cards, rows, inputs, buttons, composer, chat blocks | 1 px border, **no shadow** |
| 1 Floating | menus, popovers, tooltips, toasts, mention menu | `--shadow-2` = `0 4px 12px` black at 45% dark / 12% light, plus `--border-strong` edge, solid `--panel-2` |
| 2 Modal | dialogs, command palette | `--shadow` = `0 16px 40px` black at 55% dark / 18% light, plus `--scrim` backdrop (no blur) |

Shadows are allowed only on levels 1 and 2 and on a drag ghost. `--shadow-1` becomes `none` (kept as an alias for one release). `--glow`, `--glow-soft`, `--glass*`, `--wash`, `--sheen`, `--grad*`, `backdrop-filter` and `text-shadow` are deleted.

### 5.4 Borders and dividers

- Surface edge: 1 px `--border`. Divider inside a surface: 1 px `--border-soft`. Control boundary: 1 px `--input-border`. Emphasis: `--border-strong`.
- Prefer a divider to a box: settings groups, table rows and list sections are separated by hairlines, not wrapped in cards.
- Selection is a background (`--accent-soft`) plus an inset 2 px accent bar on list rows and tabs; never a coloured left border on cards.
- Dashed borders only for drop targets.

## 6. Density

Attribute `data-density="comfortable|compact"` on `<html>`, stored in the layout store (`lib/layout/schema.ts`, version 2 migration with a test).

| Token | Comfortable (default) | Compact |
|---|---|---|
| `--control-h` | 32 | 28 |
| `--control-h-sm` | 28 | 24 |
| `--control-h-lg` | 36 | 32 |
| `--row-h` | 32 | 28 |
| `--row-h-2` (two-line row) | 52 | 44 |
| `--table-row-h` | 36 | 28 |
| `--panel-header-h` | 32 | 28 |
| `--tab-h` | 32 | 28 |
| `--titlebar-h` | 36 | 36 |
| `--statusbar-h` | 24 | 24 (hit area stays 24) |
| `--activitybar-w` | 48 | 44 |

Text stays 13 px in both; only heights and paddings change. Minimum hit area is 24 x 24 CSS px everywhere (WCAG 2.2 SC 2.5.8; UI-015). Existing `check-layout` pins (rows 28-32, activity items 40-48) are updated in the same commit as the token flip.

## 7. Iconography

- One set: `components/Icons.tsx` (24 px viewBox, rounded caps and joins). `workbench/icons.tsx` and the 6 inline `<svg>` literals are folded into it.
- **Four sizes only: 12, 14, 16, 20 px** (today 9 sizes, UI-006): `--icon-xs` 12 (chevrons, inline with 11-12 px text), `--icon-sm` 14 (default in buttons, rows, menus, tabs, status bar), `--icon-md` 16 (icon-only buttons, panel headers, toolbar), `--icon-lg` 20 (activity bar, empty states). Retired: 11, 13, 15, 18, 22.
- **Stroke 1.5 px on screen at every size:** set `stroke-width="1.5"` with `vector-effect="non-scaling-stroke"` (today 1.8 in a 24 viewBox, which renders 1.05 px at 14 and 1.65 px at 22). Check legibility at DPR 1 before committing; fall back to 1.75 if needed, but pick one value.
- Colour: `currentColor`. Resting icons are `--dim`; they take `--fg` on hover of their control and an accent only when toggled on or active. Status icons take the status colour.
- Icon-only controls always carry `aria-label` and a Tooltip. Decorative icons are `aria-hidden` (already the case).
- One metaphor per concept across the app (Tasks = checklist, Artifacts = file, Memory = brain, Extensions = puzzle, Activity = pulse, Settings = gear); do not reuse a glyph for a different concept.

## 8. Layout primitives and window sizes

### 8.1 Size classes (by editor container width, not viewport)

| Class | Editor width | Behaviour |
|---|---|---|
| wide | >= 1280 | side bar 280 (resizable 200-520) + editor + optional right panel 340 |
| regular | 1000-1279 | same; right panel clamps so the editor stays >= 420 (existing rule) |
| compact | 760-999 | side bar 240 default; right panel opens as an overlay; page toolbars wrap to two rows |
| narrow | < 760 | side bar is an overlay (existing), activity bar stays; forms single column |
| minimum | 900 x 600 window (Electron) | must be fully usable: thread >= 160 px (UI-001), every control reachable |

Use container queries (`container-type: inline-size` on `.editor`; the composer already does this) so a page reacts to the space it has, which also covers zoom. Height rule: below 560 px editor height hide illustrations, collapse the composer footer and cap any auto-opened panel (UI-001, UI-010).

### 8.2 Primitives

| Primitive | Spec |
|---|---|
| `AppShell` | existing zone model (title bar, activity bar, side bar, editor, right/bottom panel, status bar). Title bar 36 px (UI-011) |
| `PageContainer` | centred column, `padding-inline: 24` (16 under 640 container), `padding-block: 24`. Widths: `reading` 760 (chat), `form` 720 (settings), `list` 960 (tasks, extensions, memory), `wide` 1200 (artifacts, activity table), `full` (preview) |
| `PageToolbar` | 40 px, sticky, bottom hairline; left: selected item or context title (16/600); right: actions. Replaces the 60 px `PageHeader` and the subtitle paragraph (UI-012) |
| `Section` | `h2` 14/600 `--fg-strong`, optional description 13 `--dim`, body with 16 gap; sections 32 apart; a hairline between top-level sections; **no card** |
| `Stack` / `Cluster` | flex column / wrapping flex row with a gap from the spacing scale (props `gap="2"` etc., no free values) |
| `SplitPane` | master-detail: master 320 (240-480) + detail (min 420) separated by the existing `Sash`; below 760 container width the detail replaces the master with a Back button |
| `PanelHeader` | 32 px, padding-inline 12, title 12/600, actions as 24-28 px IconButtons right, bottom hairline; also the header of the right panel and bottom panel |
| `ListSection` | uppercase-free section label row (12/600 `--dim`, 28 px) with a count badge, above rows |
| `ScrollArea` | `overflow: auto` with the thin scrollbar from `theme.css:127-132`; focusable (`tabindex=0`, labelled) when it has no focusable child |

## 9. Component specs

State vocabulary: **default, hover, focus** (keyboard, `:focus-visible`), **active** (pressed), **disabled**, **loading**, **success**, **error**, plus **selected/on** and **empty** where relevant. Everywhere: focus ring = `outline: 2px solid var(--focus-border); outline-offset: 2px` (inset `-2px` where the control touches its container, such as rows and tabs). No box-shadow rings. Disabled = `opacity: .45`, `cursor: default`, no hover, `aria-disabled` plus a tooltip stating the reason where that is not obvious. Transitions: colours only, `--dur-fast` (120 ms), `--ease-out`. No transform on hover or press.

### 9.1 Button

| Variant | Default | Hover | Active | Notes |
|---|---|---|---|---|
| Primary | `--accent` fill, `--accent-fg` text, border `transparent` | `--accent-hover` | `color-mix(accent 78%, black)` | One per view. No gradient, shadow or sheen |
| Secondary | `--panel` fill, 1 px `--input-border`, `--fg` text | `--hover` fill, border `--border-strong` | `--elev-3` | default for most actions |
| Ghost | transparent, `--dim` text | `--hover`, text `--fg` | `--elev-3` | toolbars, repeated row actions |
| Danger | `--danger-solid` fill, `--on-solid` text | 8% lighter/darker via `color-mix` | 14% | only the confirm button of a destructive dialog |
| Danger ghost | transparent, `--bad` text | `color-mix(bad 12%, transparent)` | 18% | inline destructive row actions |
| Link | text `--link`, underline offset 2 | underline thickens | | inline in prose |

Sizes: sm 28 (padding-x 8), md 32 (12), lg 36 (16). Radius `--r-xs`. Font 13/500. Icon 14, gap 6. **Loading:** show after 200 ms to avoid flicker, replace the leading icon with a 14 px spinner, keep the label and the width, set `aria-busy="true"`, ignore clicks. **Success:** for instant actions (copy, save), swap the icon to a check and the label to the past tense for 1.2 s, announced through a polite live region; then revert. **Error:** the button returns to default and the error appears inline next to it (Field message or Banner), never as a red button. **Disabled:** as above. Keyboard: Enter and Space.

### 9.2 IconButton

28 px (sm) / 32 px (md) square, radius `--r-xs`, ghost styling, icon 16, `aria-label` required and mirrored in a Tooltip showing the shortcut. Toggle (`aria-pressed`): on = `--accent-soft` fill and `--accent` icon. Badge (dot or count) top-right 8 px. Loading: icon replaced by spinner. Success: check for 1.2 s. Danger variant for delete (`--bad` icon on hover only).

### 9.3 Input and Textarea

Height `--control-h`, padding-x 8 (12 for textarea), radius `--r-xs`, fill `--input-bg`, border 1 px `--input-border`, text 13, placeholder `--dim`.
- Hover: border `--dim`. Focus: border `--focus-border` and the 2 px outline at offset 0 (keep `outline`, never `outline: none`). Active: n/a.
- Disabled: fill `--panel`, text `--dim`, border `--border`. Read-only: no fill, border `--border-soft`, selectable.
- Error: border `--bad`, `aria-invalid="true"`, message under the field (9.20). Success: trailing 14 px check in `--ok`, only after an asynchronous check (for example "Test connection").
- Loading: trailing spinner (async validation or search). Search variant: leading search icon, trailing clear button (IconButton sm, appears when non-empty), `type="search"`, `role=search` on the wrapper.
- Textarea: min 2 rows, auto-grows to a max, resize handle off in composers and on elsewhere; the composer variant has no border of its own (the composer surface carries it).
- Secrets: masked value, "Show" toggle, never echoed in logs.

### 9.4 Select

A button (same look as Input, trailing 12 px chevron) opening the Menu primitive in listbox mode (`role=listbox`/`option`, selected option has a check and `aria-selected`). Typeahead, Home/End, Escape returns focus. Native `<select>` is not used in the app UI (7 today, UI-021). States as Input; loading shows a spinner in place of the chevron; error as Input.

### 9.5 Checkbox, Switch, Radio

| Control | Spec |
|---|---|
| Checkbox | 16 px box, radius 4, border `--input-border`; checked: `--accent` fill, `--accent-fg` 12 px check; indeterminate: dash. Row hit area 28 px high with the label. Label 13, description 12 `--dim` on its own line |
| Switch | `role=switch`, track 32 x 18 pill, thumb 14 px; off: track `--input-border`, on: `--accent`; hit area 24 px high. Replaces both the native Settings checkbox-as-toggle and the Extensions `.switch` (UI-005). Use a Switch for immediate effects, a Checkbox for selections committed by a button |
| Radio | 16 px circle, same colours; use Segmented for 2-4 short options, Radio group for options with descriptions |

States: hover = border `--dim`; focus = ring; disabled; loading (Switch only: thumb shows a spinner, `aria-busy`, optimistic update reverts with a toast on failure); error (revert plus inline message; group-level error uses Field).

### 9.6 Segmented control

2-5 mutually exclusive options. Container height `--control-h`, border `--input-border`, radius `--r-xs`, padding 2. Selected segment: `--panel-2` fill, `--fg-strong` text, 1 px `--border-strong`; no accent fill, no gradient, no JS Glide. Optional 120 ms transform on the selected pill via CSS; none under reduced motion. `role=radiogroup` with `role=radio` segments (roving tabindex, arrows). Replaces `.seg`, `.segmented`, `.view-toggle`, filter chips (`.fchip`, `.sb-chip`). Disabled segment, loading (spinner in the selected segment while a change applies).

### 9.7 Tabs

Underline tabs. Height `--tab-h`, label 13/500. Inactive `--dim`, hover `--fg` on `--hover`, selected `--fg-strong` with a 2 px `--accent` bottom bar. Optional count Badge. `role=tablist`/`tab`/`tabpanel`, roving tabindex, Arrow/Home/End, **panels always rendered** (`hidden`) so `aria-controls` resolves (UI-028). Panel (bottom/right) tabs use the same component at 32 px with the 12 px size and no bottom border colour change. Disabled tab, loading badge (spinner), error badge (dot in `--bad`).

### 9.8 Badge, Chip, Status dot

| Item | Spec |
|---|---|
| Count badge | height 16, min-width 16, padding-x 4, pill, 11/600 tabular, neutral (`--panel-2`/`--fg`), accent (accent fill) or attention (`--warn` fill; pick the text colour per theme to reach 4.5:1 and verify) |
| Tag (label chip) | height 20, padding-x 6, radius 4, 11-12/500, tone neutral/accent/ok/warn/bad/info using the chip recipe (3.2). Replaces `.status-chip`, `.mode-chip`, `.src-badge`, `.set-badge`, `.needs-badge`, `.tag`, `.badge`, `.nav-badge`... (UI-005) |
| Removable chip | tag with a trailing 16 px IconButton (`aria-label="Remove X"`) for mention chips and image chips |
| Status dot | 8 px circle in the status colour **plus a text label**, or inside an icon (task state icons: queued dot, running spinner, needs-input warning, done check, failed x) |
| Interactive chip | does not exist: use Segmented or a toggle IconButton/Button |

States: static tags have only default; removable has hover/focus on the Ã— only. Success/error are tones, not states.

### 9.9 Tooltip

Surface `--elev-3`, border `--border-strong`, text `--fg` 12/16, padding 4 x 8, radius 4, max-width 240, optional Kbd. Opens on hover after 400 ms (immediately if another tooltip closed within 300 ms) and on keyboard focus after 150 ms; closes on leave, blur, Escape or scroll; stays open while hovered (WCAG 1.4.13). `role=tooltip` with `aria-describedby` on the trigger. Never carries essential or interactive content. Replaces the 210 native `title` attributes on icon controls and the CSS `data-tip` in the activity bar. 100 ms opacity only.

### 9.10 Menu, Popover, ContextMenu

One `Menu` primitive and one `Popover` primitive, replacing `Popover.tsx`, `ContextMenu.tsx`, `StatusPopover.tsx`, `MentionMenu.tsx` and the notification panel (UI-005, UI-009).
- Surface `--panel-2`, border `--border-strong`, radius `--r-sm`, padding 4, `--shadow-2`, min-width 180, max-height with scroll, rendered in a portal with `position: fixed`, flips and clamps (existing `Popover` logic is the base).
- Items: height `--row-h`, padding-x 8, radius `--r-xs`, icon 14, label 13, trailing Kbd or check 12 `--dim`. Hover/focus: `--hover` background (also an inset 1 px outline in forced-colors). Active: `--elev-3`. Disabled: dim, skipped by arrows. Checked: `menuitemradio/checkbox` with a check. Danger: `--bad` text. Separator: hairline. Section label: 12/600 `--dim`.
- Behaviour: opened by pointer or keyboard, focus moves into the menu (first item for keyboard, the container for pointer) **after** the entrance frame; Escape, Tab and outside press close it and return focus to the trigger; arrows, Home/End and typeahead move; opening one closes the others.
- Popover (non-menu content such as the mode picker, `role=dialog`): same surface, padding 8-12, traps nothing but closes on Escape and restores focus.
- Motion: 120 ms opacity and 4 px translate in, 80 ms opacity out; instant under reduced motion.
- States of the trigger: `aria-expanded`, pressed look (`--elev-3`).

### 9.11 Dialog

Modal on a `--scrim` backdrop without blur. Surface `--panel`, border `--border-strong`, radius `--r-md` (12), `--shadow`, padding 24, widths 400 (confirm), 560 (form), 720 (large), max-height 85% with an internal scroll. Title 16/600, body 13/20 (`--dim` for secondary lines), footer buttons right-aligned, gap 8, cancel left of confirm. `role=alertdialog` for destructive confirmations (initial focus on Cancel) and `role=dialog` otherwise (initial focus on the first field or the primary action), `aria-modal`, `aria-labelledby`, `aria-describedby`, focus trap, Escape closes unless busy, focus returns to the trigger, background `inert`. Portalled (existing `ConfirmDialog` is the base; keep the in-progress portal work). States: loading (confirm button loading, Escape and Cancel disabled while the action is in flight), error (Banner above the footer, dialog stays open), success (closes, then a Toast). Motion: 160 ms opacity plus scale .98 -> 1, exit 100 ms.

### 9.12 Toast

Bottom-right stack, max 3, width 360, surface `--panel-2`, border `--border-strong`, radius `--r-sm`, `--shadow-2`, padding 12, icon 14 in the tone colour, message 13, optional action (Button link) and a close IconButton. Auto-dismiss 5 s; errors persist until dismissed (existing rule "Errors always show"); pause on hover and focus; polite live region (`role=status`), `role=alert` for errors. Motion: 160 ms fade and 8 px rise; exit 100 ms fade. Never used for validation errors (those are inline).

### 9.13 Card, Row, List item

| Item | Spec |
|---|---|
| Card | `--panel`, 1 px `--border`, radius `--r-sm`, padding 16, **no shadow, no gradient, no hover glow, never nested**. Interactive card: hover border `--border-strong`, focus ring, selected border `--accent`; the whole card is one button or link (or has one primary link) |
| Row | height `--row-h` (one line) or `--row-h-2`; padding-x 12; icon 14, title 13/500, meta 12 `--dim` right-aligned tabular. Hover `--hover`; selected `--accent-soft` plus inset 2 px `--accent` bar; focus ring inset; disabled dim; loading = skeleton row; drag over = dashed border. Rows are separated by nothing (list) or a hairline (table, settings) |
| Item actions | revealed on hover and on focus-within as ghost IconButtons; always present in the DOM and tab order |

### 9.14 Table

Used for Activity, Jobs, Artifacts (list view), Extensions. Header 28 px sticky, 12/500 `--dim`, sentence case, bottom hairline; row `--table-row-h`; cells padding-x 12; numeric columns right-aligned and tabular; hairline `--border-soft` between rows; hover `--hover`; selected as Row. Sortable header is a button with `aria-sort` and a 12 px chevron. Semantics: native `<table>` or `role=table` (not `grid` unless cells are interactive). States: empty row (EmptyState inline), loading (skeleton rows with the same heights), error (Banner above the table with Retry), partial (footer "Showing the first 200").

### 9.15 Empty state

Title 14/600, description 13 `--dim` (max 48ch), optional primary action and a link. Left-aligned inside a panel or centred in a full page; optional 20 px icon in `--dim` (no tinted tile, no dashed box, no illustration, no animation). Variants: **first use** (what this is and the one action), **no results** (names the query and offers Clear filter), **error** (use Banner), **offline/unsupported** (existing `RequestStatus` copy). Must never show invented sample data; the `mock data` pill stays for demo backends.

### 9.16 Skeleton and loading

Skeleton rows mirror the final layout (same heights and radii 4), fill `--panel-2`, opacity pulse .6 <-> 1 over 1.4 s (static under reduced motion), shown only after 150 ms and for at least 300 ms. Spinner: 14/16/20 px, 0.8 s linear; under reduced motion it keeps rotating at 1.6 s (UI-007) and is paired with text. Progress bar: 4 px, determinate fill `--accent`; indeterminate slides 1.2 s (reduced: static 40% bar with a label). Streaming is a blinking caret (1 s steps; reduced: solid), not a shimmer. Regions set `aria-busy`; one `role=status` message announces the start and the end.

### 9.17 Form field with validation

Field = label (13/500) + hint (12 `--dim`) + control + message (12). Two layouts: stacked (label above) and settings row (label and description left, control right, stacks below 640 px container). Required fields say "(required)" in the label. Validation: on blur, then on change once an error exists, and on submit with a summary Banner linking to the first error. The control gets `aria-invalid` and `aria-describedby` for hint and error; the message sits in a polite live region and uses an icon plus text in `--bad`. Success text appears only after an async check. Disabled controls state why in the hint. Loading shows the control's own spinner.

### 9.18 Banner and Alert

Inline, full width of its container, radius `--r-sm`, padding 8 x 12, icon 16 in the tone colour, optional title 13/600, text 13, actions right or below, optional dismiss. Fill `color-mix(tone 8%, panel)`, border 1 px `color-mix(tone 30%, border)`. Variants info, success, warning, error. `role=status` for info/success, `role=alert` for error and blocking warnings. Never inside a card with its own border (then borderless, tint only). Replaces `.set-banner`, `.ext-banner`, `.perm-hint`, `.inline-err`, `.art-note`, the amber callouts and the chat `ErrorCard` body (UI-013).

### 9.19 Kbd

`<kbd>`, 11 px mono, height 18, min-width 18, padding-x 4, radius 4, 1 px `--border-strong`, fill `--panel-2`, text `--dim`. One element per key; render "Ctrl+B" as two with a thin gap. Shown in menus, tooltips, the Shortcuts section and the composer hint. Replaces `.mm-keys kbd`, `.ctx-kbd`, `.q-opt` number tags.

### 9.20 Other shared pieces

Avatar/agent mark (`agent-dot`, 8 px accent dot only), Progress (above), Divider, Link, Code inline (`--code-bg`, radius 4, 12.5 -> 12 px mono), Spinner, VisuallyHidden, ErrorBoundary (page, zone, root; UI-002).

### 9.21 Primitive checklist (what must exist before pages migrate)

`Button, IconButton, Input, Textarea, Select, Checkbox, Switch, Radio, Segmented, Tabs, Badge, Tag, StatusDot, Tooltip, Menu, Popover, Dialog, Toast, Card, Row, Table, EmptyState, Skeleton, Spinner, Progress, Field, Banner, Kbd, PageContainer, PageToolbar, Section, Stack, SplitPane, PanelHeader, ErrorBoundary`. A dev-only showcase route (`?ui=1`) renders each in every state in both themes for visual QA and the scripted accessibility pass (Stage 2).

## 10. Motion

Tokens: `--dur-fast` 120 ms, `--dur-base` 160 ms, `--dur-slow` 200 ms (existing values kept); `--ease-out: cubic-bezier(.2,.7,.2,1)` for entrances and state changes, `--ease-in-out: cubic-bezier(.65,0,.35,1)` for size changes. `--ease-spring` is removed. **No literal durations or easings in CSS or GSAP**: GSAP reads `tokenSeconds("--dur-*")` from `lib/tokens.ts` and a shared ease map; a lint in `check-css.mjs` flags `ms`/`s` literals in `transition`/`animation` outside `theme.css`.

| Interaction | Duration | Easing | Properties |
|---|---|---|---|
| Hover, press, selected colour | `--dur-fast` | out | background, border-color, color only |
| Focus ring | 0 | | instant |
| Tooltip | open delay 400 ms, 100 ms fade | out | opacity |
| Menu, popover in / out | 120 / 80 ms | out | opacity, translateY(4px) |
| Dialog in / out | 160 / 100 ms | out | opacity, scale .98 -> 1; scrim opacity |
| Toast in / out | 160 / 100 ms | out | opacity, translateY(8px) |
| Side bar, right and bottom panel toggle (button or shortcut only) | `--dur-slow` | in-out | size |
| Disclosure (worklog, accordion) | `--dur-base` or instant | out | height, opacity |
| Theme switch | 150 ms | linear | colour cross-fade (shorten `themeFade` from 350-380 ms) |
| Spinner | 0.8 s loop | linear | rotate |
| Skeleton | 1.4 s loop | in-out | opacity |
| Streaming caret | 1 s steps | steps | opacity |
| New live message | 120 ms | out | opacity only (history never animates) |

**Never animate:** page or activity switches (content swaps instantly; remove `PageShell` stagger and `ghostOut`), layout size during a sash drag, text content (no count-up tickers, no typewriter on non-streaming text), list reorders or long-list entrances, scroll position (no smooth scroll hijack), box-shadow, filter or backdrop-filter, gradients, hover lifts or magnetic effects, anything infinite except spinner, skeleton and caret, the launch intro, hero or illustration idle loops.

**Reduced motion** (OS setting or Settings > Motion): remove transforms, scale and travel; keep opacity transitions at <= 100 ms; spinners keep rotating (slower, 1.6 s) and always come with text; skeletons become static; caret becomes solid; indeterminate progress becomes a static labelled bar; programmatic scrolling is instant. "Off" additionally removes opacity transitions. Never use `animation: none` on a loading indicator (UI-007). Motion preference changes are applied through one `data-motion` attribute that CSS and GSAP both read.

## 11. Page patterns

Each activity has one pattern so pages stop looking alike. The side bar is **index and navigation**; the page is **content and workflow** (UI-003).

| Page | Pattern | Side bar | Page body | Empty / loading / error |
|---|---|---|---|---|
| Chat | **Conversation canvas** | conversations grouped by date, search, workspace switcher | no page header (title in the title bar, rename inline); column 760; assistant text unboxed on the canvas; user message in a `--panel-2` block right-aligned (max 80%); tool and worklog collapsed to one-line rows; approvals, questions and plans are interrupt blocks above the composer (max 40% of the editor, scroll inside); composer = one bordered surface (radius 8) with its toolbar inside (attach, image, mode, thinking, voice, send, run as task); dock budget: thread >= 45% of editor height | empty: heading, 4 suggestion rows, workspace line; loading: skeleton message rows; error: Banner in the thread with Retry |
| Tasks | **Queue + detail** (master-detail) | task list grouped Needs input, Running, Queued, Done, Failed with status icons, search | nothing selected: New task form (prompt, mode Select, attachments, Start) above a short recent list; selected: task header (title, status Tag, actions) then Plan, Steps, Output, Result sections; no stat tiles, no card list | empty: explains tasks and offers the form; failed: Banner with the error and Re-run |
| Artifacts | **File browser** | folder tree and type filter (toggle rows), nothing else | `PageToolbar` (search, sort Select, list/grid Segmented) then a table (name, kind, size, modified) or grid; preview opens in the **right panel**, not an inline drawer | empty: how files get here; no results: clear filter |
| Memory | **Notebook** | search, tag filter, list (Project notes pinned, then memories) | selected note edited in place (autosave with a "Saved" status), "New memory" in the toolbar; rows not cards | empty: what memory is, add button |
| Extensions | **Catalog and management** | the three kinds (Skills, MCP servers, Agents) with counts; **no tabs on the page** | toolbar (search, filter: all, enabled, needs approval, Add) then a table (name, source, status Tag, Switch); selection opens a detail in the right panel; Add and New agent are dialogs with a preview | empty per kind; error rows with the connection message and Retry |
| Settings | **Grouped form** | the 9 sections | one column 720; sections separated by hairlines (no card per section); rows = label and description left, control right; instant apply with an inline "Saved" status; destructive actions last in a "Danger zone" section | load error Banner; secrets never shown |
| Activity | **Timeline log** | kind filters | table grouped by day (time, kind icon, title, status), rows expand for detail; counts in the filter, no tiles | empty: what appears here |

Panels (bottom and right) are tools, not pages: `PanelHeader` + tabs, dense rows (28), mono output, each feature has exactly one home (UI-016): Jobs and Terminal in the bottom panel, Plan and Undo in the right panel, mode in the composer (mirrored read-only in the status bar).

Status bar: 24 px, items 24 px hit areas, priority-based collapse kept; layout toggles live here and in a View menu, not in the title bar.

## 12. Don'ts (with the places to change)

| Don't | Where it exists now | Do instead |
|---|---|---|
| Gradients on fills, borders, text | `theme.css:62-63,72,78`, `motion.css:25,31-33,58,108`, `workbench.css:6` | solid tokens |
| Glow, halo and coloured shadows | `--glow`, `--glow-soft` (`theme.css:70,76`; `motion.css:35,46-47,67,114`) | border and background changes |
| Backdrop blur, glass | `motion.css:27-30` | solid `--panel` or `--panel-2` |
| Sheen sweeps, magnetic chips, count-up tickers, hover lifts | `motion.css:43-45`, `EmptyState.tsx:23`, `Motion.tsx`, `chat.css:9` | none |
| Idle loops and illustrations | `HeroWorkbench.tsx`, `orbit-spin` | static empty state |
| Oversized radii and pills for non-pills | 24 px composer, 18 px bubble, 16 px empty card, 999 px chips (`chat.css:9,32,88`; `pages.css`) | radii 4/6/8/12 |
| Cards in cards, boxed sections | Settings, Extensions agent form, artifacts drawer, Memory | hairlines and spacing |
| Coloured left rules and stripes on cards | `.task`, `.ext-card`, `.session.active` (`motion.css:65`) | status icon plus text; selection bar on rows only |
| Pulsing rings and animated box-shadow | `motion.css:99-104` (`--attn`) | static 2 px emphasis, one-shot highlight |
| Stat tiles for counts that already exist in a filter | `TasksPage.tsx:319-323`, `ActivityPage.tsx:21-23` | counts in the filter control |
| Repeating a title three times | title bar + side bar + page header | title once; toolbar carries actions |
| The same feature in 3-4 places | Jobs, Undo, Plan, layout toggles | one home (section 11) |
| Native `title` tooltips and native `<select>` | 210 `title`, 7 `<select>` | Tooltip, Select |
| Uppercase tracked micro-labels | `letter-spacing .07em` headings, `.stat-l` | sentence case 12/600 |
| `animation: none` on spinners under reduced motion | `theme.css:165-167`, `motion.css:17` | slower rotation plus text |
| `!important` outside the reduced-motion and drag-cursor cases | `motion.css:4-18`, `workbench.css` | specificity through structure |
| New colour literals, new radii, spacing or font sizes outside the scales | 1,160 `px` literals today | tokens; `check-css` fails the build |
| Two CSS files defining the same component | `.card` (pages/motion), `.empty-copy` (chat/features/motion), `.composer` | one owner file per component |

## 13. Token reference

### 13.1 New and changed tokens (layer 3, `:root`)

```css
:root {
  /* type */
  --fs-2xs: 11px; --fs-xs: 12px; --fs-sm: 13px; --fs-base: 14px; --fs-lg: 16px; --fs-xl: 20px; --fs-2xl: 24px;
  --fw-regular: 400; --fw-medium: 500; --fw-semibold: 600;
  --lh-tight: 1.3; --lh-ui: 1.4; --lh-body: 1.55;
  /* space (4px base) */
  --s-0h: 2px; --s-1: 4px; --s-1h: 6px; --s-2: 8px; --s-3: 12px; --s-4: 16px; --s-5: 24px; --s-6: 32px; --s-7: 40px; --s-8: 48px;
  /* radii */
  --r-2xs: 4px; --r-xs: 6px; --r-sm: 8px; --r-md: 12px; --r-pill: 999px;
  /* density (comfortable) */
  --control-h: 32px; --control-h-sm: 28px; --control-h-lg: 36px; --row-h: 32px; --row-h-2: 52px; --table-row-h: 36px;
  --panel-header-h: 32px; --tab-h: 32px; --toolbar-h: 40px; --titlebar-h: 36px; --statusbar-h: 24px; --activitybar-w: 48px;
  --icon-xs: 12px; --icon-sm: 14px; --icon-md: 16px; --icon-lg: 20px;
  /* widths */
  --w-reading: 760px; --w-form: 720px; --w-list: 960px; --w-wide: 1200px;
  /* elevation: flat by default */
  --shadow-1: none;
  --shadow-2: 0 4px 12px color-mix(in srgb, var(--t-shadow-color) var(--shadow-pct-2), transparent);
  --shadow: 0 16px 40px color-mix(in srgb, var(--t-shadow-color) var(--shadow-pct-3), transparent);
  /* motion */
  --dur-fast: 120ms; --dur-base: 160ms; --dur-slow: 200ms;
  --ease-out: cubic-bezier(.2, .7, .2, 1); --ease-in-out: cubic-bezier(.65, 0, .35, 1);
  --tone-fill-pct: 14%; --tone-fg-pct: 100%;      /* chip recipe, dark */
}
:root[data-theme="light"] { --tone-fill-pct: 10%; --tone-fg-pct: 75%; --shadow-pct-2: 12%; --shadow-pct-3: 18%; }
:root[data-density="compact"] { --control-h: 28px; --control-h-sm: 24px; --control-h-lg: 32px; --row-h: 28px; --row-h-2: 44px; --table-row-h: 28px; --panel-header-h: 28px; --tab-h: 28px; --activitybar-w: 44px; }
```

Semantic additions (layer 2, derived from layer 1 only): `--accent-hover`, `--accent-active`, `--user-bg: var(--panel-2)`, `--tone-fill: color-mix(in srgb, var(--tone) var(--tone-fill-pct), var(--panel))`, `--tone-fg: color-mix(in srgb, var(--tone) var(--tone-fg-pct), var(--fg))` (components set `--tone` to `var(--ok)` etc.).

### 13.2 Component tokens (examples; each primitive owns its set)

`--btn-h: var(--control-h)`, `--btn-px: var(--s-3)`, `--btn-radius: var(--r-xs)`, `--input-h`, `--input-px`, `--menu-item-h: var(--row-h)`, `--menu-radius: var(--r-sm)`, `--dialog-radius: var(--r-md)`, `--tooltip-delay: 400ms`.

### 13.3 Deleted tokens and consumers

`--grad`, `--grad-hover`, `--grad-border`, `--glass`, `--glass-strong`, `--wash`, `--sheen`, `--glow`, `--glow-soft`, `--user-bubble` (gradient), `--r-lg`, `--fs-meta`, `--fs-status`, `--fs-md`, `--fs-title`, `--ease-spring`, `--spring`, `--wash-pct`, `--sheen-pct`, `--glow-pct`, `--glow-soft-pct`, `--glass-pct`, `--glass-strong-pct`. Each stays as a deprecated alias (to the nearest solid or token) during Stages 1-10 so unmigrated CSS keeps working, then is removed in Stage 11 when `check-css` begins to fail on any use.

### 13.4 Old to new quick map

| Old | New |
|---|---|
| `.btn` / `.btn.small` / `.btn.primary` / `.btn.danger` | `Button` md / sm / primary / danger |
| `.icon-btn`, `.icon-btn.sm`, `.outlined`, `.on`, `.act-btn`, `.sb-act` | `IconButton` (sm, md, toggle) |
| `.new-btn`, `.task-btn`, `.tool-pill`, `.mode-pill`, `.voice-pill` | `Button` secondary/ghost or composer toolbar buttons |
| `.chip` (suggestions) | suggestion `Row` |
| `.chip`, `.fchip`, `.sb-chip`, `.seg`, `.segmented`, `.view-toggle` (filters, toggles) | `Segmented` or toggle `IconButton` |
| `.status-chip`, `.mode-chip`, `.src-badge`, `.set-badge`, `.needs-badge`, `.tag`, `.badge`, `.nav-badge`, `.sb-badge`, `.panel-badge`, `.count` | `Tag` / `Badge` |
| `.field`, `.art-search`, `.mem-search`, `.pn-search`, `.sb-search`, `.path-form input` | `Input` (search variant) in `Field` |
| `<select>` | `Select` |
| checkbox toggles, `.switch` | `Switch` / `Checkbox` |
| `.card`, `.panel`, `.stat`, `.task`, `.ext-card`, `.mem-card`, `.empty-card` | `Card` or `Row`/`Section` (no nested cards) |
| `.popover`, `.ctx-menu`, `.sb-pop`, `.mm`, `.np-*` | `Menu` / `Popover` |
| `.dlg`, `.img-dlg`, `.drawer`, `.mode-confirm` | `Dialog` (right-panel preview for artifacts) |
| `.toast`, `.notice`, `.set-banner`, `.ext-banner`, `.perm-hint`, `.inline-err`, `.art-note` | `Toast` or `Banner` |
| `.empty-card`, `.empty-note`, `.pn-empty`, `.panel-empty`, `.mm-empty`, `.np-empty`, `.sb-empty` | `EmptyState` |
| `.skeleton-lines`, `.mm-skel-row`, `.spin` | `Skeleton`, `Spinner` |
| `PageShell` header (60 px) + subtitle | `PageToolbar` (40 px) |
| `title="..."` on icon controls, `data-tip` | `Tooltip` |

## 14. Migration plan

Principles: incremental, each stage ships a working app and leaves the checks green; nothing is deleted before its consumers are gone; parallel agents own disjoint files. Decoration is removed per file as each stage touches it, and `motion.css` is deleted only in Stage 11.

### 14.1 Standing acceptance checks (every stage)

| Check | Command or method | Pass rule |
|---|---|---|
| CSS guard | `pnpm --filter ./apps/desktop check:css` | ok (extended in Stage 0: also fails on `gradient(`, `backdrop-filter`, `text-shadow`, growth of `!important`, literal `ms`/`s` durations and off-scale `px` for padding/margin/gap/radius/font-size outside `theme.css`/`tokens.css`) |
| Layout checks | `pnpm --filter ./apps/desktop check:layout` (needs `dev:vite` on a port; pass the base URL) | **no new failures** versus the Stage 0 baseline (audit baseline on a concurrently edited tree: 1,215 ok / 36 FAIL; triage and fix or re-baseline the pre-existing 36 in Stage 0) |
| Unit tests | `pnpm --filter ./apps/desktop test` (vitest, `src/**/*.test.ts`) | green; add tests for new logic (autoOpen budget, density migration, ErrorBoundary, primitives' state classes) |
| Build | `pnpm --filter ./apps/desktop build` | succeeds; main JS <= 640 kB (baseline 637), CSS target <= 110 kB (baseline 142) by Stage 11, never growing |
| Screenshots | `scripts/visual-qa.mjs` (Stage 0): scenes from the audit at 1280x800 dark + light, 900x600 dark, 700x600 dark (zoom), 1920x1080 dark; reviewed by a human, stored outside git or in a `qa/` folder | no unreviewed diff; all scenes of the stage's pages captured in every state listed in section 9 |
| Accessibility script | `scripts/a11y-check.mjs` (Stage 0, port of the audit's script) | 0 missing names, 0 missing labels, 0 contrast failures < 4.5 for text, 0 targets < 24 px, tab order unchanged or improved |
| Keyboard | manual walkthrough of the stage's flows (Tab, arrows, Enter, Escape, F6, shortcuts) | every control reachable, focus visible, Escape closes overlays and returns focus |
| Reduced motion | emulate `prefers-reduced-motion` and set Motion = Off | spinners still rotate or are text-labelled, nothing slides |

### 14.2 Stages, ownership and acceptance

File ownership is by path; an agent edits only its paths and requests changes elsewhere through the owner. `theme.css` is owned by Stage 1 alone (after the split, `tokens.css`).

| Stage | Goal | Owner paths (exclusive) | Depends on | Acceptance (beyond 14.1) |
|---|---|---|---|---|
| **A0** (do first, no visual change) | Fix the two P0s: UI-001 dock budget, auto-open height rule, composer chrome folding; UI-002 ErrorBoundary (page, zone, root) with lazy-chunk retry | `components/ChatView.tsx`, `Composer.tsx`, `ModeBar.tsx`, `TodoPanel.tsx`, `styles/chat.css` (dock/composer parts), `lib/workbench/autoOpen.ts` + test, new `components/ErrorBoundary.tsx`, `workbench/Workbench.tsx`, `workbench/Zone.tsx` | none | `check-layout` new assertions: thread >= 240 px at 1280x800 after a turn with panel open and >= 160 px at 900x600; a thrown error in a lazy page shows the boundary with Retry (unit/e2e test) |
| **0** Tooling and baseline | Add `scripts/visual-qa.mjs` and `scripts/a11y-check.mjs` (ports of the audit scripts); extend `check-css`; re-run and triage `check-layout`; capture baseline screenshots | `scripts/**`, `apps/desktop/package.json` scripts only | A0 optional | scripts run in CI-like mode; baseline recorded; check-css rule set documented |
| **1** Tokens | Split `theme.css` into `tokens.css` (layers 1-3 + deprecated aliases), `base.css` (reset, scrollbars, focus), leave component rules in place; then flip scales (type, spacing, radii, density, title bar 36, shadows, motion tokens); add `input.border` to the two default themes; regenerate `lib/tokens.ts` from CSS; density attribute + layout schema v2 migration | `styles/theme.css` -> `tokens.css`/`base.css`, `main.tsx` imports, `lib/tokens.ts`, `src/themes/*.json`, `lib/theme/**`, `lib/layout/schema.ts` + migration test | A0 | `themes.test.ts`, `tokens.test.ts`, `layout.test.ts` updated and green; no visual regression except intended token value changes; contrast table (3.2) re-verified for all six themes |
| **2** Primitives | Build `src/ui/**` and `styles/ui.css` (section 9.21) plus the `?ui=1` showcase route (dev only); unit tests per primitive (state classes, aria, keyboard); fold `pages/settings/ui.tsx` and `pages/extensions/shared.tsx` helpers where they overlap | `src/ui/**`, `styles/ui.css`, showcase route file | 1 | showcase renders every state in 2 themes without console errors; a11y script clean on the showcase; keyboard map documented per primitive |
| **3** Shell chrome | Title bar 36 px (UI-011), activity bar overflow and 20 px icons (UI-010), status bar hit areas (UI-015), panel headers and tabs (Tabs primitive), sashes, toasts, remove gradient and wash from chrome | `styles/layout.css`, `workbench.css`, `panels.css`, `components/TitleBar.tsx`, `workbench/ActivityBar.tsx`, `statusItems.tsx`, `Zone.tsx`, `PanelHost.tsx`, `Sash.tsx`, `components/Toasts.tsx`, `workbench/panels/**` | 1, 2 | `check-layout` pins updated deliberately (activity row, title bar 36, status 24); 200% zoom shows Settings reachable; no gradient or blur in chrome |
| **4** Overlays | One `Menu`, `Popover`, `Dialog`, `Tooltip`; migrate `ConfirmDialog` (keep the in-progress portal), `ContextMenu`, `StatusPopover`, `MentionMenu`, image dialog, notification list, mode picker; replace `title=` on icon controls | `components/Popover.tsx`, `ContextMenu.tsx`, `StatusPopover.tsx`, `MentionMenu.tsx`, `ConfirmDialog.tsx`, `Images.tsx` (dialog part), `styles/composerMenu.css`, dialog rules in `features.css` | 2; coordinate with the in-progress ConfirmDialog work | UI-009 verified in Electron (focus in menu on open, Escape closes, focus returns); focus trap and return verified; `check-layout` portal assertions green |
| **5** Chat | Conversation canvas pattern: unboxed assistant text, quiet user block, 8 px composer, interrupt blocks, one-line worklog rows, hero removed, error card as Banner, todo/progress in one place | `styles/chat.css`, `markdown.css`, `math.css`, `modes.css`, `email.css`, `images.css`, `components/MessageList.tsx`, `PermissionCard.tsx`, `PlanCard.tsx`, `QuestionCard.tsx`, `ErrorCard.tsx`, `WorkLog.tsx`, `StepRow.tsx`, `AgentSteps.tsx`, `EmptyState.tsx`, `HeroWorkbench.tsx` (delete), `EmailPreview.tsx`, `EmailRevisePanel.tsx`, `lib/markdown.tsx` | 1, 2, 4, A0 | all chat scenes from the audit captured (empty, markdown, math, tools, approval, plan, question, error, email, progress, panels demo) in 5 configs; no gradient/blur/glow in chat CSS |
| **6** Navigation and page chrome | Side bar views as index only (UI-003), `PageToolbar` replaces `PageShell` header (UI-012), remove page entrance choreography (UI-032) | `workbench/views/**`, `styles/sidebar.css`, `components/PageShell.tsx`, `styles/pages.css` (shrinks to layout helpers), `workbench/appContext.tsx`/`useWorkbench.tsx` only if routing changes | 1-3 | each activity shows its content once; page switch is instant |
| **7** Tasks + Activity | Queue + detail; timeline log; unified task state machine (UI-018) | `pages/TasksPage.tsx`, `pages/ActivityPage.tsx`, `workbench/views/TasksSideBar.tsx`, `workbench/panels/TaskPanel.tsx`, `lib/tasks.ts` + tests | 2, 6 | one definition of running everywhere; terminal tasks never show a live spinner; screenshots of states: empty, running, needs input, done, failed, many tasks |
| **8** Artifacts + Memory | File browser with right-panel preview; notebook list with autosave status | `pages/ArtifactsPage.tsx`, `pages/MemoryPage.tsx`, `workbench/views/ArtifactsSideBar.tsx`, `MemorySideBar.tsx`, `workbench/panels/PreviewPanel.tsx`, `lib/artifacts.ts`, `lib/memories.ts` | 2, 6 | native select gone; preview shares one implementation; empty/no-results/error states captured |
| **9** Extensions | Single navigation (side bar), table lists, Add and New agent as dialogs, switch primitive | `pages/ExtensionsPage.tsx`, `pages/extensions/**`, `styles/extensions.css`, `lib/extensions.ts` + tests | 2, 4, 6 | no page tabs; `aria-controls` valid; permission and approval copy unchanged |
| **10** Settings | Grouped form pattern; re-audit after the in-progress round lands, then migrate remaining rules to primitives | `pages/SettingsPage.tsx`, `pages/settings/**`, `styles/settings.css`, `lib/settings/**` | 2, 4; the in-progress Settings round must have landed | no card per section; rows stack below 640 px; 200% zoom navigation not clipped (UI-017) |
| **11** Decoration and dead code | Delete `motion.css`, GSAP helpers no longer used (`magnetic`, `countUp`, `springPress`, `ghostOut`, intro), deprecated tokens, unused classes and keyframes; move remaining GSAP durations to tokens; `check-css` forbids any resurrection | `styles/motion.css`, `styles/features.css`, `styles/appearance.css`, `lib/motion.ts`, `workbench/intro.ts`, `components/Motion.tsx`, `hooks/useMotion.ts` | 3-10 | CSS bundle <= 110 kB, no `!important` outside the two allowed cases, motion tests (`motion.test.ts`) updated |
| **12** QA and hardening | Responsive pass (all size classes, DPR 2, zoom 150/200), keyboard-only pass of main flows, a11y re-run in all six themes, performance check (streaming frame time, long conversation, large artifact folder against the real sidecar), update `WORKBENCH_PLAN.md` | docs and test files only | 1-11 | audit findings table closed or explicitly deferred; screenshots reviewed in dark and light and `hc` |

Parallelism: A0, 0 and 1 can run at once (disjoint paths). After 2, stages 3, 4 and 5 can run in parallel; 6 starts after 3 (shared `PageShell`/side bar chrome); 7-10 run in parallel after 6; 11 and 12 are last.

### 14.3 Rollback and safety

- Each stage lands as small commits behind unchanged public contracts (props of `ChatView`, transport/RPC contract, layout schema except the documented v2 migration with a test).
- The layout store migration keeps a corrupt-blob fallback (existing `coatcard.layout.corrupt`).
- Deprecated aliases (13.3) keep unmigrated screens rendering until Stage 11.

## 15. Progress checklist

Status values: Not started / In progress / Done / Blocked. Updated by the stage owner in the pull request that completes the stage.

| Stage | Scope | Closes audit findings | Owner | Status |
|---|---|---|---|---|
| A0 | Dock budget, auto-open rule, ErrorBoundary | UI-001, UI-002 | Chat + Shell agents | Done (dock budget, auto-open height rule and ErrorBoundary landed; unit tests and layout assertions green) |
| 0 | Tooling, baseline, check-css rules | (enables all) | Tooling agent | Done (`visual-qa`, `a11y-check`, check-css ratchet, `check-all` and baselines in `scripts/baselines/`; see `scripts/README.md`) |
| 1 | Tokens, scales, density, themes | UI-006, UI-008 (tokens), UI-025, UI-026 (part) | Tokens agent | Done. tokens.css/base.css/fonts.css split, Inter Variable bundled, scales and density flipped, `input.border` in all six themes, layout schema v2 (`density`) |
| 2 | Primitives and showcase | UI-005, UI-014, UI-021, UI-022, UI-028 | Primitives agent | Done. `src/ui/**` (barrel `src/ui/index.ts`) + `styles/ui.css` (zero growth in every check-css rule); dev-only showcase `/?ui=1` (`src/ui/showcase/`, absent from `vite build`); 81 unit tests in `src/ui/*.test.ts` (position math, roving/typeahead/trap logic, state/aria builders, SSR markup); `scripts/ui-showcase-check.mjs` drives the showcase in headless Chrome (6 themes x 2 densities: contrast, targets, focus rings, console; keyboard flows). Notes: Select is native-based (styled), not a Menu-listbox; overlays have enter animations only (no exit); elevation shadow is applied inline from the components to keep `box-shadow` at 0 in `ui.css`; Toast viewport (`ToastViewport`) is built on the existing store but Stage 3 still has to mount it in place of `components/Toasts.tsx`; `pages/settings/ui.tsx` and `pages/extensions/shared.tsx` NOT folded (markup/class names would change the screens), migrate them in Stages 9-10; ui.css adds about 24 kB (4 kB gzip) to the CSS bundle until legacy CSS is removed |
| 3 | Shell chrome | UI-010, UI-011, UI-015, UI-016 (layout toggles) | Shell agent | Done. Title bar 36 px and flat (no gradient): side bar toggle, app name and context title, voice pill (Button primitive, no ripple or glow), mute only while voice is on, window controls; the layout toggles, theme switch and overflow menu were removed (the status bar, activity bar and shortcuts carry them). Activity bar: 20 px icons, item height 48 (40 below 520 px window height), the first six items scroll (thin scrollbar) and Settings is pinned below them, so Settings stays reachable at 200% zoom; the Glide pill is replaced by CSS only (2 px accent bar + accent icon) and the CSS `data-tip` tooltip by the ui `Tooltip` (portalled, not clipped by the scroll area). Status bar: every control is the full 24 px high with a 24 px minimum width (the bar's own border moved to `.wb-body`), the wash is gone, a flat 2 px permission-mode line stays. Panel headers use the `Tabs` primitive (dense, `panelless`: only the active view is mounted, so the body is the one shared `tabpanel` and tabs carry no `aria-controls`; tabs keep `data-tab` for tests) and `IconButton`; uppercase tracked labels removed. `ToastViewport` is mounted (`components/Toasts.tsx` re-exports it, so `Workbench.tsx` is unchanged); old `.toast*` CSS deleted. Sashes: 2 px visible line inside the unchanged 8 px hit area. `check-layout`, `check-composer` and `layout.test.ts` selectors updated (see the Stage 3 report): glide pill checks replaced by 20 px icon + accent bar checks, `.panel-tab`/`.panel-glide` to `.ui-tab.is-on` + 2 px underline, `.toasts`/`.toast*` to `.ui-toasts`/`.ui-toast`. Not done: panel CONTENT buttons (`pn-*`, `.btn.small`, `.icon-btn.small`) are not yet primitives (Stages 7-8 own those panels); status bar items still use `title=` (Stage 4 replaces with Tooltip); motion.css still holds the legacy titlebar gradient (overridden by `.shell > .titlebar`) until Stage 11 |
| 4 | Overlays and tooltips | UI-009, UI-029, UI-005 (popups) | Overlay agent | Done (in headless Chrome; Electron NOT verified). `ConfirmDialog` (props unchanged: danger->destructive, onCancel->onClose, scrim click still cancels) and the image dialog are the shared `Dialog` (Portal at `document.body`, flat scrim, focus trap, inert background, Escape, focus return). `Popover` (open/onClose API kept), `ContextMenu`/`useContextMenu`, `StatusPopover` (API kept, also the notification list) render the `ui-popover`/`ui-menu` surface with shared hooks: focus moves in after the entrance frame (first item for keyboard opens, the container for pointer opens, UI-009), Escape/Tab close and return focus, outside press closes, opening one overlay closes the others (`createExclusive`, unit tested). `MentionMenu` keeps its combobox/listbox behaviour (never takes focus) and uses menu tokens, shared `Kbd`, no gradient shimmer. Image chip/thumbnail `title=` replaced by `Tooltip`. Legacy `.dlg*` rules removed from `features.css`. Notes: GSAP enter/exit tweens dropped (CSS enter only, no exit, as in Stage 2); legacy `.ctx-*` (sidebar.css), `.sb-pop` (panels.css), `.popover*` (base/modes/motion.css) are now unused and left for their owners/Stage 11; `scripts/check-layout.mjs` and `check-composer.mjs` selectors moved to `.ui-menu`, `.ui-status-pop`, `.ui-dialog`, `.ui-scrim`, `.ui-popover`; context menu `shortcut: "current"` (statusItems) renders as a Kbd, Stage 3 should switch it to a check |
| 5 | Chat | UI-004 (chat), UI-013, UI-019, UI-020, UI-033 | Chat agent | Done. Conversation canvas: unboxed assistant text, quiet `--panel-2` user block, one `.composer` surface (radius 8) with the toolbar inside (attach, mode/Jobs/Undo, thinking, voice, mute only when voice is on, Run as task, send); interrupts (permission, plan, question, email review) share one calm `.int` block with tone via `data-tone` and sit in `.dock-blocks`, which shrinks and scrolls on its own while the composer never shrinks (so the mode chips can no longer be cut off; the composer stays visible with a plan card on purpose, enforced by `check-layout` budget checks); with an interrupt pending the dock may take 55% of the chat (thread keeps 45%), otherwise 42%; worklog and steps are one-line rows (no CountUp, sparkle loop, draw-check); progress is one line in the chat that opens the right Plan panel (expands inline only where that panel does not exist); `HeroWorkbench.tsx` deleted, empty state is the `EmptyState` primitive plus four suggestion rows and the working-folder line (moved out of the composer); error card is a `Banner` with Try again; notices are `Banner`s; status chips (risk, mode, approval, tool rows, attachments, email chips) use `Tag` and `data-tone`; `useAttention` pulse removed from all cards. No gradient, blur, glow or `!important` in `chat/markdown/math/modes/email/images.css` (pinned by `chatCanvas.test.ts`). Known residue outside this stage: `motion.css` (lines 27-31, 39-47, 58, 100-104) and `features.css` (`.hero-workbench`, `.empty-copy`) still hold dead or neutralised chat rules; `workbench/intro.ts` still targets `.hero-workbench` and `.empty-copy` (no-op now); the 60 px `.page-header` in `ChatView` is untouched (Stage 6, UI-012). Stage 11 removes them |
| 6 | Navigation and page chrome | UI-003, UI-012, UI-032 | Navigation agent | Done (Codex, reviewed by orchestrator 2026-11-21). `components/PageToolbar.tsx` (40 px) replaces the `PageShell` header and the chat `.page-header`; page and list entrance choreography removed (`PageShell`, `workbench/intro.ts`); chat scroll-to-bottom and Jump to latest are instant (no tween); the chat side bar is an index: no New button or hover row actions, New conversation lives once in the chat PageToolbar, conversation Rename and Delete stay reachable via the row context menu, F2 and Delete (confirm dialog), because losing them would remove a feature. Gates: tsc x2, vitest 2035, vite build, check:css (no growth), check-all exit 0, a11y 216 = baseline. Not verified: Electron smoke (Electron crashes at launch on this machine even for a minimal app, exit 0x80000003). Leftovers: Tasks, Artifacts and Memory side bars may still hold page actions (Stages 7-9); reduced-motion spinner freeze and bundle size (708 kB vs 640 kB target) go to Stage 11 |
| 7 | Tasks, Activity | UI-018, UI-038, UI-003 (part) | Tasks agent | In progress. Queue/detail and activity table shipped; task count derives from shared task helpers; terminal plan spinners fixed. Remaining: capture empty/loading/needs-input/many-row states and complete reviewer pass before marking done. |
| 8 | Artifacts, Memory | UI-003 (part), UI-037 | Artifacts agent | Partial (2026-11-21). Artifact previews now use the shared right Preview panel; list mode is a semantic Table; page search, sort, view, empty states and memory add/edit/delete/search/notes use shared primitives; memories render as separated rows. Stage 8C fixed the primitive form border override and both memory source badge text colors; a11y baseline is 76 findings (216 before). Sidebar rows and controls act as indexes/navigation only (TasksSideBar open/select, ArtifactsSideBar open/select, MemorySideBar open/select notes; ExtensionsSideBar SectionList). Stage 8e updated Connections' read-only assertion to match the shared Banner primitive and fixed Settings flex sizing; full layout run still has Problems dismissal (4 sizes), Extensions page-body navigation (4 sizes), Settings widths (2 sizes), and one console error unresolved. Memory empty/error visual states also need capture. |
| 9 | Extensions | UI-003 (part), UI-028 | Extensions agent | Done. One sidebar navigation selects Skills, MCP servers, or Agents; the page has no duplicate tabs. All three lists use the shared Table. Add server and New agent use Dialog; forms and controls use shared primitives. MCP values, commands, endpoints, and logs stay masked or hidden. Permission and approval copy is preserved. Gates: desktop TypeScript, targeted Vitest (2), Vite build, CSS ratchet (off-scale px 111 vs 119 baseline), a11y (0 findings in six dark/light scenes), visual QA (20 screenshots in five configs, no scene notes or console errors). Mock data only. |
| 10 | Settings | UI-017 | Settings agent (after the in-progress round) | In progress. Grouped form migration, responsive navigation, scoped tests, a11y and five-config visual QA are done. Full cross-stage gates are pending the orchestrator. |
| 11 | Decoration and dead code removal | UI-004, UI-007, UI-023, UI-024, UI-026, UI-027, UI-039 | Cleanup agent | In progress. Reduced/Off legacy spinners now keep rotating at 1.6 s via `--spinner-slow`; a11y baseline is 72 and spinner-static is zero. SVG favicon added. Stage 11b removed grep-proven dead CSS/GSAP helpers, moved live Glide rules to `email.css`, and added a report-only CSS inventory. Final QA passes; bundle targets remain unmet (175,036 B CSS total, 693,205 B main JS vs 110 kB / 640 kB targets). Details: `docs/STAGE11B_REPORT.md`. |
| 12 | QA, responsive, a11y, perf, docs | UI-030 (decision), UI-031, UI-034, UI-035, UI-036 | QA agent | In progress. Added mock coverage for the outstanding Tasks, Activity and Memory states at all five configured viewports. Bundle targets, the full accessibility review and native Electron verification remain open. |

**Orchestrator review of Stages 7 to 10 (2026-11-21, verified by running the gates, not from the agents' reports).** tsc (root and desktop), vitest (2044), vite build, `check:css` (no growth, off-scale-px 111), `qa:a11y` (76 findings, all baselined; was 216) and `check-all` (exit 0) pass. Defects found and fixed during review: (1) the Extensions page crashed in the browser because `pages/extensions/security.ts` imported `@coatcard/core` (its barrel pulls `node:fs` into the bundle); security.ts now has renderer-local redaction and `security.test.ts` fails if the renderer imports a Node-only workspace package; (2) Settings content collapsed to width 0 when the side bar was hidden because the hidden narrow-mode `Select` was not `display:none` (`.ui-select` outranked `.set-nav-select`); (3) the conversation Rename and Delete features had been removed with the side bar actions, they are back as row menu, F2 and Delete (confirm dialog); (4) MCP command, endpoint and redacted errors are visible again (only secret values are masked). Still open for later stages: empty, loading, needs-input and many-row scene captures (Stage 12), Electron smoke (Electron does not start on this machine, exit 0x80000003 even for a minimal app), reduced-motion spinner and bundle size (Stage 11). Rows 7 to 10 above are the agents' own wording; read them with this note.

**Follow-up QA (2026-11-21).** The focused mock run captured 80 screenshots across five configurations with zero scene failures, console errors or failed requests. New assertions cover Tasks empty, loading, many rows and needs input, Activity empty, loading, error, many rows and a waiting question, and Memory empty and error. The Tasks summary now distinguishes running tasks from those needing input, while both still occupy a task slot. The Stage 11 follow-up build emitted 149.76 kB of app CSS, 24.98 kB of lazy KaTeX CSS and 691.56 kB of main JavaScript before the Speak changes. The bundle targets remain open.

Definition of done for the programme: every `UI-0xx` is closed or deferred with a reason; all primitives exist in the showcase in every state in every theme; no gradient, blur, glow or off-scale literal remains (enforced by `check-css`); `check-layout` green; a11y script clean; reviewed screenshots of every page in every state at the five configs; an Electron smoke test on at least one 100% and one 150% display.

## 16. Decisions and open questions

| # | Question | Recommendation |
|---|---|---|
| D1 | Electron minimum window: keep 900x600 (current) or lower to about 800x560 / 700 as the brief assumes? | Keep 900x600 for the redesign, test 700 CSS px via zoom, revisit after Stage 12 with real usage |
| D2 | Title bar 36 px and moving voice, theme and layout toggles out of it (UI-011) | Yes; voice goes to the composer toolbar and the status bar |
| D3 | Ship Inter as a bundled variable font (adds roughly 100 kB of woff2, offline-safe, consistent weights) | Yes; the app is local-first and must not depend on an installed font |
| D4 | Side bar = index, page = content for every activity (UI-003) | Yes; it removes the duplicate controls and is the biggest simplification |
| D5 | Artifact preview in the right panel instead of an inline drawer | Yes; reuses the existing Preview panel |
| D6 | Command palette (planned in `WORKBENCH_PLAN.md`, not built) | Out of scope for this redesign; the Menu and Kbd primitives are designed so it can reuse them |
| D7 | Stroke 1.5 px with `vector-effect: non-scaling-stroke` vs 1.75 | Try 1.5 first on real displays; pick one value and keep it |
| D8 | Keep user-theme schema keys for gradients (`accent.gradFrom/To`, `chat.userBubbleFrom/To`) | Keep and ignore for one schema version, then remove with a migration |
| D9 | `hc` theme: also honour `forced-colors` explicitly | Yes, in Stage 12, test with Windows contrast themes |

Assumptions and limits: values in section 3.2 and the chip recipe were computed from the shipped palettes and must be re-checked if a palette changes; the size classes and density heights are proposals to validate against `check-layout`; nothing here was tried in Electron or against the real sidecar (see the audit's "Not verified").
