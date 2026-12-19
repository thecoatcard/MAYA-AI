import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LAYOUT_CORRUPT_KEY, LAYOUT_KEY, LAYOUT_VERSION, ZONE_LIMITS, defaultLayout, migrate, parseLayout } from "./schema.js";
import { clampSize, commitDrag, fitHorizontal, fitVertical, resolveLimit, snapSize } from "./sizes.js";
import { createLayoutStore, type StorageLike } from "./store.js";
import { reduceSashKey } from "./sashKeys.js";
import { activityBadges } from "./badges.js";
import { nextPane } from "./focus.js";
import { LAYOUT_COMMANDS } from "./commands.js";
import { asDensity, bindDensity } from "./density.js";

const fakeStorage = (init: Record<string, string> = {}): StorageLike & { data: Record<string, string>; writes: number } => {
  const s = { data: { ...init }, writes: 0, getItem: (k: string) => (k in s.data ? s.data[k]! : null), setItem: (k: string, v: string) => { s.data[k] = v; s.writes++; }, removeItem: (k: string) => { delete s.data[k]; } };
  return s;
};

describe("schema", () => {
  it("defaults match the approved sizes", () => {
    const d = defaultLayout();
    expect(d.zones.sideBar).toMatchObject({ visible: true, size: 280 });
    expect(d.zones.rightPanel.visible).toBe(false);
    expect(d.zones.bottomPanel.visible).toBe(false);
    expect(ZONE_LIMITS.sideBar).toMatchObject({ min: 200, max: 520, def: 280 });
  });
  it("null storage gives defaults; a valid blob round-trips", () => {
    expect(parseLayout(null)).toMatchObject({ ok: true, fromStorage: false });
    const l = { ...defaultLayout(), activityBar: { active: "tasks" as const } };
    const r = parseLayout(JSON.stringify(l));
    expect(r.ok && r.layout.activityBar.active).toBe("tasks");
  });
  it("bad fields fall back per field instead of dropping the whole layout", () => {
    const r = parseLayout(JSON.stringify({ v: 1, activityBar: { active: "nope" }, zones: { sideBar: { visible: "x", size: "wide" } } }));
    expect(r.ok).toBe(true);
    if (r.ok) { expect(r.layout.activityBar.active).toBe("chat"); expect(r.layout.zones.sideBar).toMatchObject({ visible: true, size: 280 }); }
  });
  it("corrupt, non-object, future or unversioned data is rejected", () => {
    for (const t of ["{oops", "42", "[]", JSON.stringify({ zones: {} }), JSON.stringify({ v: 99 }), JSON.stringify({ v: 0 })]) expect(parseLayout(t).ok).toBe(false);
  });
  it("migrate runs the chain step by step and fails closed", () => {
    const steps = { 1: (r: Record<string, unknown>) => ({ ...r, a: 1 }), 2: (r: Record<string, unknown>) => ({ ...r, b: (r.a as number) + 1 }) };
    expect(migrate({ v: 1 }, steps, 3)).toEqual({ v: 3, a: 1, b: 2 });
    expect(migrate({ v: 1 }, { 1: () => { throw new Error("x"); } }, 2)).toBeNull();
    expect(migrate({ v: 1 }, {}, 2)).toBeNull();
    expect(migrate({ v: 2 }, {}, 1)).toBeNull();
  });
});

