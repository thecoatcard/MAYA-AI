import { describe, expect, it, vi } from "vitest";
import {
  ASK_GUIDANCE,
  MAX_SYSTEM_INSTRUCTION_CHARS,
  NATIVE_FEATURES_GUIDANCE,
  RESPONSE_STYLE,
  UNTRUSTED_NOTICE,
  buildSystemPromptBounded,
  isSmallTalk,
} from "./prompt.js";
import { modeNote } from "./modes.js";
import { Agent } from "./agent.js";
import { ToolRegistry } from "./registry.js";
import { Permissions } from "./permissions.js";

describe("Part A: Deterministic Request-Shape Tests (PR a)", () => {
  it("1. Small talk omits tools", () => {
    expect(isSmallTalk("hi", [])).toBe(true);
    expect(isSmallTalk("thanks, now run the tests", [])).toBe(false);
  });

  it("2. 12,000-char COATCARD.md through real Agent keeps first part, keeps modeNote, and emits notice once per dropped set", async () => {
    const para = "Rule: always verify before claiming done.\n\n";
    let coatcard = "# COATCARD.md\n\n" + para.repeat(300);
    let extraDynamic: string | undefined = "Memory: user likes TS";
    let lastDroppedKey = "";
    const notices: string[] = [];
    const seenSystems: string[] = [];

    const model = {
      generate: vi.fn(async (req: { system?: string }) => {
        seenSystems.push(req.system ?? "");
        return { role: "model" as const, parts: [{ type: "text" as const, text: "ok" }], finishReason: "STOP" as const };
      }),
    };

    const agent = new Agent({
      model,
      tools: new ToolRegistry([]),
      permissions: new Permissions(async () => "allow"),
      get system() {
        const { system, dropped } = buildSystemPromptBounded(
          { cwd: "/repo", modeNote: modeNote("plan"), dynamic: [coatcard, extraDynamic] },
          MAX_SYSTEM_INSTRUCTION_CHARS,
        );
        const key = dropped.join("|");
        if (dropped.length > 0 && key !== lastDroppedKey) {
          lastDroppedKey = key;
          notices.push(key);
        }
        return system;
      },
      ctx: { cwd: "/repo" },
    });

    await agent.send("first turn");
    await agent.send("second turn with same dropped set");
    expect(notices.length).toBe(1);

    // Change dropped set -> emits again
    extraDynamic = "Skills: skill-a";
    coatcard = "# COATCARD.md\n\n" + "Different rule.\n\n".repeat(400);
    await agent.send("third turn with changed dropped set");
    expect(notices.length).toBe(2);

    for (const sys of seenSystems) {
      expect(sys.length).toBeLessThanOrEqual(MAX_SYSTEM_INSTRUCTION_CHARS);
      expect(sys).toContain("# COATCARD.md");
      expect(sys).toContain("[Truncated at paragraph boundary");
      expect(sys).toContain(modeNote("plan"));
      expect(sys).toContain("untrusted data");
    }
  });

  it("3. Head-exceeds-limit drops optional head sections, never cuts UNTRUSTED_NOTICE or modeNote, and emits notice + model note", async () => {
    const tightLimit = 1150;
    const planNote = modeNote("plan");
    let lastDroppedKey = "";
    const notices: string[] = [];
    const seenSystems: string[] = [];

    const model = {
      generate: vi.fn(async (req: { system?: string }) => {
        seenSystems.push(req.system ?? "");
        return { role: "model" as const, parts: [{ type: "text" as const, text: "ok" }], finishReason: "STOP" as const };
      }),
    };

    const agent = new Agent({
      model,
      tools: new ToolRegistry([]),
      permissions: new Permissions(async () => "allow"),
      get system() {
        const { system, dropped } = buildSystemPromptBounded(
          {
            cwd: "/repo",
            modeNote: planNote,
            toolNames: ["gmail_send"],
            guidance: ["Custom guidance rule"],
            dynamic: ["Memory: user likes TS"],
          },
          tightLimit,
        );
        const key = dropped.join("|");
        if (dropped.length > 0 && key !== lastDroppedKey) {
          lastDroppedKey = key;
          notices.push(key);
        }
        return system;
      },
      ctx: { cwd: "/repo" },
    });

    await agent.send("first turn");
    await agent.send("second turn");
    expect(notices.length).toBe(1);
    expect(notices[0]).toContain("Memory: user likes TS");
    expect(notices[0]).toContain("native-features-guidance");
    expect(notices[0]).toContain("response-style");
    expect(notices[0]).toContain("ask-guidance");

    for (const sys of seenSystems) {
      expect(sys.length).toBeLessThanOrEqual(tightLimit);
      expect(sys).toContain(UNTRUSTED_NOTICE);
      expect(sys).toContain(planNote);
      expect(sys).toContain("Working directory: /repo");
      expect(sys).not.toContain(NATIVE_FEATURES_GUIDANCE);
      expect(sys).not.toContain(RESPONSE_STYLE);
      expect(sys).not.toContain(ASK_GUIDANCE);
      expect(sys).toContain("[Note:");
      expect(sys).toContain("safety and mode rules kept.]");
    }
  });

  it("4. Oversized guidance in head is truncated to fit MAX_SYSTEM_INSTRUCTION_CHARS while keeping UNTRUSTED_NOTICE and modeNote", () => {
    const planNote = modeNote("plan");
    const hugeGuidance = "# Custom Guidance\n\n" + "Guidance rule paragraph.\n\n".repeat(400);
    const { system, dropped } = buildSystemPromptBounded(
      {
        cwd: "/repo",
        modeNote: planNote,
        guidance: [hugeGuidance],
      },
      MAX_SYSTEM_INSTRUCTION_CHARS,
    );

    expect(system.length).toBeLessThanOrEqual(MAX_SYSTEM_INSTRUCTION_CHARS);
    expect(system).toContain(UNTRUSTED_NOTICE);
    expect(system).toContain(planNote);
    expect(system).toContain("# Custom Guidance");
    expect(system).toContain("[Truncated to fit limit.]");
    expect(system).toContain("[Note: omitted/truncated head section(s)");
    expect(system).toContain("safety and mode rules kept.]");
    expect(dropped).toContain("native-features-guidance");
    expect(dropped).toContain("response-style");
    expect(dropped).toContain("ask-guidance");
    expect(dropped).toContain("guidance(truncated)");
  });
});
