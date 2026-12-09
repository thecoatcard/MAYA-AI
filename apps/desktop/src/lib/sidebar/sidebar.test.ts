import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DATE_GROUP_LABEL, dateGroupOf, groupByDate } from "./dateGroups.js";
import { filterByQuery, highlightParts, matchRanges, matchesAll } from "./match.js";
import { WINDOW_THRESHOLD, computeWindow, governingHeader, scrollToReveal, shouldWindow } from "./windowing.js";
import { nextEnabled, placeMenu } from "./menuPosition.js";
import { createViewStateStore } from "./viewState.js";
import { groupTasks, matchesFilter, needsInput, sortSideTasks, taskCounts } from "./tasksList.js";
import { buildTree, commonDir, dirPaths, flattenTree, hasFolders } from "./artifactTree.js";
import { activeFromOffsets, activeFromVisible } from "./sections.js";
import { createIntents } from "./intents.js";
import type { Task } from "../tasks.js";
import type { ArtifactInfo } from "../types.js";

const NOW = new Date(2026, 5, 15, 14, 30).getTime(); // Mon 15 Jun 2026, local time
const day = (back: number, h = 9) => new Date(2026, 5, 15 - back, h).getTime();

describe("conversation sidebar actions", () => {
  it("keeps creation out of the index and retains row management actions", () => {
    const source = readFileSync(new URL("../../workbench/views/ChatSideBar.tsx", import.meta.url), "utf8");
    expect(source).not.toContain('label: "New conversation"');
    expect(source).not.toContain('className="btn primary new-btn"');
    expect(source).toContain('label: "Rename"');
    expect(source).toContain('label: "Delete"');
    expect(source).toContain('e.key === "F2"');
    expect(source).toContain('e.key === "Delete"');
  });
});

describe("date grouping", () => {
  it("buckets by calendar day, not by 24 h windows", () => {
    expect(dateGroupOf(day(0, 0), NOW)).toBe("today");
    expect(dateGroupOf(day(1, 23), NOW)).toBe("yesterday"); // 15 h ago but yesterday
    expect(dateGroupOf(day(2), NOW)).toBe("week");
    expect(dateGroupOf(day(7), NOW)).toBe("week");
    expect(dateGroupOf(day(8), NOW)).toBe("older");
    expect(dateGroupOf(0, NOW)).toBe("older");
    expect(dateGroupOf(NOW + 3_600_000 * 30, NOW)).toBe("today");
  });
  it("groups in order, newest first, omitting empty groups, accepting ISO strings", () => {
    const items = [{ id: "a", t: day(10) }, { id: "b", t: day(0, 8) }, { id: "c", t: new Date(day(0, 12)).toISOString() }, { id: "d", t: day(3) }];
    const g = groupByDate(items, (i) => i.t, NOW);
    expect(g.map((x) => x.id)).toEqual(["today", "week", "older"]);
    expect(g[0]!.items.map((i) => i.id)).toEqual(["c", "b"]);
    expect(g[0]!.label).toBe(DATE_GROUP_LABEL.today);
    expect(groupByDate([], () => 0, NOW)).toEqual([]);
  });
});

describe("list filtering and highlight", () => {
  it("finds every word, merges overlaps, ignores case", () => {
    expect(matchRanges("Fix the Login bug", "login fix")).toEqual([[0, 3], [8, 13]]);
    expect(matchRanges("aaaa", "aa")).toEqual([[0, 4]]);
    expect(matchRanges("abc", "")).toEqual([]);
    expect(matchRanges("a.c", ".")).toEqual([[1, 2]]); // no regex semantics
  });
  it("highlight parts re-join to the original text", () => {
    const text = "Plan the Q3 roadmap";
    const parts = highlightParts(text, "q3 plan");
    expect(parts.map((p) => p.text).join("")).toBe(text);
    expect(parts.filter((p) => p.hit).map((p) => p.text)).toEqual(["Plan", "Q3"]);
    expect(highlightParts("x", "")).toEqual([{ text: "x", hit: false }]);
  });
  it("matchesAll needs every word somewhere; filterByQuery keeps everything for a blank query", () => {
    expect(matchesAll("pdf q3", "Report", "q3.pdf")).toBe(true);
    expect(matchesAll("pdf q4", "Report", "q3.pdf")).toBe(false);
    const rows = [{ n: "Alpha" }, { n: "Beta" }];
    expect(filterByQuery(rows, "  ", (r) => [r.n])).toHaveLength(2);
    expect(filterByQuery(rows, "bet", (r) => [r.n])).toEqual([{ n: "Beta" }]);
  });
});