describe("layout schema v2 (density)", () => {
  const v1 = { v: 1, activityBar: { active: "memory" }, zones: { sideBar: { visible: false, size: 311, active: null, maximized: false }, rightPanel: { visible: true, size: 400, active: "task", maximized: false }, bottomPanel: { visible: false, size: 240, active: null, maximized: false } }, editor: { tabs: ["a"], active: "a" } };
  it("is version 2 and defaults to comfortable", () => {
    expect(LAYOUT_VERSION).toBe(2);
    expect(defaultLayout()).toMatchObject({ v: 2, density: "comfortable" });
  });
  it("migrates a stored v1 blob in place: density is added, every other field survives", () => {
    const r = parseLayout(JSON.stringify(v1));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.layout).toMatchObject({ v: 2, density: "comfortable", activityBar: { active: "memory" }, editor: { tabs: ["a"], active: "a" } });
    expect(r.layout.zones.sideBar).toMatchObject({ visible: false, size: 311 });
    expect(r.layout.zones.rightPanel).toMatchObject({ visible: true, size: 400, active: "task" });
  });
  it("the store loads a v1 blob and writes it back as v2 on the next change", () => {
    const st = fakeStorage({ [LAYOUT_KEY]: JSON.stringify(v1) });
    const store = createLayoutStore({ storage: st, debounceMs: 0 });
    expect(store.getState().density).toBe("comfortable");
    store.setActive("tasks"); store.flush();
    expect(JSON.parse(st.data[LAYOUT_KEY]!)).toMatchObject({ v: 2, density: "comfortable", activityBar: { active: "tasks" } });
    expect(st.data[LAYOUT_CORRUPT_KEY]).toBeUndefined();
    store.dispose();
  });
  it("a stored v2 density round-trips; an invalid density falls back per field", () => {
    expect(parseLayout(JSON.stringify({ ...defaultLayout(), density: "compact" }))).toMatchObject({ ok: true, layout: { density: "compact" } });
    expect(parseLayout(JSON.stringify({ ...defaultLayout(), density: "tiny" }))).toMatchObject({ ok: true, layout: { density: "comfortable" } });
  });
  it("corrupt, future or unversioned blobs still fall back to defaults and keep the bad blob", () => {
    for (const bad of ["{oops", JSON.stringify({ v: 3 }), JSON.stringify({ density: "compact" })]) {
      expect(parseLayout(bad).ok, bad).toBe(false);
      const st = fakeStorage({ [LAYOUT_KEY]: bad });
      const store = createLayoutStore({ storage: st });
      expect(store.getState()).toEqual(defaultLayout());
      expect(st.data[LAYOUT_CORRUPT_KEY]).toBe(bad);
      store.dispose();
    }
  });
  it("setDensity persists, ignores no-ops, and bindDensity mirrors it onto the root attribute", () => {
    const st = fakeStorage();
    const store = createLayoutStore({ storage: st, debounceMs: 0 });
    const root = { dataset: {} as Record<string, string> } as unknown as HTMLElement;
    const stop = bindDensity(store, root);
    expect(root.dataset.density).toBe("comfortable");
    const seen = vi.fn(); store.subscribe(seen);
    store.setDensity("comfortable"); expect(seen).not.toHaveBeenCalled();
    store.setDensity("compact"); store.flush();
    expect(root.dataset.density).toBe("compact");
    expect(JSON.parse(st.data[LAYOUT_KEY]!).density).toBe("compact");
    stop(); store.setDensity("comfortable");
    expect(root.dataset.density).toBe("compact");
    expect(asDensity("nope")).toBe("comfortable");
    store.dispose();
  });
});

describe("size maths", () => {
  it("resolves px and percent limits", () => {
    expect(resolveLimit(200, 1000)).toBe(200);
    expect(resolveLimit("70%", 800)).toBe(560);
  });
  it("clamps into [min,max] and survives NaN", () => {
    expect(clampSize(50, 200, 520)).toBe(200);
    expect(clampSize(900, 200, 520)).toBe(520);
    expect(clampSize(300, 120, "70%", 400)).toBe(280);
    expect(clampSize(Number.NaN, 200, 520)).toBe(200);
  });
  it("snaps to collapsed below half of the minimum", () => {
    expect(snapSize(99, 200, 520)).toEqual({ size: 0, collapsed: true });
    expect(snapSize(100, 200, 520)).toEqual({ size: 200, collapsed: false });
    expect(snapSize(700, 200, 520)).toEqual({ size: 520, collapsed: false });
  });
  it("commitDrag keeps the last size when collapsing", () => {
    expect(commitDrag(10, "sideBar", 1000, { size: 340 })).toEqual({ visible: false, size: 340 });
    expect(commitDrag(360, "sideBar", 1000, { size: 340 })).toEqual({ visible: true, size: 360 });
    expect(commitDrag(500, "sideBar", 1000, { size: 340 }, 400)).toEqual({ visible: true, size: 400 });
  });
  it("fitHorizontal shrinks the right panel first, then hides it, then the side bar; editor keeps 420", () => {
    expect(fitHorizontal(1152, { visible: true, size: 280 }, { visible: true, size: 340 })).toMatchObject({ sideBar: 280, rightPanel: 340 });
    const a = fitHorizontal(1000, { visible: true, size: 280 }, { visible: true, size: 340 });
    expect(a.sideBar).toBe(280); expect(a.rightPanel).toBe(300); expect(a.sideBar + a.rightPanel + 420).toBe(1000);
    // below the right panel minimum (280) it hides instead of squeezing further
    expect(fitHorizontal(952, { visible: true, size: 280 }, { visible: true, size: 340 })).toMatchObject({ rightPanel: 0, rightAutoHidden: true });
    const b = fitHorizontal(712, { visible: true, size: 280 }, { visible: true, size: 320 });
    expect(b).toMatchObject({ sideBar: 280, rightPanel: 0, rightAutoHidden: true });
    const c = fitHorizontal(500, { visible: true, size: 400 }, { visible: false, size: 320 });
    expect(c.sideBar).toBe(0);
    expect(fitHorizontal(370, { visible: true, size: 240 }, { visible: true, size: 300 }, 320))
      .toMatchObject({ sideBar: 0, rightPanel: 0 });
    expect(fitHorizontal(1000, { visible: false, size: 280 }, { visible: false, size: 320 })).toMatchObject({ sideBar: 0, rightPanel: 0 });
  });
  it("fitVertical respects 70% and the editor minimum", () => {
    expect(fitVertical(700, { visible: true, size: 240 })).toBe(240);
    expect(fitVertical(700, { visible: true, size: 5000 })).toBe(360);
    expect(fitVertical(300, { visible: true, size: 240 })).toBe(0);
    expect(fitVertical(716, { visible: true, size: 240 })).toBe(240);
    expect(fitVertical(516, { visible: true, size: 400 })).toBe(176);
    expect(fitVertical(700, { visible: false, size: 240 })).toBe(0);
  });
});

