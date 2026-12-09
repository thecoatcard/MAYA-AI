import { describe, expect, it } from "vitest";
import { alreadyAccepted, applySelection, findTrigger, moveSelection, openMenu, renderMenu, MENU_ROWS, type MenuItem } from "./complete.js";

const items = (...labels: string[]): MenuItem[] => labels.map((l) => ({ label: l, insertText: l.startsWith("/") ? l : `@${l}`, kind: "file" }));
const strip = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, "");

describe("findTrigger", () => {
  it("command only at line start, within the first word", () => {
    expect(findTrigger("/mo", 3)).toMatchObject({ kind: "command", start: 0, query: "mo" });
    expect(findTrigger("/", 1)).toMatchObject({ kind: "command", query: "" });
    expect(findTrigger("/mode pl", 8)).toBeUndefined();
    expect(findTrigger("say /mo", 7)).toBeUndefined();
  });
  it("mention anywhere after whitespace", () => {
    expect(findTrigger("look at @src/a", 14)).toMatchObject({ kind: "mention", start: 8, query: "src/a" });
    expect(findTrigger("@", 1)).toMatchObject({ kind: "mention", start: 0, query: "" });
    expect(findTrigger("(@x", 3)).toMatchObject({ kind: "mention", start: 1, query: "x" });
  });
  it("emails and finished words are not triggers", () => {
    expect(findTrigger("mail me@example.com", 19)).toBeUndefined();
    expect(findTrigger("@a.ts done", 10)).toBeUndefined();
  });
  it("quoted mention keeps spaces", () => {
    expect(findTrigger('see @"my dir/a b', 16)).toMatchObject({ kind: "mention", start: 4, query: "my dir/a b" });
  });
  it("cursor in the middle replaces to the end of the word", () => {
    expect(findTrigger("x @src/ab tail", 8)).toMatchObject({ start: 2, end: 9, query: "src/a" });
  });
});

describe("menu state", () => {
  const t = { kind: "mention" as const, start: 0, end: 2, query: "s" };
  it("opens only with items; wraps selection", () => {
    expect(openMenu(t, [])).toBeUndefined();
    const m = openMenu(t, items("a", "b", "c"))!;
    expect(moveSelection(m, -1).index).toBe(2);
    expect(moveSelection(moveSelection(m, 1), 1).index).toBe(2);
    expect(moveSelection(moveSelection(moveSelection(m, 1), 1), 1).index).toBe(0);
  });
  it("applySelection replaces the token and adds a space for files", () => {
    const m = { trigger: { kind: "mention" as const, start: 5, end: 11, query: "src/a" }, items: items("src/a.ts"), index: 0 };
    expect(applySelection("look @src/a rest", m)).toEqual({ line: "look @src/a.ts rest", cursor: 5 + "@src/a.ts ".length });
  });
  it("directories keep the cursor on the slash for drilling down (no space)", () => {
    const m = { trigger: { kind: "mention" as const, start: 0, end: 4, query: "src" }, items: [{ label: "src/", insertText: "@src/", kind: "dir" }], index: 0 };
    expect(applySelection("@src", m)).toEqual({ line: "@src/", cursor: 5 });
  });
  it("quoted dir reopens inside the quote", () => {
    const m = { trigger: { kind: "mention" as const, start: 0, end: 2, query: "m" }, items: [{ label: "my dir/", insertText: '@"my dir/"', kind: "dir" }], index: 0 };
    expect(applySelection("@m", m).line).toBe('@"my dir/');
  });
  it("commands get a trailing space", () => {
    const m = { trigger: { kind: "command" as const, start: 0, end: 3, query: "mo" }, items: [{ label: "/mode", insertText: "/mode ", kind: "builtin" }], index: 0 };
    expect(applySelection("/mo", m)).toEqual({ line: "/mode ", cursor: 6 });
  });
  it("alreadyAccepted lets Enter submit", () => {
    const m = { trigger: { kind: "command" as const, start: 0, end: 5, query: "mode" }, items: [{ label: "/mode", insertText: "/mode ", kind: "builtin" }], index: 0 };
    expect(alreadyAccepted("/mode", m)).toBe(true);
    expect(alreadyAccepted("/mo", { ...m, trigger: { ...m.trigger, end: 3 } })).toBe(false);
  });
});

describe("renderMenu", () => {
  it("windows long lists, marks selection, fits width", () => {
    const many = items(...Array.from({ length: 30 }, (_, i) => `file${i}.ts`));
    let m = openMenu({ kind: "mention", start: 0, end: 1, query: "" }, many)!;
    m = { ...m, index: 15 };
    const rows = renderMenu(m, 60).map(strip);
    expect(rows).toHaveLength(MENU_ROWS + 1);
    expect(rows.some((r) => r.startsWith("> file15.ts"))).toBe(true);
    expect(rows.every((r) => r.length <= 80)).toBe(true);
    expect(rows[rows.length - 1]).toMatch(/16\/30/);
  });
  it("shows details dimly", () => {
    const m = openMenu({ kind: "command", start: 0, end: 1, query: "" }, [{ label: "/mode", insertText: "/mode ", detail: "Permission mode", kind: "builtin" }])!;
    expect(strip(renderMenu(m, 80)[0])).toContain("Permission mode");
  });
});
