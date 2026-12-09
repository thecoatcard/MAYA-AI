import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

/**
 * Static layout guards (no browser needed). They pin the root causes of the sidebar bug: the Glide pill must always carry the
 * absolutely-positioned `.glide` base class, and nav rows must have one fixed height that the pill is measured against.
 * The measured check (computed heights in a real browser) lives in scripts/check-layout.mjs.
 */
const read = (p: string) => readFileSync(join(__dirname, p), "utf8");
const css = (p: string) => read(p).replace(/\/\*[\s\S]*?\*\//g, "");

describe("activity bar layout", () => {
  it("Glide never drops its base .glide class when a custom className is given", () => {
    expect(read("components/Motion.tsx")).toMatch(/className=\{\`glide \$\{className\} glide-\$\{axis\}\`/);
  });
  it(".glide is absolutely positioned so the pill never takes part in the flex flow", () => {
    expect(css("styles/email.css")).toMatch(/\.glide\s*\{[^}]*position:\s*absolute/);
  });
  it(".ab-item rows share one fixed height token between 40 and 48px, 40 on short windows", () => {
    const wb = css("styles/workbench.css");
    const tok = /--ab-item-h:\s*(\d+)px/.exec(wb);
    expect(tok).toBeTruthy();
    expect(Number(tok![1])).toBeGreaterThanOrEqual(40);
    expect(Number(tok![1])).toBeLessThanOrEqual(48);
    expect(wb).toMatch(/\.ab-item\s*\{[^}]*height:\s*var\(--ab-item-h\)/);
    expect(wb).toMatch(/max-height:\s*520px\)\s*\{\s*\.activity-bar\s*\{\s*--ab-item-h:\s*40px/);
    expect(wb).toMatch(/\.ab-list\s*\{[^}]*overflow-y:\s*auto/);
  });
  it("the activity bar markup keeps the toolbar semantics, 20px icons and Settings pinned outside the scrolling list", () => {
    const src = read("workbench/ActivityBar.tsx");
    expect(src).toMatch(/role="toolbar"/);
    expect(src).toMatch(/className="ab-foot"/);
    expect(src).not.toMatch(/size=\{22\}/);
  });
});

describe("sash accessibility", () => {
  it("the sash is a focusable separator with aria value attributes", () => {
    const src = read("workbench/Sash.tsx");
    for (const a of ["role=\"separator\"", "aria-orientation", "aria-valuenow", "aria-valuemin", "aria-valuemax", "tabIndex"]) expect(src).toContain(a);
  });
  it("the sash has an 8px hit area and token colours", () => {
    const wb = css("styles/workbench.css");
    expect(wb).toMatch(/\.sash-v\s*\{[^}]*width:\s*8px/);
    expect(wb).toMatch(/--sash-hover/);
    expect(wb).toMatch(/--sash-active/);
  });
});

describe("design tokens", () => {
  it("no hard-coded colour literals outside theme files (scripts/check-css.mjs)", () => {
    const script = join(__dirname, "..", "scripts", "check-css.mjs");
    expect(() => execFileSync(process.execPath, [script], { stdio: "pipe" })).not.toThrow();
  });
  it("layout constants come from tokens (title bar, status bar, zones)", () => {
    const layout = css("styles/layout.css");
    expect(layout).toMatch(/grid-template-rows:\s*var\(--titlebar-h\)\s+minmax\(0,\s*1fr\)\s+var\(--statusbar-h\)/);
    expect(css("styles/workbench.css")).toMatch(/\.zone-x\s*\{[^}]*width:\s*var\(--zone-size/);
  });
  it("the chat empty state is a plain EmptyState: no hero illustration (stage 5)", () => {
    expect(existsSync(join(__dirname, "components", "HeroWorkbench.tsx"))).toBe(false);
    expect(read("components/EmptyState.tsx")).not.toMatch(/HeroWorkbench|magnetic|staggerIn/);
  });
});

describe("side bar views (stage 2)", () => {
  const sb = css("styles/sidebar.css");
  it("every row uses the shared row-height token, which stays within 28-32px", () => {
    const h = /--sb-row-h:\s*(\d+)px/.exec(sb);
    expect(h).toBeTruthy();
    expect(Number(h![1])).toBeGreaterThanOrEqual(28);
    expect(Number(h![1])).toBeLessThanOrEqual(32);
    expect(sb).toMatch(/\.vrow\s*\{[^}]*height:\s*var\(--sb-row-h\)/);
    expect(sb).toMatch(/\.sb-section\s*\{[^}]*height:\s*var\(--sb-row-h\)/);
  });
  it("sticky group headers, the shared context menu layer and the loading bar use tokens", () => {
    expect(sb).toMatch(/\.vhead\s*\{[^}]*position:\s*sticky/);
    expect(css("styles/ui.css")).toMatch(/\.ui-menu\s*\{[^}]*z-index:\s*var\(--z-popover\)/);
    expect(read("components/ContextMenu.tsx")).toMatch(/boxShadow:\s*"var\(--shadow-2\)"/);
    expect(sb).not.toMatch(/z-index:\s*\d/);
  });
  it("every activity registers a side bar view", () => {
    const b = read("workbench/builtin.tsx");
    for (const id of ["chat", "tasks", "artifacts", "memory", "extensions", "activity", "settings"]) expect(b).toContain(`registerSideBarView({ id: "${id}"`);
  });
  it("the Chat view is kept mounted (hidden pane is display:none + inert + aria-hidden), not conditionally rendered", () => {
    const w = read("workbench/Workbench.tsx");
    expect(w).toMatch(/<KeepMounted active=\{wb\.page === "chat"\}/);
    expect(w).not.toMatch(/wb\.page === "chat" && <ChatView/);
    const k = read("workbench/KeepMounted.tsx");
    expect(k).toMatch(/hidden=\{!active\}/); expect(k).toMatch(/inert=\{!active\}/); expect(k).toMatch(/aria-hidden=\{!active\}/);
    expect(css("styles/workbench.css")).toMatch(/\.editor-chat\[hidden\]\s*\{\s*display:\s*none/);
  });
  it("the composer adapts to the editor width (container query): the text box has its own full-width row, the toolbar wraps below it", () => {
    const c = css("styles/chat.css");
    expect(c).toMatch(/container-type:\s*inline-size/);
    expect(c).toMatch(/\.composer \.ta-wrap\s*\{[^}]*width:\s*100%/);
    expect(c).toMatch(/\.composer-bar\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(c).toMatch(/@container composer \(max-width:\s*560px\)/);
  });
  it("the editor minimum width is 420px", () => { expect(read("lib/layout/schema.ts")).toMatch(/EDITOR_MIN_W = 420/); });
});
