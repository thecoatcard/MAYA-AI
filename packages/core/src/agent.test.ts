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
