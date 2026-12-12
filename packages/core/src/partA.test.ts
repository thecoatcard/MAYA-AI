import { describe, expect, it, vi } from "vitest";
import { buildSystemPromptBounded, MAX_SYSTEM_INSTRUCTION_CHARS, isSmallTalk } from "./prompt.js";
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
        return { parts: [{ type: "text" as const, text: "ok" }], finishReason: "STOP" as const };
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
});
