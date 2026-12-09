import { describe, expect, it } from "vitest";
import { cycleModeSafe, formatPermission, formatPlanReview, isAllowAllConfirmed, modePrompt, parseModeArg, parsePermissionInput, parsePlanChoice } from "./prompt.js";

describe("cli mode helpers", () => {
  it("parseModeArg: names, prefixes, cycle, invalid", () => {
    expect(parseModeArg(undefined)).toBe("cycle");
    expect(parseModeArg("  ")).toBe("cycle");
    expect(parseModeArg("manual")).toBe("manual");
    expect(parseModeArg("auto-edit")).toBe("auto-edit");
    expect(parseModeArg("autoedit")).toBe("auto-edit");
    expect(parseModeArg("auto")).toBe("auto-edit");
    expect(parseModeArg("ALL")).toBe("allow-all");
    expect(parseModeArg("pl")).toBe("plan");
    expect(parseModeArg("x")).toBeUndefined();
  });
  it("Shift+Tab cycle skips allow-all", () => {
    expect(cycleModeSafe("manual")).toBe("auto-edit");
    expect(cycleModeSafe("auto-edit")).toBe("plan");
    expect(cycleModeSafe("plan")).toBe("manual");
    expect(cycleModeSafe("allow-all")).toBe("plan");
  });
  it("prompt shows the mode; allow-all needs exactly YES", () => {
    expect(modePrompt("auto-edit")).toContain("[auto-edit]");
    expect(modePrompt("plan", "")).toMatch(/\[plan\].*> $/);
    expect(isAllowAllConfirmed("YES")).toBe(true);
    expect(isAllowAllConfirmed(" YES ")).toBe(true);
    expect(isAllowAllConfirmed("yes")).toBe(false);
    expect(isAllowAllConfirmed(null)).toBe(false);
  });
  it("plan review choices", () => {
    expect(formatPlanReview("# P")).toMatch(/1\. .*auto-edit[\s\S]*2\. [\s\S]*3\. [\s\S]*4\. /);
    expect(parsePlanChoice("1")).toEqual({ kind: "decision", decision: "approve-auto-edit" });
    expect(parsePlanChoice("2")).toEqual({ kind: "decision", decision: "approve-manual" });
    expect(parsePlanChoice("3")).toEqual({ kind: "revise" });
    expect(parsePlanChoice("4")).toEqual({ kind: "decision", decision: "reject" });
    expect(parsePlanChoice("9")).toEqual({ kind: "invalid" });
    expect(parsePlanChoice("")).toEqual({ kind: "invalid" });
  });
  it("permission prompt offers (p)refix for shell commands and parses it", () => {
    const text = formatPermission({ name: "bash", risk: "write" }, { command: "git diff" }, false, { prefix: "git diff" });
    expect(text).toContain('(p)refix "git diff" always');
    expect(text).not.toContain("(a)lways");
    expect(parsePermissionInput("p", { prefix: true })).toBe("allow-prefix");
    expect(parsePermissionInput("a", { prefix: true })).toBe("deny");
    expect(parsePermissionInput("p")).toBe("deny");
    expect(parsePermissionInput("a")).toBe("allow-always");
  });
});
