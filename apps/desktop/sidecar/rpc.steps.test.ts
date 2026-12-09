import { describe, it, expect } from "vitest";
import { Agent, Permissions, ToolRegistry, type Message, type ModelProvider, type Tool } from "@coatcard/core";
import { z } from "zod";
import { Rpc, type Deps } from "./rpc.js";
import { stepDetail } from "./turn.js";

const until = async (f: () => boolean) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > 3000) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 5)); } };
const tool = (name: string, risk: Tool["risk"], run: () => Promise<string>): Tool => ({ name, description: name, risk, schema: z.object({ path: z.string().optional(), content: z.string().optional() }), run });

function fakeModel(): ModelProvider {
  let n = 0;
  const replies: Message[] = [
    { role: "model", thoughts: "I should read, write and run.", usage: { inputTokens: 20, outputTokens: 8, thoughtTokens: 12 }, parts: [
      { type: "call", id: "c1", name: "read_file", args: { path: "a.txt" } },
      { type: "call", id: "c2", name: "write_file", args: { path: "b.txt", content: "SECRETBODY" } },
      { type: "call", id: "c3", name: "boom", args: { path: "AIzaSyABCDEFGHIJKLMNOPQRSTUVWXYZ0123456" } },
    ] },
    { role: "model", parts: [{ type: "text", text: "All done" }], usage: { outputTokens: 2 } },
  ];
  return {
    generate: async () => replies[n++],
    stream: async (_r, on) => {
      const r = replies[n++];
      if (r.thoughts) { on({ type: "thought", text: "I should read, " }); on({ type: "thought", text: "write and run." }); }
      for (const p of r.parts) if (p.type === "text") on({ type: "text", text: p.text });
      return r;
    },
  };
}

function setup(stream: boolean) {
  const events: any[] = [];
  const deps: Deps = {
    makeAgent: (h) => {
      const permissions = new Permissions(h.ask as any);
      const tools = new ToolRegistry([
        tool("read_file", "read", async () => "x"),
        tool("write_file", "write", async () => "written"),
        tool("boom", "read", async () => { throw new Error("kaboom"); }),
      ]);
      return new Agent({
        model: fakeModel(), tools, permissions, system: "", ctx: { cwd: "." }, compaction: false,
        ...(stream ? { onDelta: h.onDelta } : { onText: h.onText }),
        onTool: h.onTool, onToolStart: h.onToolStart, onToolEnd: h.onToolEnd, onThought: h.onThought, onUsage: h.onUsage, thinking: h.thinking,
      });
    },
    startVoice: async () => { throw new Error("no"); },
  };
  const rpc = new Rpc(deps, (event, data) => events.push({ event, data }));
  return { rpc, events };
}

for (const stream of [true, false]) {
  describe(`chat turn steps (${stream ? "streaming" : "non-streaming"})`, () => {
    it("emits turn.start, step (running -> done/denied/error), turn.end before chat.done", async () => {
      const s = setup(stream);
      await s.rpc.handle({ id: 1, method: "chat.send", params: { text: "go", thinking: true } });
      await until(() => s.events.some((e) => e.event === "permission.request"));
      const req = s.events.find((e) => e.event === "permission.request").data;
      await new Promise((r) => setTimeout(r, 30)); // permission wait must count toward the tool step
      await s.rpc.handle({ method: "permission.reply", params: { id: req.id, decision: "deny" } });
      await until(() => s.events.some((e) => e.event === "chat.done"));

      const names = s.events.map((e) => e.event);
      expect(names.at(-1)).toBe("chat.done");
      expect(names.at(-2)).toBe("turn.end");
      const start = s.events.find((e) => e.event === "turn.start").data;
      expect(start).toMatchObject({ turnId: expect.any(String), startedAt: expect.any(Number) });
      const id = start.turnId;

      const steps = s.events.filter((e) => e.event === "step").map((e) => e.data);
      expect(steps.every((x) => x.turnId === id)).toBe(true);
      const last = (sid: string) => steps.filter((x) => x.id === sid).at(-1);
      const history = (sid: string) => steps.filter((x) => x.id === sid).map((x) => x.status);
      const think = steps.find((x) => x.kind === "thinking");
      expect(think).toMatchObject({ title: "Thinking" });
      const thinkLast = last(think.id);
      expect(thinkLast).toMatchObject({ status: "done", detail: "I should read, write and run." });
      expect(thinkLast.endedAt).toBeGreaterThanOrEqual(thinkLast.startedAt);
      if (stream) expect(history(think.id)[0]).toBe("running");

      expect(history("c1")).toEqual(["running", "done"]);
      expect(last("c1")).toMatchObject({ kind: "tool", tool: "read_file", title: "read_file", detail: "a.txt" });
      expect(history("c2")).toEqual(["running", "denied"]);
      expect(last("c2").detail).toBe("b.txt"); // never file contents
      expect(last("c2").endedAt - last("c2").startedAt).toBeGreaterThanOrEqual(25);
      expect(history("c3")).toEqual(["running", "error"]);
      expect(JSON.stringify(steps)).not.toContain("SECRETBODY");
      expect(JSON.stringify(steps)).not.toContain("AIzaSyABCDEFGHIJKLMNOPQRSTUVWXYZ0123456");
      expect(steps.findIndex((x) => x.id === "c1")).toBeGreaterThan(steps.findIndex((x) => x.id === think.id));

      const end = s.events.find((e) => e.event === "turn.end").data;
      expect(end).toMatchObject({ turnId: id, steps: 4, turns: 2, outputTokens: 8 + 12 + 2 });
      expect(end.endedAt).toBeGreaterThanOrEqual(start.startedAt);
      expect(typeof end.tokensPerSec).toBe("number");

      for (const e of s.events.filter((e) => ["text", "tool", "text.delta"].includes(e.event))) expect(e.data.turnId).toBe(id);
      expect(s.events.filter((e) => e.event === "text").map((e) => e.data.text)).toContain("All done");
      const act = (await s.rpc.handle({ method: "activity.list" })).result as any[];
      expect(act.filter((a) => a.title.startsWith("read_file") && a.status === "done")).toHaveLength(1);
    });
  });
}

describe("voice steps + helpers", () => {
  it("maps onToolStatus to step events with turnId voice", async () => {
    const events: any[] = [];
    let vh: any;
    const rpc = new Rpc({ makeAgent: () => ({ send: async () => "" }), startVoice: async (h) => { vh = h; return { sendAudio() {}, sendText() {}, close() {} }; } }, (event, data) => events.push({ event, data }));
    await rpc.handle({ method: "voice.start" });
    vh.events.onToolStatus("echo", "run");
    vh.events.onToolStatus("echo", "done");
    vh.events.onToolStatus("rm", "denied");
    const steps = events.filter((e) => e.event === "step").map((e) => e.data);
    expect(steps.map((s) => [s.turnId, s.id, s.status])).toEqual([["voice", "echo-1", "running"], ["voice", "echo-1", "done"], ["voice", "rm-2", "denied"]]);
    expect(events.some((e) => e.event === "turn.start" || e.event === "turn.end")).toBe(false);
  });
  it("stepDetail picks the primary arg, caps at 200 and never shows bulk content", () => {
    expect(stepDetail({ command: "x".repeat(500) })).toHaveLength(200);
    expect(stepDetail({ content: "BODY", other: 1 })).toBe("content=[4 chars] other=1");
  });
});
