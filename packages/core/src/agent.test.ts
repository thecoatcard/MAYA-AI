import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Agent, Permissions, ToolRegistry, type Message, type ModelProvider, type Tool } from "./index.js";

const echo: Tool = { name: "echo", description: "", risk: "write", schema: z.object({ s: z.string() }), run: async ({ s }) => `got ${s}` };

function fake(): ModelProvider {
  let n = 0;
  return {
    async generate({ messages }): Promise<Message> {
      if (n++ === 0) return { role: "model", parts: [{ type: "call", id: "1", name: "echo", args: { s: "hi" } }] };
      const last = messages.at(-1)!.parts[0] as any;
      return { role: "model", parts: [{ type: "text", text: `done:${last.output}` }] };
    },
  };
}
const mk = (allow: boolean) =>
  new Agent({ model: fake(), tools: new ToolRegistry([echo]), permissions: new Permissions(async () => (allow ? "allow" : "deny")), system: "", ctx: { cwd: "." } });

describe("agent loop", () => {
  it("runs a permitted tool and finishes", async () => expect(await mk(true).send("x")).toBe("done:got hi"));
  it("reports denial to the model", async () => expect(await mk(false).send("x")).toBe("done:User denied this action."));
  it("surfaces checkpoint failure but still runs the approved write", async () => {
    const warnings: string[] = [];
    let n = 0;
    const model: ModelProvider = { generate: async ({ messages }) => {
      if (n++ === 0) return { role: "model", parts: [{ type: "call", id: "w", name: "echo", args: { s: "write" } }] };
      const result = messages.at(-1)!.parts[0] as any;
      expect(result.output).toContain("got write");
      expect(result.output).toContain("no undo is available");
      return { role: "model", parts: [{ type: "text", text: "done" }] };
    } };
    const write: Tool = { ...echo, touches: () => ["file.txt"] };
    const a = new Agent({ model, tools: new ToolRegistry([write]), permissions: new Permissions(async () => "allow"), system: "", ctx: { cwd: ".", checkpoint: async () => { throw Error("disk failed"); } }, onWarning: (w) => { warnings.push(w); throw Error("host callback failed"); } });
    expect(await a.send("x")).toBe("done");
    expect(warnings).toEqual(["Checkpoint capture failed; no undo is available for this change."]);
  });
});

describe("agent streaming", () => {
  it("uses stream() when onDelta is given, and skips onText", async () => {
    const model: ModelProvider = {
      generate: async () => { throw new Error("no"); },
      stream: async (_r, onDelta) => { onDelta({ type: "text", text: "he" }); onDelta({ type: "text", text: "llo" }); return { role: "model", parts: [{ type: "text", text: "hello" }] }; },
    };
    const got: string[] = []; let texts = 0;
    const a = new Agent({ model, tools: new ToolRegistry([]), permissions: new Permissions(async () => "allow"), system: "", ctx: { cwd: "." }, onDelta: (d) => d.type === "text" && got.push(d.text), onText: () => texts++ });
    expect(await a.send("x")).toBe("hello");
    expect(got.join("")).toBe("hello");
    expect(texts).toBe(0);
  });
});

describe("tool execution contract", () => {
  function calls(parts: Extract<Message["parts"][number], { type: "call" }>[]): ModelProvider {
    let sent = false;
    return { async generate() {
      if (sent) return { role: "model", parts: [{ type: "text", text: "finished" }] };
      sent = true;
      return { role: "model", parts };
    } };
  }

  it("previews and approves original arguments, checkpoints edited paths, and reports amended execution", async () => {
    const events: unknown[] = [];
    const original = { s: "hi", theme: "slate", accent: "#112233" };
    const amended = { s: "hi", theme: "indigo" };
    const tool: Tool = {
      ...echo,
      schema: z.object({ s: z.string(), theme: z.string(), accent: z.string().optional() }),
      editable: ["theme", "accent"],
      preview: async (args) => {
        events.push(["preview", args]);
        return { kind: "email", to: "fixture@example.invalid", subject: "preview", text: "fixture" };
      },
      touches: ({ theme }) => [`${theme}.txt`],
      run: async (args, ctx) => {
        events.push(["execute", args]);
        ctx.onOutput?.({ stream: "stdout", text: "chunk" });
        return "done";
      },
    };
    const agent = new Agent({
      model: calls([{ type: "call", id: "w", name: "echo", args: original }]),
      tools: new ToolRegistry([tool]), system: "",
      permissions: new Permissions(async (_tool, args, preview) => {
        events.push(["approval", args, preview?.subject]);
        return { decision: "allow", patch: { theme: "indigo" } };
      }),
      ctx: { cwd: ".", checkpoint: async (paths) => { events.push(["checkpoint", paths]); }, onOutput: (chunk, id) => events.push(["output", chunk.text, id]) },
      onToolStart: (name, args, id) => events.push(["start", name, args, id]),
      onTool: (name, args, status, id) => events.push([status, name, args, id]),
      onToolEnd: (name, args, info, id) => events.push(["end", name, args, info.ok, info.approvedBy, id]),
    });
    await expect(agent.send("do work")).resolves.toBe("finished");
    expect(events).toEqual([
      ["start", "echo", original, "w"], ["preview", original], ["approval", original, "preview"],
      ["checkpoint", ["indigo.txt"]], ["run", "echo", amended, "w"], ["execute", amended],
      ["output", "chunk", "w"], ["end", "echo", original, true, "user", "w"],
    ]);
    expect(agent.history.flatMap((m) => m.parts)).toContainEqual({
      type: "result", id: "w", name: "echo", output: "done\n[Approved with the user's edits; final theme=indigo.]",
    });
  });

  it("returns revision feedback as a non-error without checkpointing or running", async () => {
    const ran: string[] = [];
    const ends: unknown[] = [];
    const agent = new Agent({
      model: calls([{ type: "call", id: "r", name: "echo", args: { s: "hi" } }]),
      tools: new ToolRegistry([{ ...echo, touches: () => ["test.txt"], run: async () => { ran.push("tool"); return ""; } }]),
      permissions: new Permissions(async () => ({ decision: "revise", feedback: { text: "shorter", scope: "content" } })),
      system: "", ctx: { cwd: ".", checkpoint: async () => { ran.push("checkpoint"); } },
      onToolEnd: (_name, _args, info) => ends.push(info),
    });
    await expect(agent.send("do work")).resolves.toBe("finished");
    expect(ran).toEqual([]);
    expect(ends).toEqual([expect.objectContaining({ ok: true, revised: true, feedback: "shorter" })]);
    const result = agent.history.flatMap((m) => m.parts).find((p) => p.type === "result");
    expect(result).toMatchObject({ type: "result", output: expect.stringContaining('scope: content): "shorter"') });
    expect(result).not.toHaveProperty("isError");
  });

  it("reports tool failure after approval without losing the approval receipt", async () => {
    const ends: unknown[] = [];
    const agent = new Agent({
      model: calls([{ type: "call", id: "e", name: "echo", args: { s: "hi" } }]),
      tools: new ToolRegistry([{ ...echo, run: async () => { throw new Error("fixture failure"); } }]),
      permissions: new Permissions(async () => "allow"), system: "", ctx: { cwd: "." },
      onToolEnd: (_name, _args, info) => ends.push(info),
    });
    await expect(agent.send("do work")).resolves.toBe("finished");
    expect(ends).toEqual([expect.objectContaining({ ok: false, error: "fixture failure", approvedBy: "user" })]);
  });
});
