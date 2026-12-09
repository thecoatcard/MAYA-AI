import { describe, expect, it } from "vitest";
import { autoGrowHeight, createScrollLockCounter, isTabbable, rovingIndex, rovingTabStop, trapTarget, typeaheadBuffer, typeaheadMatch } from "./logic.js";

describe("rovingIndex (tabs, segmented, menus)", () => {
  const base = { count: 4, orientation: "horizontal" as const };
  it("moves with arrows, wraps by default", () => {
    expect(rovingIndex({ ...base, current: 0, key: "ArrowRight" })).toBe(1);
    expect(rovingIndex({ ...base, current: 3, key: "ArrowRight" })).toBe(0);
    expect(rovingIndex({ ...base, current: 0, key: "ArrowLeft" })).toBe(3);
  });
  it("stops at the ends when loop is false", () => {
    expect(rovingIndex({ ...base, current: 3, key: "ArrowRight", loop: false })).toBeNull();
    expect(rovingIndex({ ...base, current: 0, key: "ArrowLeft", loop: false })).toBeNull();
  });
  it("Home and End go to the first and last enabled", () => {
    const disabled = [true, false, false, true];
    expect(rovingIndex({ ...base, current: 2, key: "Home", disabled })).toBe(1);
    expect(rovingIndex({ ...base, current: 1, key: "End", disabled })).toBe(2);
  });
  it("skips disabled items and returns null when none is enabled", () => {
    expect(rovingIndex({ ...base, current: 0, key: "ArrowRight", disabled: [false, true, true, false] })).toBe(3);
    expect(rovingIndex({ ...base, current: 0, key: "ArrowRight", disabled: [true, true, true, true] })).toBeNull();
    expect(rovingIndex({ ...base, current: 0, key: "Home", disabled: [true, true, true, true] })).toBeNull();
  });
  it("respects the orientation: vertical lists use Up and Down only", () => {
    expect(rovingIndex({ count: 3, current: 0, key: "ArrowDown", orientation: "vertical" })).toBe(1);
    expect(rovingIndex({ count: 3, current: 0, key: "ArrowRight", orientation: "vertical" })).toBeNull();
    expect(rovingIndex({ count: 3, current: 0, key: "ArrowDown", orientation: "horizontal" })).toBeNull();
    expect(rovingIndex({ count: 3, current: 0, key: "ArrowRight", orientation: "both" })).toBe(1);
    expect(rovingIndex({ count: 3, current: 1, key: "ArrowUp", orientation: "both" })).toBe(0);
  });
  it("swaps left and right in rtl", () => {
    expect(rovingIndex({ ...base, current: 1, key: "ArrowLeft", rtl: true })).toBe(2);
  });
  it("ArrowUp with nothing current goes to the last item; ArrowDown to the first", () => {
    expect(rovingIndex({ count: 3, current: -1, key: "ArrowUp", orientation: "vertical" })).toBe(2);
    expect(rovingIndex({ count: 3, current: -1, key: "ArrowDown", orientation: "vertical" })).toBe(0);
  });
  it("ignores other keys and empty lists", () => {
    expect(rovingIndex({ ...base, current: 0, key: "a" })).toBeNull();
    expect(rovingIndex({ count: 0, current: -1, key: "ArrowRight" })).toBeNull();
  });
  it("rovingTabStop picks the selected enabled item, else the first enabled", () => {
    expect(rovingTabStop(3, 1)).toBe(1);
    expect(rovingTabStop(3, 1, [false, true, false])).toBe(0);
    expect(rovingTabStop(3, -1, [true, false, false])).toBe(1);
    expect(rovingTabStop(2, 5)).toBe(0);
    expect(rovingTabStop(2, 0, [true, true])).toBe(-1);
  });
});