describe("windowing", () => {
  it("only windows long lists", () => { expect(shouldWindow(WINDOW_THRESHOLD)).toBe(false); expect(shouldWindow(WINDOW_THRESHOLD + 1)).toBe(true); });
  it("slice covers the viewport plus overscan, paddings add up to the full height", () => {
    const w = computeWindow({ count: 1000, rowH: 30, scrollTop: 3000, viewportH: 600, overscan: 5 });
    expect(w.start).toBe(95); // row 100 - 5
    expect(w.end).toBe(126); // 100 + 21 visible + 5
    expect(w.padTop + (w.end - w.start) * 30 + w.padBottom).toBe(30_000);
  });
  it("clamps at both ends and handles empty / degenerate input", () => {
    expect(computeWindow({ count: 1000, rowH: 30, scrollTop: -50, viewportH: 600 }).start).toBe(0);
    const end = computeWindow({ count: 1000, rowH: 30, scrollTop: 1e9, viewportH: 600 });
    expect(end.end).toBe(1000);
    expect(end.padBottom).toBe(0);
    expect(computeWindow({ count: 0, rowH: 30, scrollTop: 0, viewportH: 600 }).total).toBe(0);
    expect(computeWindow({ count: 10, rowH: 0, scrollTop: 0, viewportH: 600 }).end).toBe(0);
  });
  it("scrollToReveal scrolls the minimum, governingHeader finds the group header", () => {
    expect(scrollToReveal(10, 30, 0, 300)).toBe(30); // row 10 spans 300..330, viewport 0..300
    expect(scrollToReveal(2, 30, 200, 300)).toBe(60);
    expect(scrollToReveal(8, 30, 200, 300)).toBe(200);
    expect(governingHeader([true, false, false, true, false], 2)).toBe(0);
    expect(governingHeader([true, false, false, true, false], 4)).toBe(3);
    expect(governingHeader([false, false], 1)).toBe(-1);
  });
});

describe("context menu positioning", () => {
  const view = { w: 1000, h: 700 };
  it("opens at the pointer when it fits", () => { expect(placeMenu({ x: 100, y: 120 }, { w: 200, h: 160 }, view)).toMatchObject({ left: 100, top: 120, flippedX: false, flippedY: false }); });
  it("flips left / up near the edges and never leaves the viewport", () => {
    const p = placeMenu({ x: 990, y: 690 }, { w: 200, h: 160 }, view);
    expect(p).toMatchObject({ left: 790, top: 530, flippedX: true, flippedY: true });
    for (const at of [{ x: 0, y: 0 }, { x: 1000, y: 700 }, { x: 5000, y: -40 }, { x: -30, y: 9999 }]) {
      const q = placeMenu(at, { w: 220, h: 300 }, view);
      expect(q.left).toBeGreaterThanOrEqual(8); expect(q.top).toBeGreaterThanOrEqual(8);
      expect(q.left + 220).toBeLessThanOrEqual(1000 - 8); expect(q.top + 300).toBeLessThanOrEqual(700 - 8);
    }
  });
  it("a menu larger than the viewport pins to the margin", () => { expect(placeMenu({ x: 50, y: 50 }, { w: 400, h: 900 }, { w: 300, h: 500 })).toMatchObject({ left: 8, top: 8 }); });
  it("keyboard stepping skips disabled items and wraps", () => {
    expect(nextEnabled([false, true, false], 0, 1)).toBe(2);
    expect(nextEnabled([false, true, false], 2, 1)).toBe(0);
    expect(nextEnabled([false, true, false], 0, -1)).toBe(2);
    expect(nextEnabled([true, true], 0, 1)).toBe(-1);
    expect(nextEnabled([], 0, 1)).toBe(-1);
  });
});

