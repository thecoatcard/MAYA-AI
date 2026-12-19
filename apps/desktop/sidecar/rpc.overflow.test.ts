import { describe, it, expect } from "vitest";
import { Agent, Permissions, ToolRegistry, buildSystemPromptBounded, MAX_SYSTEM_INSTRUCTION_CHARS, modeNote, type ModelProvider } from "@coatcard/core";
import { Rpc, type Deps } from "./rpc.js";

const until = async (f: () => boolean) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > 3000) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 5)); } };

describe("sidecar notice emission on system prompt overflow", () => {
  it("emits a warn notice event once per dropped set via Rpc", async () => {
    const events: any[] = [];
    const big = "# COATCARD.md\n\n" + "Rule: check everything.\n\n".repeat(400);
    const model: ModelProvider = { generate: async () => ({ role: "model", parts: [{ type: "text", text: "ok" }] }) };
    const deps: Deps = {
      makeAgent: (h) => {
        let lastDroppedKey = "";
        return new Agent({
          model,
          tools: new ToolRegistry([]),
          permissions: new Permissions(h.ask as any),
          get system() {
            const { system, dropped } = buildSystemPromptBounded({ cwd: h.cwd, modeNote: modeNote("auto-edit"), dynamic: [big] }, MAX_SYSTEM_INSTRUCTION_CHARS);
            const key = dropped.join("|");
            if (dropped.length > 0 && key !== lastDroppedKey) {
              lastDroppedKey = key;
              h.onNotice?.(`System prompt exceeded limit; dropped/truncated: ${dropped.join(", ")}`);
            }
            return system;
          },
          compaction: false,
          ctx: { cwd: h.cwd },
          onText: h.onText,
        });
      },
      startVoice: async () => ({ sendAudio() {}, sendText() {}, close: async () => {} }),
    };
    const rpc = new Rpc(deps, (event, data) => events.push({ event, data }));
    await rpc.handle({ method: "chat.send", params: { text: "turn 1" } });
    await until(() => events.filter((e) => e.event === "chat.done").length === 1);
    await rpc.handle({ method: "chat.send", params: { text: "turn 2" } });
    await until(() => events.filter((e) => e.event === "chat.done").length === 2);

    const notices = events.filter((e) => e.event === "notice");
    expect(notices.length).toBe(1);
    expect(notices[0].data).toMatchObject({ level: "warn" });
    expect(notices[0].data.message).toContain("System prompt exceeded limit");
  });
});
