import { describe, it, expect } from "vitest";
import { Rpc, type Deps } from "./rpc.js";
import { agentStepEvent } from "./agentSteps.js";

const until = async (f: () => boolean) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > 3000) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 5)); } };

describe("agentStepEvent", () => {
  it("maps a child step to a redacted, bounded event", () => {
    const e = agentStepEvent({ agent: "reviewer", tool: "read_file", args: { path: "src/a.ts" }, status: "run" }, { turnId: "t1" }, 42);
    expect(e).toEqual({ turnId: "t1", agent: "reviewer", tool: "read_file", status: "run", detail: "src/a.ts", at: 42 });
  });
  it("redacts key-shaped details, keeps taskId scope, and never carries file contents", () => {
    const e = agentStepEvent({ agent: "x", tool: "bash", args: { command: "curl -H AIzaSyABCDEFGHIJKLMNOPQRSTUVWXYZ0123456 https://x" }, status: "denied" }, { taskId: "k9" }, 1);
    expect(e.taskId).toBe("k9");
    expect(e.turnId).toBeUndefined();
    expect(e.status).toBe("denied");
    expect(JSON.stringify(e)).not.toContain("AIzaSyABCDEFGHIJKLMNOPQRSTUVWXYZ0123456");
    expect(agentStepEvent({ agent: "x", tool: "t", args: undefined, status: "error" }, {}).detail).toBeUndefined();
  });
});

describe("agent.step event", () => {
  it("is emitted under the running chat turn when a child agent steps", async () => {
    const events: any[] = [];
    const deps: Deps = {
      makeAgent: (h) => ({
        send: async () => {
          h.onToolStart("spawn_agent", { task: "review" }, "c1");
          h.onAgentStep?.({ agent: "reviewer", tool: "read_file", args: { path: "a.ts" }, status: "run" });
          h.onAgentStep?.({ agent: "reviewer", tool: "write_file", args: { path: "b.ts" }, status: "denied" });
          h.onToolEnd("spawn_agent", { task: "review" }, { ok: true, ms: 5 }, "c1");
          return "done";
        },
      }),
      startVoice: async () => { throw new Error("no"); },
    };
    const rpc = new Rpc(deps, (event, data) => events.push({ event, data }));
    await rpc.handle({ id: 1, method: "chat.send", params: { text: "use the reviewer agent" } });
    await until(() => events.some((e) => e.event === "chat.done"));
    const turnId = events.find((e) => e.event === "turn.start").data.turnId;
    const steps = events.filter((e) => e.event === "agent.step").map((e) => e.data);
    expect(steps).toHaveLength(2);
    expect(steps[0]).toMatchObject({ turnId, agent: "reviewer", tool: "read_file", status: "run", detail: "a.ts" });
    expect(steps[1]).toMatchObject({ turnId, tool: "write_file", status: "denied" });
    // children arrive after their parent spawn_agent step started and before the turn ended
    const idx = (name: string) => events.findIndex((e) => e.event === name);
    expect(idx("agent.step")).toBeGreaterThan(idx("step"));
    expect(idx("agent.step")).toBeLessThan(idx("turn.end"));
  });
});
