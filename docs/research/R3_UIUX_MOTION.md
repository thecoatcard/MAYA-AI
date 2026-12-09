# R3: Desktop UI motion and smoothness research

Research date: 2026-11-21

## 1. Summary

- **Fact:** The repository already has a coherent design-system motion spec: 120/160/200 ms state tokens, shared easing, minimal transition properties, and an explicit reduced-motion policy (`docs/DESIGN_SYSTEM.md:327-349`). Tokens exist in CSS (`apps/desktop/src/styles/tokens.css:54-57`), but the implementation is not yet consolidated around them.
- **Fact:** The current `PageShell` still fades and staggers every page and later list additions (`apps/desktop/src/components/PageShell.tsx:8-14`), although the design system calls for instant page changes and no long-list entrances (`docs/DESIGN_SYSTEM.md:347`).
- **Fact:** Streaming deltas are batched to at most one update per animation frame (`apps/desktop/src/lib/streaming.ts:29-49`, `apps/desktop/src/hooks/useChat.ts:47-57`), and markdown parsing is memoized by source text (`apps/desktop/src/lib/markdown.tsx:379-384`). This is a useful foundation, but the audit says real-stream frame-time profiling and long-chat testing are not done (`docs/UI_AUDIT.md:380,423`).
- **Fact:** Chat history has a 60-row initial window, adds 40 rows near the top, and applies `content-visibility` to older rows (`apps/desktop/src/components/MessageList.tsx:21-22,240-247,260-269`; `apps/desktop/src/styles/chat.css:29`). This reduces eager rendering, but it is incremental pagination, not full viewport virtualization.
- **Fact:** Current motion includes height animations, a global elastic press treatment, smooth programmatic chat scrolling, theme cross-fades, and GSAP page/list entrances (`apps/desktop/src/lib/motion.ts:109-129,158-166,223-231`; `apps/desktop/src/components/MessageList.tsx:214-229`). The design system specifically prohibits scroll hijacking, hover lifts, and list entrance choreography (`docs/DESIGN_SYSTEM.md:347`).

## 2. Method and sources

- **Fact:** Read `CLAUDE.md`, `docs/DESIGN_SYSTEM.md`, `docs/UI_AUDIT.md`, and inspected current desktop tokens, UI primitives, GSAP helpers, page shell, chat view/message list, streaming batcher, markdown renderer, sidebar windowing, composer, status bar, and chat CSS. `CLAUDE.md` requires verified claims with file/line evidence and Fact vs Assumption labels.
- **Fact:** Used primary/public sources: Linear's current UI refresh note, Vercel's Web Interface Guidelines, Chrome's motion guidance, MDN's reduced-motion and View Transition API docs, OpenAI's Codex app announcement/release notes, Anthropic's Claude Code update, and Google's Antigravity introduction. Links are attached to findings below.
- **Fact:** No local competitor runtime was inspected. REA was available as a tool namespace, but its Electron inventory call required a CDP endpoint not present in the request context. No runtime claims are made about locally installed Codex, Claude Code, or Antigravity.
- **Fact:** No project files outside `docs/research/` were changed. No performance trace or live Electron visual QA was run.
- **Assumption:** Public product descriptions and screenshots indicate workflow and hierarchy principles, not necessarily exact frame timings or easing curves. I did not infer vendor motion tokens from appearance.

## 3. Findings table