describe("view state store", () => {
  const mem = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m }; };
  it("returns the default, remembers values per view and key, and notifies subscribers only for that key", () => {
    const s = createViewStateStore(null);
    expect(s.get("chat", "q", "")).toBe("");
    const fn = vi.fn(), other = vi.fn();
    s.subscribe("chat", "q", fn); s.subscribe("tasks", "q", other);
    s.set("chat", "q", "abc");
    s.set("chat", "q", "abc"); // unchanged: no second notification
    expect(s.get("chat", "q", "")).toBe("abc");
    expect(s.get("tasks", "q", "")).toBe("");
    expect(fn).toHaveBeenCalledTimes(1); expect(other).not.toHaveBeenCalled();
  });
  it("persists only keys marked persist, and a new store reads them back; corrupt storage falls back to defaults", () => {
    vi.useFakeTimers();
    const st = mem();
    const a = createViewStateStore(st);
    a.set("tasks", "filter", "failed", true);
    a.set("chat", "scroll", 420);
    vi.advanceTimersByTime(400);
    const b = createViewStateStore(st);
    expect(b.get("tasks", "filter", "all")).toBe("failed");
    expect(b.get("chat", "scroll", 0)).toBe(0);
    st.m.set("coatcard.sidebar.v1", "{not json");
    expect(createViewStateStore(st).get("tasks", "filter", "all")).toBe("all");
    vi.useRealTimers();
  });
});

const task = (p: Partial<Task> & { id: string }): Task => ({ title: p.id, status: "done", todos: [], ...p });
describe("task filtering and sorting", () => {
  const tasks = [
    task({ id: "old-done", status: "done", finishedAt: 100 }), task({ id: "new-done", status: "done", finishedAt: 900 }),
    task({ id: "run", status: "running", startedAt: 500 }), task({ id: "wait", status: "waiting-input", startedAt: 300 }),
    task({ id: "fail", status: "failed", finishedAt: 400 }), task({ id: "queue", status: "queued", createdAt: 50 }),
    task({ id: "inbox", status: "running", startedAt: 800 }), task({ id: "cancel", status: "cancelled", finishedAt: 10 }),
  ];
  const pending = { inbox: 1 };
  it("needs-input items (status, flag or pending approval) sort first, then running, queued, finished newest first", () => {
    expect(sortSideTasks(tasks, pending).map((t) => t.id)).toEqual(["inbox", "wait", "run", "queue", "new-done", "fail", "old-done", "cancel"]);
    expect(needsInput(task({ id: "x", status: "running", waitingForUser: true }))).toBe(true);
  });
  it("filters and counts per chip; a running task awaiting approval counts as needs input only", () => {
    expect(taskCounts(tasks, pending)).toEqual({ all: 8, running: 1, needs: 2, done: 2, failed: 2 });
    expect(tasks.filter((t) => matchesFilter(t, "needs", pending)).map((t) => t.id)).toEqual(["wait", "inbox"]);
    expect(tasks.filter((t) => matchesFilter(t, "failed")).map((t) => t.id)).toEqual(["fail", "cancel"]);
  });
  it("groups by status in a fixed order and omits empty groups; does not mutate its input", () => {
    const copy = [...tasks];
    expect(groupTasks(tasks, pending).map((g) => g.id)).toEqual(["needs", "running", "queued", "done", "failed"]);
    expect(groupTasks([task({ id: "a" })]).map((g) => g.id)).toEqual(["done"]);
    expect(tasks).toEqual(copy);
  });
});

