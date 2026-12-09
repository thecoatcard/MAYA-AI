import { describe, expect, it } from "vitest";
import { ariaSort, badgeText, bannerRole, bannerToneAttr, buttonState, dialogRole, fieldAria, fieldIds, guardClick, joinIds, nextSort, parseCssTime, tabIds, toastRole, tooltipDelay } from "./state.js";
import { cx, mergeRefs } from "./cx.js";

describe("buttonState", () => {
  it("derives classes for variant, size and flags", () => {
    const s = buttonState({ variant: "primary", size: "sm", full: true, className: "x" });
    expect(s.className).toBe("ui-btn ui-btn--primary ui-btn--sm ui-btn--full x");
    expect(s.ariaDisabled).toBeUndefined();
    expect(s.blocked).toBe(false);
  });
  it("defaults to secondary md", () => { expect(buttonState({}).className).toBe("ui-btn ui-btn--secondary ui-btn--md"); });
  it("disabled and loading are aria-disabled (still focusable), loading also aria-busy", () => {
    const d = buttonState({ disabled: true });
    expect(d).toMatchObject({ ariaDisabled: true, ariaBusy: undefined, blocked: true });
    expect(d.className).toContain("is-disabled");
    const l = buttonState({ loading: true });
    expect(l).toMatchObject({ ariaDisabled: true, ariaBusy: true, blocked: true });
    expect(l.className).toContain("is-loading");
    expect(l.className).not.toContain("is-disabled");
  });
  it("icon buttons expose the pressed state", () => {
    const s = buttonState({ iconOnly: true, pressed: true });
    expect(s.className).toContain("ui-btn--icon");
    expect(s.className).toContain("is-pressed");
    expect(s.ariaPressed).toBe(true);
    expect(buttonState({ iconOnly: true }).ariaPressed).toBeUndefined();
    expect(buttonState({ success: true }).className).toContain("is-success");
  });
  it("guardClick swallows clicks while blocked", () => {
    let n = 0, prevented = 0;
    const e = { preventDefault: () => { prevented++; } };
    guardClick(true, () => { n++; })(e);
    expect(n).toBe(0); expect(prevented).toBe(1);
    guardClick(false, () => { n++; })(e);
    expect(n).toBe(1);
    expect(() => guardClick(false)(e)).not.toThrow();
  });
});

describe("field aria", () => {
  const ids = fieldIds("f1");
  it("builds ids", () => { expect(ids).toEqual({ control: "f1", hint: "f1-hint", error: "f1-error" }); });
  it("describedby lists only what is rendered, invalid follows the error", () => {
    expect(fieldAria({ ids })).toEqual({ id: "f1", "aria-describedby": undefined, "aria-invalid": undefined, "aria-required": undefined });
    expect(fieldAria({ ids, hasHint: true })["aria-describedby"]).toBe("f1-hint");
    const e = fieldAria({ ids, hasHint: true, error: "Bad", required: true });
    expect(e["aria-describedby"]).toBe("f1-hint f1-error");
    expect(e["aria-invalid"]).toBe(true);
    expect(e["aria-required"]).toBe(true);
    expect(fieldAria({ ids, error: "Bad" })["aria-describedby"]).toBe("f1-error");
    expect(fieldAria({ ids, invalid: true })["aria-invalid"]).toBe(true);
  });
  it("joinIds drops empties and duplicates", () => {
    expect(joinIds("a", undefined, false, "b", "a")).toBe("a b");
    expect(joinIds(undefined, false)).toBeUndefined();
  });
});

describe("tabs, sort, roles", () => {
  it("tab ids pair a tab with its panel", () => { expect(tabIds("t1", "one")).toEqual({ tab: "t1-tab-one", panel: "t1-panel-one" }); });
  it("aria-sort and the asc, desc, none cycle", () => {
    expect(ariaSort(false, "asc")).toBe("none");
    expect(ariaSort(true, "asc")).toBe("ascending");
    expect(ariaSort(true, "desc")).toBe("descending");
    expect(ariaSort(true, "none")).toBe("none");
    expect(nextSort(false, "none")).toBe("asc");
    expect(nextSort(true, "asc")).toBe("desc");
    expect(nextSort(true, "desc")).toBe("none");
    expect(nextSort(true, "none")).toBe("asc");
  });
  it("banner, toast and dialog roles", () => {
    expect(bannerRole("info")).toBe("status"); expect(bannerRole("success")).toBe("status");
    expect(bannerRole("warn")).toBe("alert"); expect(bannerRole("error")).toBe("alert");
    expect(bannerToneAttr("success")).toBe("ok"); expect(bannerToneAttr("error")).toBe("bad"); expect(bannerToneAttr("warn")).toBe("warn");
    expect(toastRole("error")).toBe("alert"); expect(toastRole("ok")).toBe("status");
    expect(dialogRole(true)).toBe("alertdialog"); expect(dialogRole(false)).toBe("dialog");
  });
});

describe("misc", () => {
  it("badgeText caps and clamps", () => { expect(badgeText(5)).toBe("5"); expect(badgeText(150)).toBe("99+"); expect(badgeText(-3)).toBe("0"); expect(badgeText(2.9)).toBe("2"); expect(badgeText(7, 5)).toBe("5+"); });
  it("tooltipDelay: instant right after another closed, else per trigger", () => {
    expect(tooltipDelay("hover", 100, 400)).toBe(0);
    expect(tooltipDelay("hover", 5000, 400)).toBe(400);
    expect(tooltipDelay("focus", 5000, 400)).toBe(150);
    expect(tooltipDelay("focus", Infinity, 400)).toBe(150);
  });
  it("parseCssTime reads ms and s tokens, falls back otherwise", () => {
    expect(parseCssTime("400ms", 1)).toBe(400); expect(parseCssTime(" .4s ", 1)).toBe(400); expect(parseCssTime("1.5s", 1)).toBe(1500);
    expect(parseCssTime("", 400)).toBe(400); expect(parseCssTime("soon", 400)).toBe(400);
  });
  it("cx joins truthy values; mergeRefs fills callback and object refs", () => {
    expect(cx("a", false, null, undefined, "", "b")).toBe("a b");
    const obj = { current: null as string | null }; let cb: string | null = null;
    mergeRefs<string>(obj, (n) => { cb = n; }, undefined)("x");
    expect(obj.current).toBe("x"); expect(cb).toBe("x");
  });
});
