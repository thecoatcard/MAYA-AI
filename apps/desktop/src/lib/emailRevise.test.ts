import { describe, expect, it } from "vitest";
import { appendSuggestion, baselinePatch, buildFeedback, canRevise, createStaleGuard, DEFAULT_SCOPE, hasPatch, isHex, mergePatch, normalizeHex, normalizeScope, patchSummary, revisionLine, sendLabel } from "./emailRevise.js";

describe("emailRevise", () => {
  it("validates hex", () => {
    expect(isHex("#a1B2c3")).toBe(true);
    for (const b of ["#abc", "a1b2c3", "#a1b2c", "#gggggg", ""]) expect(isHex(b)).toBe(false);
    expect(normalizeHex("A1B2C3")).toBe("#a1b2c3");
    expect(normalizeHex("#12")).toBeNull();
  });
  it("merges patches", () => {
    let p = mergePatch({}, { theme: "emerald" });
    p = mergePatch(p, { format: "plain", accent: "#FF0000" });
    expect(p).toEqual({ theme: "emerald", format: "plain", accent: "#ff0000" });
    expect(mergePatch(p, { accent: undefined })).toEqual({ theme: "emerald", format: "plain" });
    expect(mergePatch(p, { accent: "nope" }).accent).toBeUndefined();
    expect(p.theme).toBe("emerald");
    expect(hasPatch({})).toBe(false);
    expect(hasPatch(p)).toBe(true);
  });
  it("summarises and labels", () => {
    expect(patchSummary({})).toBe("");
    expect(patchSummary({ theme: "emerald", accent: "#112233" })).toBe("theme Emerald, accent #112233");
    expect(sendLabel("Send email", {})).toBe("Send email");
    expect(sendLabel("Send email", { theme: "emerald" })).toBe("Send email · Emerald");
    expect(sendLabel("Save draft", { format: "plain" })).toBe("Save draft · Plain text");
  });
  it("reads baseline from args", () => {
    expect(baselinePatch({ format: "custom", theme: "x", accent: "AABBCC" })).toEqual({ format: "custom", accent: "#aabbcc" });
    expect(baselinePatch(null)).toEqual({});
  });
  it("appends suggestions", () => {
    expect(appendSuggestion("", "Make it shorter.")).toBe("Make it shorter.");
    expect(appendSuggestion("Friendlier", "Make it shorter.")).toBe("Friendlier. Make it shorter.");
    expect(appendSuggestion("Friendlier.", "Make it shorter.")).toBe("Friendlier. Make it shorter.");
    expect(appendSuggestion("Please make it shorter. ok", "Make it shorter.")).toBe("Please make it shorter. ok");
  });
  it("scope and feedback", () => {
    expect(DEFAULT_SCOPE).toBe("both");
    expect(normalizeScope("zzz")).toBe("both");
    expect(normalizeScope("design")).toBe("design");
    expect(buildFeedback("   ")).toBeNull();
    expect(buildFeedback(" hi ", "content")).toEqual({ text: "hi", scope: "content" });
    expect(buildFeedback("x".repeat(3000))!.text.length).toBe(2000);
    expect(canRevise("a", false)).toBe(true);
    expect(canRevise("a", true)).toBe(false);
    expect(canRevise("  ", false)).toBe(false);
    expect(revisionLine("Shorter")).toBe("Revision requested: Shorter — regenerating…");
    expect(revisionLine("x".repeat(300)).length).toBeLessThan(200);
  });
  it("stale guard keeps only the latest", () => {
    const g = createStaleGuard();
    const a = g.next(), b = g.next();
    expect(g.isCurrent(a)).toBe(false);
    expect(g.isCurrent(b)).toBe(true);
    g.invalidate();
    expect(g.isCurrent(b)).toBe(false);
  });
});
