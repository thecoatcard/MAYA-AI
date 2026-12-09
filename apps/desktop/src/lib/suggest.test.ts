import { describe, expect, it } from "vitest";
import { findMention, findSlash } from "./mentions.js";
import {
  SUGGEST_IDLE, groupKey, highlight, matchPositions, menuRows, orderItems, placeMenu, selectedItem, splitLabel, suggestReducer,
  type CommandItem, type MentionItem, type SuggestState,
} from "./suggest.js";

const m = (label: string, kind: MentionItem["kind"] = "file", score = 1): MentionItem => ({ kind, label, insertText: `@${label}`, score });
const open = (text: string): SuggestState => suggestReducer(SUGGEST_IDLE, { type: "context", ctx: findMention(text, text.length) });

describe("suggestReducer", () => {
  it("opens loading with a new seq, then fills on a matching response", () => {
    const s0 = open("@sr");
    expect(s0).toMatchObject({ menu: "mention", query: "sr", loading: true, seq: 1, items: [] });
    const s1 = suggestReducer(s0, { type: "response", seq: 1, items: [m("src/a.ts"), m("src/")] });
    expect(s1).toMatchObject({ loading: false, loaded: true, selected: 0 });
    expect(s1.items.length).toBe(2);
  });
  it("drops stale responses and responses after close", () => {
    const s0 = open("@s");
    const s1 = suggestReducer(s0, { type: "context", ctx: findMention("@sr", 3) }); // typed another char: seq 2
    expect(s1.seq).toBe(2);
    expect(suggestReducer(s1, { type: "response", seq: 1, items: [m("old.ts")] })).toBe(s1);
    const closed = suggestReducer(s1, { type: "context", ctx: null });
    expect(suggestReducer(closed, { type: "response", seq: closed.seq, items: [m("x")] })).toBe(closed);
  });
  it("keeps the previous rows while the next query loads", () => {
    let s = suggestReducer(open("@s"), { type: "response", seq: 1, items: [m("a.ts"), m("b.ts")] });
    s = suggestReducer(s, { type: "move", delta: 1 });
    s = suggestReducer(s, { type: "context", ctx: findMention("@sr", 3) });
    expect(s.items.length).toBe(2);
    expect(s).toMatchObject({ loading: true, selected: 0, query: "sr" });
  });
  it("does not refetch when only the range end changes or nothing changes", () => {
    const s = open("@sr");
    expect(suggestReducer(s, { type: "context", ctx: findMention("@sr", 3) })).toBe(s);
    expect(suggestReducer(s, { type: "context", ctx: findMention("@sr", 3) })?.seq).toBe(1);
  });
  it("keyboard: moves with wrap-around and ignores empty lists", () => {
    let s = suggestReducer(open("@"), { type: "response", seq: 1, items: [m("a"), m("b"), m("c")] });
    expect(suggestReducer(open("@"), { type: "move", delta: 1 }).selected).toBe(0);
    s = suggestReducer(s, { type: "move", delta: -1 }); expect(s.selected).toBe(2);
    s = suggestReducer(s, { type: "move", delta: 1 }); expect(s.selected).toBe(0);
    s = suggestReducer(s, { type: "move", delta: 1 }); expect(selectedItem(s)?.insertText).toBe("@b");
  });
  it("hover selects an in-range row", () => {
    const s = suggestReducer(open("@"), { type: "response", seq: 1, items: [m("a"), m("b")] });
    expect(suggestReducer(s, { type: "hover", index: 1 }).selected).toBe(1);
    expect(suggestReducer(s, { type: "hover", index: 5 })).toBe(s);
  });
  it("Esc dismisses until the trigger changes", () => {
    let s = suggestReducer(open("@sr"), { type: "response", seq: 1, items: [m("a")] });
    s = suggestReducer(s, { type: "dismiss" });
    expect(s.menu).toBeNull();
    s = suggestReducer(s, { type: "context", ctx: findMention("@src", 4) }); // same @ position: stays closed
    expect(s.menu).toBeNull();
    s = suggestReducer(s, { type: "context", ctx: null }); // trigger gone
    expect(s.dismissed).toBeNull();
    s = suggestReducer(s, { type: "context", ctx: findMention("@src", 4) });
    expect(s.menu).toBe("mention");
  });
  it("a different @ position or menu opens fresh", () => {
    let s = suggestReducer(open("@a"), { type: "response", seq: 1, items: [m("a")] });
    s = suggestReducer(s, { type: "context", ctx: findMention("@a and @b", 9) });
    expect(s).toMatchObject({ query: "b", items: [], loading: true });
    s = suggestReducer(s, { type: "context", ctx: findSlash("/he", 3) });
    expect(s).toMatchObject({ menu: "slash", query: "he" });
  });
  it("failed resolves loading only for the current seq", () => {
    const s = open("@a");
    expect(suggestReducer(s, { type: "failed", seq: 1 })).toMatchObject({ loading: false, loaded: true });
    expect(suggestReducer(s, { type: "failed", seq: 9 })).toBe(s);
  });
});