describe("typeahead", () => {
  it("builds a buffer within the timeout and restarts after it", () => {
    let s = { buffer: "", at: 0 };
    s = typeaheadBuffer(s, "r", 1000); expect(s.buffer).toBe("r");
    s = typeaheadBuffer(s, "e", 1300); expect(s.buffer).toBe("re");
    s = typeaheadBuffer(s, "x", 2500); expect(s.buffer).toBe("x");
  });
  it("ignores non-printable keys and a leading space", () => {
    const s = { buffer: "", at: 0 };
    expect(typeaheadBuffer(s, "ArrowDown", 10)).toBe(s);
    expect(typeaheadBuffer(s, " ", 10)).toBe(s);
    expect(typeaheadBuffer({ buffer: "a", at: 5 }, " ", 10).buffer).toBe("a ");
  });
  const labels = ["New file", "Rename", "Copy", "Show hidden", "Sort by name", "Delete"];
  it("finds the next label after the current one and wraps", () => {
    expect(typeaheadMatch(labels, undefined, 0, "s")).toBe(3);
    expect(typeaheadMatch(labels, undefined, 3, "s")).toBe(4);
    expect(typeaheadMatch(labels, undefined, 4, "s")).toBe(3);
    expect(typeaheadMatch(labels, undefined, 0, "d")).toBe(5);
  });
  it("refines on a longer buffer without leaving the current match", () => {
    expect(typeaheadMatch(labels, undefined, 3, "so")).toBe(4);
    expect(typeaheadMatch(labels, undefined, 3, "sh")).toBe(3);
    expect(typeaheadMatch(labels, undefined, 3, "zz")).toBe(-1);
  });
  it("cycles on a repeated letter and skips disabled items", () => {
    expect(typeaheadMatch(labels, undefined, 3, "ss")).toBe(4);
    expect(typeaheadMatch(labels, [false, false, false, true, false, false], 0, "s")).toBe(4);
    expect(typeaheadMatch([], undefined, -1, "a")).toBe(-1);
    expect(typeaheadMatch(labels, undefined, 0, "")).toBe(-1);
  });
});

describe("trapTarget (focus trap)", () => {
  it("wraps Tab from the last to the first and Shift+Tab from the first to the last", () => {
    expect(trapTarget(3, 2, false)).toBe(0);
    expect(trapTarget(3, 0, true)).toBe(2);
  });
  it("lets the browser move focus inside the trap", () => {
    expect(trapTarget(3, 1, false)).toBeNull();
    expect(trapTarget(3, 1, true)).toBeNull();
  });
  it("pulls focus in when it is outside, and focuses the container when nothing is focusable", () => {
    expect(trapTarget(3, -1, false)).toBe(0);
    expect(trapTarget(3, -1, true)).toBe(2);
    expect(trapTarget(0, -1, false)).toBe(-1);
  });
  it("a single focusable keeps focus on itself", () => {
    expect(trapTarget(1, 0, false)).toBe(0);
    expect(trapTarget(1, 0, true)).toBe(0);
  });
});

describe("scroll lock counter", () => {
  it("locks on the first acquire and unlocks on the last release (nested dialogs)", () => {
    const c = createScrollLockCounter();
    expect(c.acquire()).toBe(true);
    expect(c.acquire()).toBe(false);
    expect(c.release()).toBe(false);
    expect(c.release()).toBe(true);
    expect(c.release()).toBe(true); // never negative
    expect(c.count()).toBe(0);
  });
});

describe("isTabbable and autoGrowHeight", () => {
  it("excludes negative tabindex, disabled, hidden, inert and invisible elements; aria-disabled stays tabbable", () => {
    expect(isTabbable({ tabIndex: 0 })).toBe(true);
    expect(isTabbable({ tabIndex: -1 })).toBe(false);
    expect(isTabbable({ tabIndex: 0, disabled: true })).toBe(false);
    expect(isTabbable({ tabIndex: 0, hidden: true })).toBe(false);
    expect(isTabbable({ tabIndex: 0, inert: true })).toBe(false);
    expect(isTabbable({ tabIndex: 0, visible: false })).toBe(false);
    expect(isTabbable({ tabIndex: 0, ariaDisabled: true })).toBe(true);
  });
  it("grows between min and max rows and flags overflow", () => {
    expect(autoGrowHeight(20, 20, 16, 2, 5)).toEqual({ height: 56, overflowing: false });
    expect(autoGrowHeight(90, 20, 16, 2, 5)).toEqual({ height: 90, overflowing: false });
    expect(autoGrowHeight(400, 20, 16, 2, 5)).toEqual({ height: 116, overflowing: true });
    expect(autoGrowHeight(400, 20, 16, 4, 2).height).toBe(96); // max below min: min wins
  });
});