const art = (path: string): ArtifactInfo => ({ path, name: path.split(/[\\/]/).pop()!, kind: "other" });
describe("artifact tree", () => {
  const list = [art("C:\\w\\out\\report.pdf"), art("C:\\w\\out\\decks\\q3.pptx"), art("C:\\w\\out\\decks\\q2.pptx"), art("C:\\w\\out\\a10.txt"), art("C:\\w\\out\\a2.txt")];
  it("finds the common directory ignoring file names", () => { expect(commonDir(list.map((a) => a.path))).toEqual(["C:", "w", "out"]); expect(commonDir([])).toEqual([]); expect(commonDir(["/a/b.txt"])).toEqual(["a"]); });
  it("builds folders first, natural order, relative to the common dir", () => {
    const t = buildTree(list);
    expect(t.map((n) => `${n.kind}:${n.name}`)).toEqual(["dir:decks", "file:a2.txt", "file:a10.txt", "file:report.pdf"]);
    const decks = t[0]!;
    expect(decks.kind === "dir" && decks.children.map((c) => c.name)).toEqual(["q2.pptx", "q3.pptx"]);
    expect(decks.kind === "dir" && decks.count).toBe(2);
    expect(hasFolders(t)).toBe(true);
  });
  it("strips the working folder when every file is inside it", () => {
    const t = buildTree([art("C:\\w\\x\\a.md"), art("C:\\w\\b.md")], "c:\\w");
    expect(t.map((n) => n.name)).toEqual(["x", "b.md"]);
  });
  it("collapsing a folder hides its descendants; dirPaths lists every folder", () => {
    const t = buildTree([art("/p/a/b/c.txt"), art("/p/a/d.txt"), art("/p/e.txt")]);
    expect(dirPaths(t)).toEqual(["a", "a/b"]);
    expect(flattenTree(t, new Set()).map((r) => `${r.depth}${r.node.name}`)).toEqual(["0a", "1b", "2c.txt", "1d.txt", "0e.txt"]);
    expect(flattenTree(t, new Set(["a"])).map((r) => r.node.name)).toEqual(["a", "e.txt"]);
    expect(flattenTree(t, new Set(["a/b"])).map((r) => r.node.name)).toEqual(["a", "b", "d.txt", "e.txt"]);
  });
  it("a flat list has no folders", () => { expect(hasFolders(buildTree([art("/p/a.txt"), art("/p/b.txt")]))).toBe(false); expect(buildTree([])).toEqual([]); });
});

describe("section tracking", () => {
  const order = ["a", "b", "c"];
  it("the first visible section in page order wins; keeps the previous one while none is visible", () => {
    expect(activeFromVisible(order, new Set(["c", "b"]), null)).toBe("b");
    expect(activeFromVisible(order, new Set(), "c")).toBe("c");
    expect(activeFromVisible(order, new Set(), "zzz")).toBe("a");
    expect(activeFromVisible([], new Set(), null)).toBeNull();
  });
  it("offset variant picks the last section that reached the top", () => {
    expect(activeFromOffsets([{ id: "a", top: -400 }, { id: "b", top: -10 }, { id: "c", top: 300 }])).toBe("b");
    expect(activeFromOffsets([{ id: "a", top: 90 }, { id: "b", top: 400 }])).toBe("a");
    expect(activeFromOffsets([])).toBeNull();
  });
});

describe("intents", () => {
  it("repeated requests for the same target produce a new nonce; page data revisions are independent", () => {
    const i = createIntents();
    i.selectTask("t1"); const n1 = i.get().task!.nonce;
    i.selectTask("t1");
    expect(i.get().task!.nonce).toBeGreaterThan(n1);
    i.selectMemory("m1");
    i.setExtTab("mcp"); i.selectArtifact("/a.pdf", false); i.focusTaskComposer();
    expect(i.get()).toMatchObject({ task: { id: "t1" }, memory: { id: "m1" }, extTab: { tab: "mcp" }, artifact: { path: "/a.pdf", preview: false }, focusTaskComposer: 1 });
    const fn = vi.fn(); const off = i.subscribe(fn); i.scrollTo("x"); off(); i.scrollTo("y");
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