| Finding | Fact or Assumption | Evidence | Impact | Effort |
|---|---|---|---|---|
| Motion spec is more coherent than shipped behavior | Fact | Tokens are defined at `apps/desktop/src/styles/tokens.css:54-57`; design intent at `docs/DESIGN_SYSTEM.md:329-349`. Yet GSAP has 350-500 ms defaults, literal values, and elastic press at `apps/desktop/src/lib/motion.ts:15,97-107,124-129`; page/list choreography at `apps/desktop/src/components/PageShell.tsx:8-14`. Audit records separate literal durations and helper counts at `docs/UI_AUDIT.md:147-152`. | Uneven timing and an interface that feels over-animated rather than deliberate. | M |
| Streaming implementation already batches updates | Fact | `createDeltaBatcher` flushes once per scheduled frame at `apps/desktop/src/lib/streaming.ts:29-49`; `useChat` applies the merged text at `apps/desktop/src/hooks/useChat.ts:47-57`. Markdown reparses only when text or streaming state changes, and is memoized at `apps/desktop/src/lib/markdown.tsx:379-384`. | Good foundation. Remaining cost is likely markdown work and React rendering at the update cadence, not raw network delta count. | S to measure, M to optimize if needed |
| Message history is not full virtualized | Fact | Initial 60 rows and +40 growth at `apps/desktop/src/components/MessageList.tsx:21-22,240-247`; `cv` applied to old rows at `:260-269`; CSS uses `content-visibility:auto` at `apps/desktop/src/styles/chat.css:29`. Sidebar separately has fixed-row windowing at `apps/desktop/src/lib/sidebar/windowing.ts:1-16`. | Very long conversations still keep a growing React tree and row bookkeeping; scroll anchoring when older content is inserted needs direct validation. | M/L |
| Auto-stick and user intent are partly handled | Fact | `isNearBottom` and a stick flag are used at `apps/desktop/src/components/MessageList.tsx:231-258`; a `ResizeObserver` pins content growth only while stuck at `:231-238`. New rows and jump-to-latest can trigger GSAP scroll animation at `:214-229,258`. | Streaming growth avoids forced scroll when the reader has scrolled up, but a scroll tween can compete with user input and does not match the no-scroll-animation spec. | S |
| Layout-affecting animations are present but limited to transitions | Fact | `expand` and `collapse` animate height at `apps/desktop/src/lib/motion.ts:109-120`; current design spec allows disclosure height animation at `docs/DESIGN_SYSTEM.md:339-340` but says compositor properties should be favored at `:347`. | Isolated height animation can cause repeated layout; acceptable for a short disclosure if profiling shows no visible stalls, but not for frequently changing content or sash drag. | S |
| Linear's public design direction prioritizes consistency and quiet hierarchy | Fact | Linear says its 2026 refresh aims to make the UI calmer and more consistent, aligning headers/navigation/view controls and toning down inactive navigation ([Linear refresh](https://linear.app/now/behind-the-latest-design-refresh), [changelog](https://linear.app/changelog/2026-03-12-ui-refresh)). | Supports focusing on predictable chrome and restrained emphasis over adding decorative motion. | S |
| Vercel and Chrome both recommend compositor-friendly, interruptible motion | Fact | Vercel recommends reduced-motion variants, CSS first, transform/opacity, necessity, and interruptibility ([Web Interface Guidelines](https://vercel.com/design/guidelines)). Chrome recommends transform/opacity and native View Transitions for complex view state changes ([Chrome motion guidance](https://developer.chrome.com/docs/modern-web-guidance/guides/ui-behaviors/motion)). | Validates the repo's token and transform/opacity direction. Keep GSAP for cases needing coordinated orchestration, not simple hover/focus states. | S |
| Reduced motion should preserve task meaning | Fact | MDN describes `prefers-reduced-motion` as a signal to remove, reduce, or replace nonessential motion ([MDN accessibility guidance](https://developer.mozilla.org/en-US/docs/Web/CSS/Guides/Media_queries/Using_for_accessibility)). Repo spec says static skeleton, solid caret, slower labelled spinner, instant programmatic scroll at `docs/DESIGN_SYSTEM.md:349`; audit reports spinner is frozen by current CSS at `docs/UI_AUDIT.md:32,201-202`. | The loading indicator bug is an accessibility defect and makes a loading state visually disappear. | S |
| Agent products emphasize review surfaces and visible work state | Fact | Anthropic documents real-time changes in a dedicated sidebar with inline diffs and checkpoints ([Claude Code update](https://www.anthropic.com/news/enabling-claude-code-to-work-more-autonomously)); OpenAI describes Codex as an agent command center and later release notes mention inline diff editing and side-panel review ([Codex app](https://openai.com/index/introducing-the-codex-app/), [release notes](https://help.openai.com/en/articles/6825453-chatgpt-release-notes)); Google describes Antigravity as an editor plus agent manager surface ([Google Developers Blog](https://developers.googleblog.com/build-with-google-antigravity-our-new-agentic-development-platform/)). | Better perceived polish comes from clear progress, review, and stable navigation states. These sources do not establish competitor animation details. | M |
| 60 fps is a useful frame target, but the repo has no baseline | Fact | Audit explicitly says no profile, frame-time, or memory measurement was run, and real stream/long conversations were not tested (`docs/UI_AUDIT.md:380,423`). | Set budgets and capture baseline before claiming smoothness or changing parser architecture. | M |

## 4. Prioritised recommendations

### P0. Close the reduced-motion loading indicator defect

- **Fact:** Audit says `animation: none` freezes all spinner visuals under reduced motion (`docs/UI_AUDIT.md:32,201-202`).
- **Recommendation:** In `apps/desktop/src/styles/theme.css` and `apps/desktop/src/styles/motion.css`, retain a slow 1.6 s spinner rotation under Reduced and ensure Off has visible text/status. Keep skeletons static and caret solid as designed. Check every `.spin` use in `components/MessageList.tsx`, buttons, and tool rows.
- **Verify:** Capture running tool, button-loading, and connection-test states in Full, Reduced, Off, and OS `prefers-reduced-motion`; confirm state is communicated with text/ARIA even without animation; check no reduced-mode slide/scale remains.
- **Effort:** S.

### P1. Align timing ownership and remove repeated entrance choreography

- **Fact:** CSS tokens are 120/160/200 ms (`apps/desktop/src/styles/tokens.css:54-57`), but `lib/motion.ts` defaults to 350 ms, helper entrances are 400-450 ms, press return is 500 ms, and theme fade is 380 ms (`apps/desktop/src/lib/motion.ts:15,97-107,126-127,223-231`). `PageShell` animates every page and observed list insertions (`apps/desktop/src/components/PageShell.tsx:8-14`).
- **Recommendation:** Make `apps/desktop/src/lib/tokens.ts` the timing source for GSAP, then delete or narrow unused helpers in `lib/motion.ts`. Make page/activity swaps instant; remove `PageShell` `fadeUp`, `staggerIn`, and `observeEnter`. Remove elastic global press feedback, which contradicts the no-hover/press-transform spec. Preserve only clear state transitions, entering toast/menu/dialog, and a one-time subtle live-message fade.
- **Verify:** Switch through every activity; load lists and refresh data; test interruptions during menu/dialog animations; inspect computed animation properties and ensure only selected transient items animate. Compare Full/Reduced/Off and keyboard focus states.
- **Effort:** M.

### P1. Make scroll behavior respect user control

- **Fact:** `MessageList` continuously pins with a `ResizeObserver` only while `stick` is true (`apps/desktop/src/components/MessageList.tsx:231-238`) and uses a GSAP scroll tween for new rows/jump-to-latest (`:214-229,258`). The spec forbids animated scroll position at `docs/DESIGN_SYSTEM.md:347,349`.
- **Recommendation:** Keep instant auto-stick during assistant token growth only when the user was already at bottom. Make Jump to latest immediate and explicitly user-triggered; cancel any pending scroll work on wheel, touchpad, pointer drag, or key navigation. When older rows prepend, capture a visible row ID and its viewport offset, then restore that anchor after insertion rather than relying on browser anchoring plus manual adjustments. Do not animate scroll during streaming.
- **Verify:** With a long response streaming, test at bottom, midway up, and after pressing Jump to latest. Insert older history while reading near the top. Confirm the visible message does not jump and that screen reader reading position remains meaningful. Profile layout/scroll event activity.
- **Effort:** M.

### P1. Measure the live rendering path before optimizing it

- **Fact:** Delta coalescing and memoized markdown already exist (`apps/desktop/src/lib/streaming.ts:29-49`; `apps/desktop/src/lib/markdown.tsx:379-384`). Real profile evidence is absent (`docs/UI_AUDIT.md:380,423`).
- **Recommendation:** Add a repeatable performance scene in `apps/desktop/scripts` or the existing visual QA harness if available. Measure 10-minute long stream, large markdown/code/math response, and long conversation with DevTools Performance and React Profiler. Track main-thread long tasks, dropped frames, commit duration, layout/paint, memory, and delta-to-render latency. Only then consider limiting markdown parse/render cadence (for example 30-60 Hz ceiling) or memoizing stable parsed blocks. Do not delay text deltas as a visual typewriter.
- **Verify:** At 60 Hz, target frame work below 16.7 ms, with a practical p95 budget under 8 ms for app-owned work during steady streaming. Compare same fixture before/after. Confirm final text ordering and complete output after hidden-window timeout/flush.
- **Effort:** M.

### P2. Upgrade message history from incremental reveal to true virtualization only if profiling supports it

- **Fact:** `MessageList` retains up to all loaded rows, initially 60 and then +40 at each threshold, with `content-visibility` for offscreen older messages (`apps/desktop/src/components/MessageList.tsx:21-22,240-247,260-269`; `apps/desktop/src/styles/chat.css:29`). The design system's own performance stage asks for a real long-conversation check (`docs/DESIGN_SYSTEM.md:493`).
- **Recommendation:** First test 500 and 2,000-message histories. If React reconciliation, memory, or scroll costs breach budget, add a virtualizer in `MessageList.tsx` with variable-height measurement for markdown, code, tools, and inline approvals. Keep stable item keys and anchor compensation. Preserve accessible message order, find/search semantics, selection/copy, focus, and initial scroll-to-latest. Avoid choosing a virtualizer package until variable height and Electron compatibility are demonstrated.
- **Verify:** Snapshot top/middle/bottom positions; expand/collapse long worklog and code blocks; load earlier messages; navigate with keyboard and screen reader; test selection/copy and Find; use performance trace and memory timeline.
- **Effort:** L.

### P2. Keep panel resize and docking motion direct and input-driven

- **Fact:** Existing design spec says panel toggles may animate size, but sash drag itself must never animate (`docs/DESIGN_SYSTEM.md:339,347`). The audit documents a compact-height chat issue and recommends layout budget checks (`docs/UI_AUDIT.md:162`; design-system stage 5 progress at `docs/DESIGN_SYSTEM.md:515`).
- **Recommendation:** In `workbench/Sash.tsx` and panel layout CSS (locate the exact current owners before implementation), update dimensions synchronously from pointer/keyboard input with no transition on sash drag. For button/shortcut open-close only, consider a 120-200 ms transform/opacity reveal if it does not move the chat thread or obscure focus. Keep chat dock height changes instant during streaming and approval state transitions.
- **Verify:** Drag sash slowly and quickly; keyboard resize; open/close dock/panels at 900x600, 1280x800, 200% zoom; record Performance trace for layout/paint; inspect focus and scroll position.
- **Effort:** M.

### P3. Make loading and success states consistent and avoid count-up decoration

- **Fact:** Component spec defines delayed loading affordances, fixed-size controls, aria-busy, polite success announcements, and restrained transitions (`docs/DESIGN_SYSTEM.md:215`). It calls for static skeletons under reduced motion (`:305,349`). `CountUp` exists in tasks/activity (`apps/desktop/src/pages/TasksPage.tsx:320-323`, `ActivityPage.tsx:22-23`) and motion helper at `apps/desktop/src/lib/motion.ts:158-166`.
- **Recommendation:** Reuse the shared button/loading/toast patterns for save, refresh, tool and task state. Remove count-up on changing operational counts and render final values immediately. Keep only short confirm feedback when it helps identify an action result.
- **Verify:** Simulate instant and slow actions (<200 ms and >200 ms), failure, success, and rapid repeat action. Confirm width does not shift, screen reader announces outcome once, and Reduced/Off remain clear.
- **Effort:** S/M.

### Motion spec for this repo

| Case | Recommended rule | Implementation owner |
|---|---|---|
| Hover, focus, pressed, selected state | 0-120 ms; colour/border only; focus indicator is immediate | CSS in `styles/ui.css`, `styles/sidebar.css`, component CSS |
| Menus and tooltips | 100-120 ms in, 80 ms out; opacity and up to 4 px translate; cancelable | CSS in `styles/ui.css`; retain `Popover` positioning logic |
| Dialog and toast | 120-160 ms in; <=100 ms out; opacity and small translate/scale; immediate focus behavior | Shared UI primitives, existing portals |
| Panel toggle | <=200 ms only on explicit toggle, not during drag or stream | Workbench layout CSS / GSAP only if geometry orchestration is required |
| Page/activity switch | Instant | Routing/workbench, remove `PageShell` animation |
| New message | <=120 ms opacity only, new live row only | `MessageList.tsx` / CSS; historical rows never animate |
| Streaming text | No artificial typing delay. Batch at most once per frame; profile markdown and React work | `useChat.ts`, `streaming.ts`, `markdown.tsx` |
| Scroll | Instant stick-to-bottom while already pinned; instant explicit Jump; no scroll tween while streaming | `MessageList.tsx` |
| Theme | 120-150 ms color cross-fade if it does not cause broad repaint; Off is instant | `themeFade` plus theme CSS |
| Disclosure | Instant preferred; brief height transition acceptable only for short, infrequent content; never for sash drag | Owning disclosure component |
| Loading | Spinner labelled; 0.8 s loop Full, 1.6 s Reduced; static skeleton and caret in Reduced | `styles/motion.css`, `styles/theme.css` |

**Easing:** Use current token `--ease-out: cubic-bezier(.2,.7,.2,1)` for short entrance/state changes and `--ease-in-out: cubic-bezier(.65,0,.35,1)` only for panel-size changes. Use linear only for continuous rotation/progress. Retire spring/elastic curves for routine controls.

**Technology choice:** CSS transitions for simple hover, focus, menus, toasts, and dialogs. Web Animations API only when imperative cancellation/fill behavior is needed without a shared timeline. Keep GSAP for existing complex, coordinated transitions only if profiling and maintainability justify it. Avoid View Transitions for routine page switches: the repo's specified instant swap is faster and avoids snapshotting big chat/list surfaces. Evaluate native View Transitions later only for a genuinely shared visual object across two small page states, with support and reduced-motion fallback verified in the Electron Chromium version.

**Performance and accessibility budget:** 60 fps is the target; the frame budget is 16.7 ms, but app-owned steady-state work should target p95 below 8 ms to leave room for Chromium and OS work. Prefer `transform` and `opacity`; do not animate box-shadow, filter, blur, margins, position, width, or height for frequent interactions. Exception: short disclosure height transitions. Do not set persistent `will-change`; existing GSAP `arm`/`disarm` behavior at `lib/motion.ts:85-88` is preferable. Test with `prefers-reduced-motion`, explicit Motion setting Full/Reduced/Off, high contrast, keyboard-only, and screen reader status announcements. This budget is a recommendation, not a measured current result.

## 5. What could not be verified

- **Fact:** No Electron build/run, local competitor runtime inspection, REA evidence capture, DevTools trace, React Profiler run, axe audit, or screen-reader run was done for this research pass.
- **Fact:** The audit's screenshots and harness are session scratchpad assets, not tracked repo assets (`docs/UI_AUDIT.md:12,418`).
- **Fact:** The audit notes real backend streaming speed, hundreds-message history, large artifact folders, native Electron chrome/DPI, NVDA/Narrator, forced colors, and some dialog keyboard behavior are not verified (`docs/UI_AUDIT.md:370,423-426`).
- **Assumption:** Current file line references are accurate for the inspected checkout at research time and may shift as the parallel desktop work lands.
