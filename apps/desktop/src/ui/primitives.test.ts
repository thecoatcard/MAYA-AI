import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  Badge, Banner, Button, Card, Checkbox, Chip, Cluster, Dialog, Divider, EmptyState, FormField, IconButton, Input, Kbd, KbdCombo, ListRow, Menu, MenuItem, PanelHeader, Popover, Radio, RadioGroup,
  SearchInput, SectionHeader, Segmented, Select, Skeleton, SortTh, Spinner, Stack, StatusDot, Switch, Table, Tabs, Tag, Textarea, ToastView, Tooltip, VisuallyHidden,
} from "./index.js";

// When the working directory is spelled with a lower-case drive letter (c:\...), Vite loads `react` as a second ESM copy next to the CJS copy that
// react-dom/server uses, and hooks then see no dispatcher. Pin react to the CJS instance so the tests do not depend on how the shell spelled the path.
vi.mock("react", async () => { const { createRequire } = await import("node:module"); const r = createRequire(import.meta.url)("react"); return { ...r, default: r }; });

const html = (el: ReactElement) => renderToStaticMarkup(el);
const noop = () => {};
// loosely typed createElement: these tests pass children positionally and exercise prop combinations, not the type surface
const h = createElement as (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => ReactElement;

describe("Button and IconButton", () => {
  it("renders type=button, variant and size classes, label and icons", () => {
    const m = html(h(Button, { variant: "primary", size: "sm", iconLeading: h("i"), iconTrailing: h("b") }, "Save"));
    expect(m).toContain('type="button"');
    expect(m).toContain("ui-btn--primary");
    expect(m).toContain("ui-btn--sm");
    expect(m).toContain('<span class="ui-btn__label">Save</span>');
    expect(m).toContain("<i>");
  });
  it("disabled keeps the button focusable: aria-disabled, no native disabled", () => {
    const m = html(h(Button, { disabled: true }, "Go"));
    expect(m).toContain('aria-disabled="true"');
    expect(m).not.toMatch(/\sdisabled(=|>|\s)/);
    expect(m).toContain("is-disabled");
  });
  it("loading exposes aria-busy and aria-disabled, keeps the label", () => {
    const m = html(h(Button, { loading: true }, "Saving"));
    expect(m).toContain('aria-busy="true"');
    expect(m).toContain('aria-disabled="true"');
    expect(m).toContain("Saving");
  });
  it("success swaps in the label and a polite status", () => {
    const m = html(h(Button, { success: true, successLabel: "Copied" }, "Copy"));
    expect(m).toContain("Copied");
    expect(m).toContain('role="status"');
    expect(m).not.toContain(">Copy<");
  });
  it("IconButton carries aria-label, never a title, and toggles aria-pressed", () => {
    const m = html(h(IconButton, { "aria-label": "Settings", icon: h("svg"), pressed: true }));
    expect(m).toContain('aria-label="Settings"');
    expect(m).not.toContain("title=");
    expect(m).toContain('aria-pressed="true"');
    expect(m).toContain("ui-btn--icon");
    expect(html(h(IconButton, { "aria-label": "x", icon: h("svg") }))).not.toContain("aria-pressed");
  });
});

describe("Form controls", () => {
  it("Input sets aria-invalid and busy, adornments add classes", () => {
    const m = html(h(Input, { "aria-label": "Name", invalid: true, loading: true, leading: h("i") }));
    expect(m).toContain('aria-invalid="true"');
    expect(m).toContain('aria-busy="true"');
    expect(m).toContain("has-lead");
    expect(m).toContain("has-trail");
    expect(html(h(Input, { "aria-label": "n" }))).not.toContain("aria-invalid");
  });
  it("FormField wires label, hint and error to the control", () => {
    const m = html(h(FormField, { label: "Email", hint: "Work address", error: "Required", required: true, id: "em" }, h(Input)));
    expect(m).toContain('for="em"');
    expect(m).toContain('id="em"');
    expect(m).toContain('aria-describedby="em-hint em-error"');
    expect(m).toContain('aria-invalid="true"');
    expect(m).toContain('id="em-error"');
    expect(m).toContain('aria-live="polite"');
    expect(m).toContain("(required)");
    const ok = html(h(FormField, { label: "Email", id: "em" }, h(Input)));
    expect(ok).not.toContain("aria-invalid");
    expect(ok).not.toContain("aria-describedby");
  });
  it("FormField supports a render function and the row layout", () => {
    const m = html(h(FormField, { label: "Crash reports", layout: "row", id: "cr" }, (a: Record<string, unknown>) => h("button", { ...a, role: "switch" })));
    expect(m).toContain("ui-field--row");
    expect(m).toContain('role="switch"');
  });
  it("Textarea and Select forward invalid/loading", () => {
    expect(html(h(Textarea, { invalid: true, autoGrow: true }))).toContain('aria-invalid="true"');
    expect(html(h(Textarea, { autoGrow: true }))).toContain("is-autogrow");
    const s = html(h(Select, { "aria-label": "Model", invalid: true, className: "pn-select" }, h("option", null, "A")));
    expect(s).toContain("ui-select__el pn-select");
    expect(s).toContain('aria-invalid="true"');
  });
  it("SearchInput is a role=search wrapper around type=search, clear appears only with a value", () => {
    const empty = html(h(SearchInput, { "aria-label": "Search things" }));
    expect(empty).toContain('role="search"');
    expect(empty).toContain('type="search"');
    expect(empty).not.toContain("Clear search");
    expect(html(h(SearchInput, { "aria-label": "Search things", value: "abc", onChange: noop }))).toContain('aria-label="Clear search"');
  });
  it("Checkbox renders a native checkbox with label and description wired", () => {
    const m = html(h(Checkbox, { label: "Auto", description: "Does it", defaultChecked: true }));
    expect(m).toContain('type="checkbox"');
    expect(m).toContain("checked");
    expect(m).toMatch(/aria-describedby="[^"]+"/);
    expect(html(h(Checkbox, { label: "x", invalid: true }))).toContain('aria-invalid="true"');
  });
  it("RadioGroup names the group, shares the name, checks the selected value", () => {
    const m = html(h(RadioGroup, { label: "Mode", value: "b", onChange: noop, name: "mode" }, h(Radio, { value: "a", label: "A" }), h(Radio, { value: "b", label: "B" })));
    expect(m).toContain('role="radiogroup"');
    expect(m).toContain('aria-label="Mode"');
    expect(m.match(/name="mode"/g)).toHaveLength(2);
    expect(m.match(/checked=""/g)).toHaveLength(1);
  });
  it("Switch is role=switch with aria-checked, busy and disabled states, named by its label", () => {
    const on = html(h(Switch, { label: "Sync", checked: true, onCheckedChange: noop }));
    expect(on).toContain('role="switch"');
    expect(on).toContain('aria-checked="true"');
    expect(on).toMatch(/aria-labelledby="[^"]+"/);
    expect(html(h(Switch, { "aria-label": "x" }))).toContain('aria-checked="false"');
    const busy = html(h(Switch, { label: "x", loading: true }));
    expect(busy).toContain('aria-busy="true"');
    expect(busy).toContain('aria-disabled="true"');
    expect(busy).toContain("is-loading");
  });
});

describe("Segmented and Tabs", () => {
  const items = [{ id: "a", label: "One" }, { id: "b", label: "Two", disabled: true }, { id: "c", label: "Three" }];
  it("Segmented is a radiogroup with one tab stop on the selected item", () => {
    const m = html(h(Segmented, { label: "View", items, value: "c", onChange: noop }));
    expect(m).toContain('role="radiogroup"');
    expect(m.match(/role="radio"/g)).toHaveLength(3);
    expect(m.match(/tabindex="0"/g)).toHaveLength(1);
    expect(m).toMatch(/aria-checked="true"[^>]*tabindex="0"[^>]*>|tabindex="0"[^>]*aria-checked="true"/);
    expect(m).toContain('aria-disabled="true"');
  });
  it("Segmented pressed mode uses aria-pressed and a group", () => {
    const m = html(h(Segmented, { label: "Filter", items, value: "a", mode: "pressed", onChange: noop }));
    expect(m).toContain('role="group"');
    expect(m).toContain('aria-pressed="true"');
    expect(m).not.toContain('role="radio"');
  });
  it("Segmented tab stop falls back to the first enabled when the value is disabled or unknown", () => {
    const m = html(h(Segmented, { label: "V", items, value: "b", onChange: noop }));
    expect(m.match(/tabindex="0"/g)).toHaveLength(1);
  });
  const tabs = [{ id: "one", label: "Overview", panel: "P1" }, { id: "two", label: "Activity", panel: "P2", badge: "4" }, { id: "x", label: "Off", disabled: true, panel: "P3" }];
  it("Tabs renders tablist/tab/tabpanel, aria-controls resolve, all panels in the DOM", () => {
    const m = html(h(Tabs, { label: "Sections", items: tabs, value: "two", onChange: noop }));
    expect(m).toContain('role="tablist"');
    expect(m.match(/role="tab"/g)).toHaveLength(3);
    expect(m.match(/role="tabpanel"/g)).toHaveLength(3);
    const controls = [...m.matchAll(/aria-controls="([^"]+)"/g)].map((x) => x[1]);
    expect(controls).toHaveLength(3);
    for (const id of controls) expect(m).toContain(`id="${id}"`);
    expect(m.match(/hidden=""/g)).toHaveLength(2);
    expect(m.match(/aria-selected="true"/g)).toHaveLength(1);
    expect(m.match(/tabindex="0"/g)!.length).toBeGreaterThanOrEqual(1);
  });
  it("panelless tabs omit panels and aria-controls", () => {
    const m = html(h(Tabs, { label: "Nav", items: tabs, value: "one", panelless: true, onChange: noop }));
    expect(m).not.toContain("tabpanel");
    expect(m).not.toContain("aria-controls");
  });
});

describe("Badge, Tag, StatusDot, Kbd", () => {
  it("Badge shows the (capped) number", () => { expect(html(h(Badge, { count: 120, tone: "accent" }))).toMatch(/ui-badge--accent[^>]*>99\+</); });
  it("Tag uses the tone recipe attribute and always has text; neutral has none", () => {
    expect(html(h(Tag, { tone: "warn" }, "Needs input"))).toContain('data-tone="warn"');
    const n = html(h(Tag, null, "Plain"));
    expect(n).not.toContain("data-tone");
    expect(n).toContain("Plain");
  });
  it("Chip with onRemove adds a named remove button", () => {
    const m = html(h(Chip, { onRemove: noop }, "app.ts"));
    expect(m).toContain('aria-label="Remove app.ts"');
  });
  it("StatusDot is never colour-only: the label is rendered or visually hidden", () => {
    expect(html(h(StatusDot, { tone: "ok", label: "Connected" }))).toContain("Connected");
    const hidden = html(h(StatusDot, { tone: "bad", label: "Offline", hideLabel: true }));
    expect(hidden).toContain("ui-vh");
    expect(hidden).toContain("Offline");
  });
  it("Kbd and KbdCombo render one element per key", () => {
    expect(html(h(Kbd, null, "Esc"))).toBe('<kbd class="ui-kbd">Esc</kbd>');
    expect(html(h(KbdCombo, { keys: ["Ctrl", "B"] })).match(/<kbd/g)).toHaveLength(2);
  });
});

describe("Banner, Toast, EmptyState, Skeleton, Spinner", () => {
  it("Banner roles and tones", () => {
    expect(html(h(Banner, { tone: "info" }, "x"))).toContain('role="status"');
    const e = html(h(Banner, { tone: "error", title: "Failed", onDismiss: noop }, "x"));
    expect(e).toContain('role="alert"');
    expect(e).toContain('data-tone="bad"');
    expect(e).toContain("Failed");
    expect(e).toContain('aria-label="Dismiss"');
    expect(html(h(Banner, { tone: "success" }, "x"))).toContain('data-tone="ok"');
  });
  it("ToastView uses role=alert for errors and status otherwise, with a dismiss control", () => {
    const e = html(h(ToastView, { tone: "error", text: "Nope", onDismiss: noop }));
    expect(e).toContain('role="alert"');
    expect(e).toContain('data-tone="bad"');
    expect(e).toContain('aria-label="Dismiss notification"');
    const w = html(h(ToastView, { tone: "warn", text: "Hm", action: { label: "Review", run: noop }, onDismiss: noop }));
    expect(w).toContain('role="status"');
    expect(w).toContain("Review");
  });
  it("EmptyState renders icon, title, text and action", () => {
    const m = html(h(EmptyState, { icon: h("i"), title: "Nothing here", text: "Add one", action: h("button", null, "Add"), centered: true }));
    expect(m).toContain("ui-empty--center");
    expect(m).toContain("<h3");
    expect(m).toContain("Add one");
    expect(m).toContain("<button");
  });
  it("Skeleton is aria-busy with a status label and no text lines read out", () => {
    const m = html(h(Skeleton, { lines: 4, label: "Loading tasks" }));
    expect(m).toContain('aria-busy="true"');
    expect(m).toContain("Loading tasks");
    expect(m.match(/ui-skeleton__line/g)).toHaveLength(4);
  });
  it("Spinner renders an SVG rotation (not a CSS animation) and its label", () => {
    const m = html(h(Spinner, { size: 16, label: "Loading" }));
    expect(m).toContain("animateTransform");
    expect(m).toContain('dur="0.8s"');
    expect(m).toContain('role="status"');
    expect(m).toContain("Loading");
    expect(html(h(Spinner, {}))).toContain('aria-hidden="true"');
  });
});

describe("Surfaces", () => {
  it("ListRow: button row, selected, actions kept in the DOM, loading skeleton", () => {
    const m = html(h(ListRow, { title: "Task", meta: "2m", selected: true, onClick: noop, actions: h("button", null, "Edit") }));
    expect(m).toContain("is-selected");
    expect(m).toContain('aria-current="true"');
    expect(m).toContain("ui-row__actions");
    expect(m).toContain("<button");
    expect(html(h(ListRow, { title: "x", loading: true }))).toContain('aria-busy="true"');
    const d = html(h(ListRow, { title: "x", disabled: true, onClick: noop }));
    expect(d).toContain("is-disabled");
    expect(d).toContain('aria-disabled="true"');
  });
  it("Card renders as the requested element and flags interactive/selected", () => {
    const m = html(h(Card, { as: "button", type: "button", interactive: true, selected: true }, "Open"));
    expect(m.startsWith("<button")).toBe(true);
    expect(m).toContain("ui-card--interactive");
    expect(m).toContain("is-selected");
  });
  it("Table: sticky is a labelled focusable region; SortTh exposes aria-sort and a button", () => {
    const m = html(h(Table, { sticky: true, caption: "Files" }, h("thead", null, h("tr", null, h(SortTh, { label: "Name", active: true, dir: "desc", onSort: noop })))));
    expect(m).toContain('role="region"');
    expect(m).toContain('aria-label="Files"');
    expect(m).toContain('tabindex="0"');
    expect(m).toContain('aria-sort="descending"');
    expect(m).toContain('scope="col"');
    expect(m).toContain("<button");
    expect(html(h(Table, null, h("tbody")))).not.toContain("role=");
  });
  it("headers, layout helpers and VisuallyHidden", () => {
    expect(html(h(SectionHeader, { title: "Models", count: 3, description: "d" }))).toContain("<h2");
    expect(html(h(PanelHeader, { title: "Jobs", actions: "a" }))).toContain("ui-panel-header__actions");
    expect(html(h(Stack, { gap: "4" }))).toContain("ui-gap-4");
    expect(html(h(Cluster, { gap: "1h", justify: "between" }))).toMatch(/ui-cluster ui-gap-1h ui-align-center ui-justify-between/);
    expect(html(h(VisuallyHidden, null, "x"))).toBe('<span class="ui-vh">x</span>');
    expect(html(h(Divider, { vertical: true }))).toContain('aria-orientation="vertical"');
  });
});

describe("Overlays render nothing until opened (and never on the server)", () => {
  it("Tooltip returns the trigger untouched when closed", () => {
    const m = html(h(Tooltip, { label: "Hi" }, h("button", { "aria-label": "x" })));
    expect(m).toBe('<button aria-label="x"></button>');
  });
  it("Menu and Popover triggers carry aria-haspopup and aria-expanded=false", () => {
    const mm = html(h(Menu, { label: "m", trigger: h("button", null, "Menu") }, h(MenuItem, null, "A")));
    expect(mm).toContain('aria-haspopup="menu"');
    expect(mm).toContain('aria-expanded="false"');
    expect(mm).not.toContain('role="menu"');
    const p = html(h(Popover, { label: "p", trigger: h("button", null, "Pop") }, "body"));
    expect(p).toContain('aria-haspopup="dialog"');
    expect(p).toContain('aria-expanded="false"');
  });
  it("Dialog renders nothing when closed", () => { expect(html(h(Dialog, { open: false, onClose: noop, title: "T" }))).toBe(""); });
});