describe("grouping", () => {
  it("groups mentions by first appearance with stable order inside", () => {
    const items = orderItems("mention", [m("a.ts"), m("src/", "dir"), m("b.ts"), m("rev", "agent"), m("lib/", "dir")]);
    expect(items.map((i) => (i as MentionItem).label)).toEqual(["a.ts", "b.ts", "src/", "lib/", "rev"]);
    const rows = menuRows("mention", items);
    expect(rows.filter((r) => r.type === "header").map((r) => (r as any).label)).toEqual(["Files", "Folders", "Agents"]);
  });
  it("groups commands: built-in, skills, namespaced commands, agents", () => {
    const c = (name: string, kind: CommandItem["kind"], source = kind as string): CommandItem => ({ kind, name, description: "", source, insertText: `/${name} `, score: 1 });
    expect(groupKey("slash", c("frontend:component", "command", "project")).label).toBe("frontend commands");
    expect(groupKey("slash", c("review", "command", "project")).label).toBe("Commands");
    const ordered = orderItems("slash", [c("review", "command"), c("help", "builtin"), c("frontend:page", "command"), c("clear", "builtin")]);
    expect(ordered.map((i) => (i as CommandItem).name)).toEqual(["review", "help", "clear", "frontend:page"]);
  });
});

describe("highlighting", () => {
  it("highlights the contiguous match", () => {
    expect(matchPositions("src/App.tsx", "app")).toEqual([4, 5, 6]);
  });
  it("falls back to a subsequence in the file name, then the whole path", () => {
    expect(matchPositions("src/components/Composer.tsx", "cmp")).toEqual([15, 17, 18]);
    expect(matchPositions("src/lib/a.ts", "sla")).toEqual([0, 4, 8]);
    expect(matchPositions("a.ts", "zzz")).toEqual([]);
  });
  it("splits segments", () => {
    expect(highlight("abc", [1])).toEqual([{ text: "a", hit: false }, { text: "b", hit: true }, { text: "c", hit: false }]);
    expect(highlight("abc", [])).toEqual([{ text: "abc", hit: false }]);
  });
  it("splits labels into name and directory", () => {
    expect(splitLabel("src/lib/a.ts")).toEqual({ name: "a.ts", dir: "src/lib/" });
    expect(splitLabel("src/lib/")).toEqual({ name: "lib/", dir: "src/" });
    expect(splitLabel("README.md")).toEqual({ name: "README.md", dir: "" });
  });
});

describe("placeMenu (stays in the viewport)", () => {
  const view = { width: 1200, height: 800 };
  it("sits above the caret when there is room", () => {
    const p = placeMenu({ left: 300, top: 600, bottom: 620 }, { width: 480, height: 300 }, view);
    expect(p).toMatchObject({ flipped: false, left: 300, top: 294 });
  });
  it("flips below when there is no room above and more below", () => {
    const p = placeMenu({ left: 300, top: 100, bottom: 120 }, { width: 480, height: 300 }, view);
    expect(p.flipped).toBe(true);
    expect(p.top).toBe(126);
  });
  it("clamps horizontally and shrinks to the available room", () => {
    const p = placeMenu({ left: 1100, top: 150, bottom: 170 }, { width: 480, height: 400 }, view);
    expect(p.left).toBe(1200 - 480 - 8);
    const q = placeMenu({ left: 10, top: 200, bottom: 220 }, { width: 480, height: 400 }, { width: 760, height: 300 });
    expect(q.top).toBeGreaterThanOrEqual(8);
    expect(q.top + Math.min(400, q.maxHeight)).toBeLessThanOrEqual(300);
  });
});