describe("sash keyboard reducer", () => {
  const base = { orientation: "vertical" as const, size: 280, min: 200, max: 520, side: 1 as const };
  it("arrows move by 16, Shift by 64, clamped", () => {
    expect(reduceSashKey({ ...base, key: "ArrowRight" })).toEqual({ type: "resize", size: 296 });
    expect(reduceSashKey({ ...base, key: "ArrowLeft", shiftKey: true })).toEqual({ type: "resize", size: 216 });
    expect(reduceSashKey({ ...base, key: "ArrowLeft", size: 205 })).toEqual({ type: "resize", size: 200 });
    expect(reduceSashKey({ ...base, key: "ArrowLeft", size: 200 })).toBeNull();
  });
  it("a pane after the sash grows when the sash moves left; horizontal sashes use up/down", () => {
    expect(reduceSashKey({ ...base, side: -1, key: "ArrowLeft" })).toEqual({ type: "resize", size: 296 });
    expect(reduceSashKey({ ...base, orientation: "horizontal", side: -1, key: "ArrowUp" })).toEqual({ type: "resize", size: 296 });
    expect(reduceSashKey({ ...base, orientation: "horizontal", key: "ArrowRight" })).toBeNull();
  });
  it("Home, End and Enter", () => {
    expect(reduceSashKey({ ...base, key: "Home" })).toEqual({ type: "resize", size: 200 });
    expect(reduceSashKey({ ...base, key: "End" })).toEqual({ type: "resize", size: 520 });
    expect(reduceSashKey({ ...base, key: "Enter" })).toEqual({ type: "toggle" });
    expect(reduceSashKey({ ...base, key: "a" })).toBeNull();
  });
});

describe("layout store", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  it("loads stored data synchronously", () => {
    const st = fakeStorage({ [LAYOUT_KEY]: JSON.stringify({ ...defaultLayout(), zones: { ...defaultLayout().zones, sideBar: { visible: true, size: 333, active: null } } }) });
    expect(createLayoutStore({ storage: st }).getState().zones.sideBar.size).toBe(333);
  });
  it("debounces writes (~300 ms) and coalesces them", () => {
    const st = fakeStorage();
    const s = createLayoutStore({ storage: st });
    s.setZone("sideBar", { size: 300 }); s.setZone("sideBar", { size: 310 }); s.setZone("rightPanel", { visible: true });
    expect(st.writes).toBe(0);
    vi.advanceTimersByTime(299); expect(st.writes).toBe(0);
    vi.advanceTimersByTime(2); expect(st.writes).toBe(1);
    const saved = JSON.parse(st.data[LAYOUT_KEY]!);
    expect(saved.zones.sideBar.size).toBe(310); expect(saved.zones.rightPanel.visible).toBe(true);
  });
  it("notifies subscribers, ignores no-op updates, flush writes now", () => {
    const st = fakeStorage(); const s = createLayoutStore({ storage: st }); const fn = vi.fn();
    s.subscribe(fn);
    s.setZone("sideBar", { size: 280 }); expect(fn).not.toHaveBeenCalled();
    s.toggleZone("bottomPanel"); expect(fn).toHaveBeenCalledTimes(1);
    s.setActive("tasks"); s.flush();
    expect(JSON.parse(st.data[LAYOUT_KEY]!).activityBar.active).toBe("tasks");
  });
  it("corrupt data falls back to defaults and keeps the blob", () => {
    const st = fakeStorage({ [LAYOUT_KEY]: "{garbage" });
    const s = createLayoutStore({ storage: st });
    expect(s.getState()).toEqual(defaultLayout());
    expect(st.data[LAYOUT_CORRUPT_KEY]).toBe("{garbage");
  });
  it("reset restores defaults and writes immediately", () => {
    const st = fakeStorage(); const s = createLayoutStore({ storage: st });
    s.setZone("sideBar", { size: 450, visible: false }); s.reset();
    expect(s.getState()).toEqual(defaultLayout());
    expect(JSON.parse(st.data[LAYOUT_KEY]!).zones.sideBar.size).toBe(280);
  });
  it("survives a throwing or missing storage", () => {
    const bad: StorageLike = { getItem() { throw new Error("no"); }, setItem() { throw new Error("full"); }, removeItem() {} };
    const s = createLayoutStore({ storage: bad });
    s.setZone("sideBar", { size: 300 }); expect(() => { vi.advanceTimersByTime(400); }).not.toThrow();
    expect(createLayoutStore({ storage: null }).getState()).toEqual(defaultLayout());
  });
  it("exposes a reset-layout command", () => {
    expect(LAYOUT_COMMANDS.some((c) => c.id === "workbench.resetLayout")).toBe(true);
  });
});

