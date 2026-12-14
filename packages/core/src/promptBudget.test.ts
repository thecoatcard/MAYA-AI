import { describe, expect, it } from "vitest";
import { buildSystemPrompt, EMAIL_GUIDANCE, MAX_SYSTEM_PROMPT_BYTES, NATIVE_FEATURES_GUIDANCE, UNTRUSTED_NOTICE } from "./prompt.js";
import { modeNote } from "./modes.js";

describe("system prompt budget", () => {
  it("keeps safety, plan mode and fixed task rules in the system prompt under oversized workspace context", () => {
    const protectedMode = modeNote("plan");
    const huge = "<project>" + "निर्देश".repeat(1500) + "</project>";
    const prompt = buildSystemPrompt({
      cwd: "/workspace", modeNote: protectedMode, required: ["Do not retry a denied action."],
      dynamic: [huge, "<memory>Use tables</memory>"],
    });
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(MAX_SYSTEM_PROMPT_BYTES);
    expect(prompt).toContain(UNTRUSTED_NOTICE);
    expect(prompt).toContain(protectedMode);
    expect(prompt).toContain("Do not retry a denied action.");
    expect(prompt).toContain(NATIVE_FEATURES_GUIDANCE);
    expect(prompt).toContain(EMAIL_GUIDANCE);
    expect(prompt).toContain("<memory>Use tables</memory>");
    expect(prompt).not.toContain("<project>");
    expect(prompt).toContain("Some optional context was omitted");
  });

  it("counts UTF-8 bytes, preserving a complete optional section rather than cutting mid-character or tag", () => {
    const section = "<context>" + "ह".repeat(700) + "</context>";
    const prompt = buildSystemPrompt({ cwd: "/workspace", dynamic: [section, "ह".repeat(2400)] });
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(MAX_SYSTEM_PROMPT_BYTES);
    expect(prompt).toContain(section);
    expect(prompt).not.toContain("ह".repeat(2400));
  });

  it("does not silently cut required rules when the protected prompt alone exceeds the limit", () => {
    expect(() => buildSystemPrompt({ cwd: "/workspace", required: ["x".repeat(MAX_SYSTEM_PROMPT_BYTES)] }))
      .toThrow("Required system instructions exceed the prompt limit.");
  });
});
