import { describe, expect, it } from "vitest";
import {
  buildManagedSystemPrompt, buildSystemPrompt, MANAGED_SYSTEM_HEADROOM_CHARS,
  MAX_SYSTEM_INSTRUCTION_CHARS, UNTRUSTED_NOTICE,
} from "./prompt.js";

describe("managed gateway system prompt budget", () => {
  it("keeps permission rules and document guidance when workspace context is oversized", () => {
    const cwd = "C:/temp/fixture-workspace";
    const modeNote = "Plan mode: no edits without explicit approval.";
    const office = "For a Word or PDF artifact, load the matching local skill and reopen the actual file before claiming success.";
    const workspace = Array.from({ length: 600 }, (_, i) => `Fixture paragraph ${i}: unrelated context for budget regression testing.`).join("\n\n");
    const options = { cwd, modeNote, guidance: [office], dynamic: [workspace, "Optional local catalogue".repeat(200)] };
    expect(buildSystemPrompt(options).length).toBeGreaterThan(MAX_SYSTEM_INSTRUCTION_CHARS);
    const actual = buildManagedSystemPrompt(options);
    expect(actual.length).toBeLessThanOrEqual(MAX_SYSTEM_INSTRUCTION_CHARS - MANAGED_SYSTEM_HEADROOM_CHARS);
    expect((actual + " ".repeat(MANAGED_SYSTEM_HEADROOM_CHARS)).length).toBeLessThanOrEqual(MAX_SYSTEM_INSTRUCTION_CHARS);
    expect(actual).toContain(UNTRUSTED_NOTICE);
    expect(actual).toContain(modeNote);
    expect(actual).toContain(office);
    expect(actual).toContain(cwd);
    expect(actual).not.toContain("Fixture paragraph 599");
    expect(actual).not.toContain("Optional local catalogue");
  });

  it("does not trim a short workspace prompt or strip an ordinary mode note", () => {
    const options = { cwd: "/fixture", modeNote: "Manual approval is required.", dynamic: ["Short local context."] };
    expect(buildManagedSystemPrompt(options)).toBe(buildSystemPrompt(options));
  });
});
