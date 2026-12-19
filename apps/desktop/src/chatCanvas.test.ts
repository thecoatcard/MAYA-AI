import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EmptyState } from "./components/EmptyState.js";
import { TodoPanel, todoSummary } from "./components/TodoPanel.js";
import { toneOf } from "./components/ErrorCard.js";
import { RISK_TONE } from "./components/PermissionCard.js";
import { MODE_TONE } from "./components/ModeBar.js";
import { MODES } from "./lib/modes.js";

/** Stage 5 (chat canvas): pure logic and static markup. The measured layout lives in scripts/check-layout.mjs. */
const css = (p: string) => readFileSync(join(__dirname, "styles", p), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

describe("chat empty state", () => {
  const html = renderToStaticMarkup(createElement(EmptyState, { onPick: () => {}, hasDraft: false, workspaceName: "demo", onManage: () => {} }));
  it("is a heading, four suggestion rows and the workspace line, with no hero art", () => {
    expect(html).toContain("Draft only.");
    expect(html).toContain("Turn notes into a checklist");
    expect(html).toContain("Preview a file organization plan");
    expect(html).toContain("Start a conversation");
    expect((html.match(/class="suggest-row"/g) ?? []).length).toBe(4);
    expect(html).toContain("Working folder: demo");
    expect(html).not.toMatch(/<svg[^>]*hero/);
    expect(existsSync(join(__dirname, "components", "HeroWorkbench.tsx"))).toBe(false);
  });
  it("disables all starters and explains why when a draft already exists", () => {
    const h = renderToStaticMarkup(createElement(EmptyState, { onPick: () => {}, hasDraft: true }));
    expect(h).toContain("Your current draft is kept.");
    expect((h.match(/class="suggest-row" disabled=""/g) ?? []).length).toBe(4);
  });
  it("shows the folder as none when no workspace is set and hides Manage without a handler", () => {
    const h = renderToStaticMarkup(createElement(EmptyState, { onPick: () => {}, hasDraft: false }));
    expect(h).toContain("Working folder: none");
    expect(h).not.toContain("Manage");
  });
});

describe("progress row", () => {
  const todos = [{ content: "Read files", status: "completed" }, { content: "Write the fix", status: "in_progress" }, { content: "Run tests", status: "pending" }];
  it("summarises counts and picks the active step, else the first open one", () => {
    expect(todoSummary(todos)).toMatchObject({ done: 1, total: 3, allDone: false, current: { content: "Write the fix" } });
    expect(todoSummary([todos[0]!, todos[2]!]).current?.content).toBe("Run tests");
    expect(todoSummary([todos[0]!]).allDone).toBe(true);
    expect(todoSummary([]).allDone).toBe(false);
  });
  it("renders one line (no list) when the right panel owns the list, and nothing without todos", () => {
    const one = renderToStaticMarkup(createElement(TodoPanel, { todos, inPanel: true, activity: "active" }));
    const inactive = renderToStaticMarkup(createElement(TodoPanel, { todos, inPanel: true }));
    expect(inactive).toContain("Not running");
    expect(inactive).not.toContain("Write the fix");
    expect(one).toContain("1/3");
    expect(one).toContain("Write the fix");
    expect(one).not.toContain('class="todos"');
    expect(renderToStaticMarkup(createElement(TodoPanel, { todos: [], inPanel: true }))).toBe("");
  });
});

describe("tones use the chip recipe, not ad-hoc colours", () => {
  it("error kinds: auth is an error, everything else a warning", () => {
    expect(toneOf("models_auth")).toBe("error");
    expect(toneOf("auth")).toBe("error");
    for (const k of ["models_quota", "models_overloaded", "network", "timeout", "unknown"]) expect(toneOf(k)).toBe("warn");
  });
  it("every permission risk and every mode maps to a tone", () => {
    for (const r of ["read", "write", "exec", "destructive", "external"]) expect(RISK_TONE[r]).toBeTruthy();
    expect(RISK_TONE.destructive).toBe("bad");
    expect(RISK_TONE.exec).toBe("warn");
    for (const m of MODES) expect(MODE_TONE[m.id]).toBeTruthy();
    expect(MODE_TONE["allow-all"]).toBe("warn");
  });
});

describe("chat styles stay flat", () => {
  const files = ["chat.css", "markdown.css", "math.css", "modes.css", "email.css", "images.css"];
  it("no gradient, blur, glow, text-shadow or !important in the chat css files", () => {
    for (const f of files) {
      const c = css(f);
      expect(c, f).not.toMatch(/gradient\(|backdrop-filter|text-shadow|!important|var\(--(glow|glow-soft|glass|glass-strong|grad|grad-border|sheen|wash)\)/);
    }
  });
  it("no pill radius on chat blocks and no colour literals", () => {
    for (const f of files) expect(css(f), f).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
    expect(css("chat.css")).not.toMatch(/\.(composer|user-block|int|dock)[^{]*\{[^}]*border-radius:\s*(24|18|var\(--r-pill\))/);
  });
  it("the composer is a radius-8 surface with the toolbar inside it", () => {
    expect(css("chat.css")).toMatch(/\.composer-wrap > \.composer\s*\{[^}]*border-radius:\s*var\(--r-sm\)/);
  });
  it("the interrupt region shrinks and scrolls while the composer never shrinks", () => {
    const c = css("chat.css");
    expect(c).toMatch(/\.dock > \.dock-blocks\s*\{[^}]*flex:\s*0 1 auto;\s*min-height:\s*0/);
    expect(c).toMatch(/\.dock > \* \{ flex: none; \}/);
  });
});