describe("activity badges and pane focus", () => {
  it("needs-input wins over running and warns", () => {
    expect(activityBadges({ tasksRunning: 2, tasksNeedInput: 0 })).toEqual({ tasks: { count: 2, warn: false, label: "2 running" } });
    expect(activityBadges({ tasksRunning: 2, tasksNeedInput: 1 }).tasks).toMatchObject({ count: 1, warn: true, label: "1 need input" });
    expect(activityBadges({ tasksRunning: 0, tasksNeedInput: 0 })).toEqual({});
  });
  it("F6 cycles only visible panes and wraps", () => {
    const order = ["a", "b", "c", "d"] as const;
    expect(nextPane(order, ["a", "c", "d"], "a", 1)).toBe("c");
    expect(nextPane(order, ["a", "c", "d"], "d", 1)).toBe("a");
    expect(nextPane(order, ["a", "c", "d"], "a", -1)).toBe("d");
    expect(nextPane(order, ["b"], null, 1)).toBe("b");
    expect(nextPane(order, [], "a", 1)).toBeNull();
  });
});

describe("panel state (Stage 3)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  it("the right panel is 280..560 and defaults to 340; zones start not maximised", () => {
    expect(ZONE_LIMITS.rightPanel).toMatchObject({ min: 280, def: 340 });
    const d = defaultLayout();
    expect(d.zones.rightPanel.size).toBe(340);
    expect(d.zones.bottomPanel.maximized).toBe(false);
  });
  it("older stored zones without `maximized` load as not maximised", () => {
    const r = parseLayout(JSON.stringify({ v: 1, zones: { bottomPanel: { visible: true, size: 200, active: "jobs" } } }));
    expect(r.ok && r.layout.zones.bottomPanel).toMatchObject({ visible: true, size: 200, active: "jobs", maximized: false });
  });
  it("active tab, height, visibility and maximise persist; hiding the panel clears the maximise flag", () => {
    const st = fakeStorage();
    const s = createLayoutStore({ storage: st });
    s.setZone("bottomPanel", { visible: true, size: 310, active: "problems", maximized: true });
    vi.advanceTimersByTime(400);
    const saved = createLayoutStore({ storage: st }).getState().zones.bottomPanel;
    expect(saved).toMatchObject({ visible: true, size: 310, active: "problems", maximized: true });
    s.toggleZone("bottomPanel"); // close
    expect(s.getState().zones.bottomPanel).toMatchObject({ visible: false, maximized: false, size: 310, active: "problems" });
    s.setZone("bottomPanel", { visible: true });
    expect(s.getState().zones.bottomPanel.maximized).toBe(false);
  });
  it("an unchanged patch does not notify", () => {
    const s = createLayoutStore({ storage: null });
    const fn = vi.fn(); s.subscribe(fn);
    s.setZone("bottomPanel", { maximized: false });
    expect(fn).not.toHaveBeenCalled();
    s.setZone("bottomPanel", { visible: true, maximized: true });
    expect(fn).toHaveBeenCalledTimes(1);
  });
});