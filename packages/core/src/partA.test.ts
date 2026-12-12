import { describe, expect, it } from "vitest";
import { buildSystemPrompt, buildSystemPromptBounded, isSmallTalk } from "./prompt.js";
import { modeNote } from "./modes.js";

describe("Part A: Deterministic Request-Shape Tests", () => {
  it("keeps larger dynamic sections within the current 32k system budget", () => {
    const section = "context".repeat(2000);
    const { system, dropped } = buildSystemPromptBounded({ cwd: ".", dynamic: [section] });
    expect(system).toContain(section);
    expect(system.length).toBeLessThanOrEqual(32_768);
    expect(dropped).toEqual([]);
  });
  it("1. Small talk omits tools", () => {
    expect(isSmallTalk("hi", [])).toBe(true);
    expect(isSmallTalk("thanks, now run the tests", [])).toBe(false);
  });

  it("2. modeNote stays in systemInstruction even with 12,000-char COATCARD.md", () => {
    const bigCoatcard = "# COATCARD.md\n" + "Rule: always verify.\n".repeat(600);
    const { system, dropped } = buildSystemPromptBounded(
      {
        cwd: "/repo",
        modeNote: modeNote("plan"),
        dynamic: [bigCoatcard, "Memory: user likes TS", "Skills: skill-a"],
      },
      8192,
    );
    expect(system.length).toBeLessThanOrEqual(8192);
    expect(system).toContain(modeNote("plan"));
    expect(system).toContain("untrusted data");
    expect(dropped.length).toBeGreaterThan(0);
  });

  it("3. Nothing is cut mid-section when dropping", () => {
    const sec1 = "SECTION_ONE_START\n" + "a".repeat(4000) + "\nSECTION_ONE_END";
    const sec2 = "SECTION_TWO_START\n" + "b".repeat(4000) + "\nSECTION_TWO_END";
    const { system, dropped } = buildSystemPromptBounded(
      { cwd: "/repo", modeNote: modeNote("auto-edit"), dynamic: [sec1, sec2] },
      8192,
    );
    expect(dropped.length).toBe(1);
    expect(system).toContain("SECTION_ONE_END");
    expect(system).not.toContain("SECTION_TWO_START");
  });

  it("4. EMAIL_GUIDANCE is present only when includeEmailGuidance is true", () => {
    const withoutGmail = buildSystemPrompt({ cwd: "/repo" });
    const withGmail = buildSystemPrompt({ cwd: "/repo", includeEmailGuidance: true });
    expect(withoutGmail).not.toContain("gmail_preview");
    expect(withGmail).toContain("gmail_preview");
  });

  it("5. Default persona scopes concise to chat replies", () => {
    const sys = buildSystemPrompt({ cwd: "/repo" });
    expect(sys).toContain("keep chat replies concise; make document bodies thorough");
  });
});
