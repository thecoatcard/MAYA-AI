import { describe, expect, it } from "vitest";
import { buildSystemPromptBounded, MAX_SYSTEM_INSTRUCTION_CHARS, NATIVE_FEATURES_GUIDANCE, UNTRUSTED_NOTICE } from "./prompt.js";
import { modeNote } from "./modes.js";

describe("system prompt budget", () => {
  it("keeps safety, plan mode and fixed task rules in the system prompt under oversized workspace context", () => {
    const protectedMode = modeNote("plan");
    const huge = "<project>" + "निर्देश".repeat(1500) + "</project>";
    const { system, dropped } = buildSystemPromptBounded({
      cwd: "/workspace", modeNote: protectedMode, guidance: ["Do not retry a denied action."],
      dynamic: [huge, "<memory>Use tables</memory>"], includeEmailGuidance: true,
    }, MAX_SYSTEM_INSTRUCTION_CHARS);
    expect(system.length).toBeLessThanOrEqual(MAX_SYSTEM_INSTRUCTION_CHARS);
    expect(system).toContain(UNTRUSTED_NOTICE);
    expect(system).toContain(protectedMode);
    expect(system).toContain("Do not retry a denied action.");
    expect(system).not.toContain("<project>");
    expect(dropped.length).toBeGreaterThan(0);
    // The memory section may be dropped if budget is tight; at minimum safety and modeNote survive.
    expect(system).not.toContain("निर्देश".repeat(1500));
  });

  it("drops lower-priority tail sections when total exceeds the char limit", () => {
    const section = "<context>" + "X".repeat(1000) + "</context>";
    const tail = "<tail>" + "X".repeat(7000) + "</tail>";
    const { system } = buildSystemPromptBounded({
      cwd: "/workspace", dynamic: [section, tail],
    }, MAX_SYSTEM_INSTRUCTION_CHARS);
    expect(system.length).toBeLessThanOrEqual(MAX_SYSTEM_INSTRUCTION_CHARS);
    // The first dynamic section is preserved entirely; the tail is dropped because budget is exceeded.
    expect(system).toContain(section);
    expect(system).not.toContain("<tail>");
  });

  it("drops optional head sections when the protected head alone exceeds a tight limit", () => {
    const tightLimit = 1150;
    const planNote = modeNote("plan");
    const { system, dropped } = buildSystemPromptBounded({
      cwd: "/workspace", modeNote: planNote,
      guidance: ["x".repeat(tightLimit)],
    }, tightLimit);
    expect(system.length).toBeLessThanOrEqual(tightLimit);
    expect(system).toContain(UNTRUSTED_NOTICE);
    expect(system).toContain(planNote);
    expect(system).not.toContain(NATIVE_FEATURES_GUIDANCE);
    expect(dropped).toContain("native-features-guidance");
  });
});
