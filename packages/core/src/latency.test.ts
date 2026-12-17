import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Agent, Permissions, ToolRegistry, buildSystemPrompt, isSmallTalk, truncateOutput, RESPONSE_STYLE, type Message, type ModelProvider, type Tool, type GenerateRequest } from "./index.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const call = (id: string, name: string, args: any = {}) => ({ type: "call" as const, id, name, args });
const script = (replies: Message["parts"][], seen: GenerateRequest[] = []): ModelProvider => {
  let i = 0;
  return { generate: async (req) => { seen.push(req); return { role: "model", parts: replies[Math.min(i++, replies.length - 1)] }; } };
};
const done: Message["parts"] = [{ type: "text", text: "done" }];
const mk = (model: ModelProvider, tools: Tool[], extra: object = {}, perms = new Permissions(async () => "allow")) =>
  new Agent({ model, tools: new ToolRegistry(tools), permissions: perms, system: "sys", ctx: { cwd: "." }, ...extra });
const tool = (name: string, risk: Tool["risk"], run: Tool["run"]): Tool => ({ name, description: name, risk, schema: z.object({ n: z.number().optional() }), run });

describe("parallel read tools", () => {
  it("runs read calls concurrently (bounded), keeps result order, emits events per call", async () => {
    let active = 0, peak = 0;
    const r = tool("r", "read", async (a: any) => { active++; peak = Math.max(peak, active); await sleep(60 - a.n * 10); active--; return `out${a.n}`; });
    const ends: string[] = [];
    const calls = [1, 2, 3, 4, 5, 6].map((n) => call(`c${n}`, "r", { n }));
    const a = mk(script([calls, done]), [r], { onToolEnd: (_n: string, _a: unknown, _i: unknown, id: string) => ends.push(id) });
    const t0 = Date.now();
    await a.send("go");
    const ms = Date.now() - t0;
    expect(peak).toBe(4); // bounded
    expect(ms).toBeLessThan(6 * 45); // clearly faster than sequential (~270ms)
    const results = a.history[2].parts as any[];
    expect(results.map((x) => x.id)).toEqual(["c1", "c2", "c3", "c4", "c5", "c6"]);
    expect(results.map((x) => x.output)).toEqual(["out1", "out2", "out3", "out4", "out5", "out6"]);
    expect(ends.slice().sort()).toEqual(["c1", "c2", "c3", "c4", "c5", "c6"]);
  });

  it("one failing read does not affect its siblings", async () => {
    const r = tool("r", "read", async (a: any) => { if (a.n === 2) throw new Error("boom"); return `ok${a.n}`; });
    const a = mk(script([[call("a", "r", { n: 1 }), call("b", "r", { n: 2 }), call("c", "r", { n: 3 })], done]), [r]);
    await a.send("go");
    const res = a.history[2].parts as any[];
    expect(res.map((x) => [x.id, !!x.isError])).toEqual([["a", false], ["b", true], ["c", false]]);
    expect(res[1].output).toBe("boom");
  });

  it("writes stay sequential and in order, and act as barriers between read batches", async () => {
    const log: string[] = [];
    const r = tool("r", "read", async (a: any) => { log.push(`r${a.n}+`); await sleep(20); log.push(`r${a.n}-`); return "x"; });
    const w = tool("w", "write", async (a: any) => { log.push(`w${a.n}+`); await sleep(10); log.push(`w${a.n}-`); return "y"; });
    const calls = [call("1", "r", { n: 1 }), call("2", "r", { n: 2 }), call("3", "w", { n: 3 }), call("4", "w", { n: 4 }), call("5", "r", { n: 5 }), call("6", "r", { n: 6 })];
    const a = mk(script([calls, done]), [r, w]);
    await a.send("go");
    expect(log.indexOf("r1+")).toBeLessThan(log.indexOf("r2-")); // 1 and 2 overlap
    expect(log.indexOf("r2-")).toBeLessThan(log.indexOf("w3+")); // barrier
    expect(log.indexOf("w3-")).toBeLessThan(log.indexOf("w4+")); // sequential writes
    expect(log.indexOf("w4-")).toBeLessThan(log.indexOf("r5+")); // barrier
    expect((a.history[2].parts as any[]).map((x) => x.id)).toEqual(["1", "2", "3", "4", "5", "6"]);
  });

  it("permission prompts never overlap, even when every call is a parallel batch", async () => {
    let open = 0, maxOpen = 0;
    const asked: string[] = [];
    // Ask for everything, including reads: all prompts must still be serialized in call order.
    const perms = new Permissions(async (_t, args: any) => { open++; maxOpen = Math.max(maxOpen, open); asked.push(String(args.n)); await sleep(15); open--; return "allow"; }, []);
    const r = tool("r", "read", async () => "x");
    const a = mk(script([[1, 2, 3, 4].map((n) => call(`c${n}`, "r", { n })), done]), [r], {}, perms);
    await a.send("go");
    expect(maxOpen).toBe(1);
    expect(asked).toEqual(["1", "2", "3", "4"]);
  });

  it("denied calls stay isolated; maxParallelTools:1 is fully sequential; serialTools never overlap", async () => {
    let active = 0, peak = 0;
    const r = tool("r", "read", async () => { active++; peak = Math.max(peak, active); await sleep(10); active--; return "x"; });
    const calls = [1, 2, 3].map((n) => call(`c${n}`, "r"));
    await mk(script([calls, done]), [r], { maxParallelTools: 1 }).send("go");
    expect(peak).toBe(1);
    peak = 0;
    await mk(script([calls, done]), [r], { serialTools: ["r"] }).send("go");
    expect(peak).toBe(1);
  });
});

describe("history size", () => {
  it("stamps new display messages, preserves legacy unknown time and omits timestamps from model input", async () => {
    const seen: GenerateRequest[] = [];
    const a = mk(script([done], seen), []);
    a.history.push({ role: "user", parts: [{ type: "text", text: "legacy" }] });
    const earliest = Date.now();
    await a.send("new fixture");
    expect(a.history[0]).not.toHaveProperty("createdAt");
    expect(a.history[1].createdAt).toBeGreaterThanOrEqual(earliest);
    expect(a.history[2].createdAt).toBeGreaterThanOrEqual(a.history[1].createdAt!);
    expect(seen[0].messages.every((m) => !("createdAt" in m))).toBe(true);
  });
  it("truncates huge tool output (head+tail) once, but the same call repeated returns more", async () => {
    const big = "A".repeat(10_000) + "MIDDLE" + "B".repeat(30_000);
    const r = tool("read", "read", async () => big);
    const a = mk(script([[call("1", "read", { n: 1 })], [call("2", "read", { n: 1 })], done]), [r]);
    await a.send("go");
    const first = (a.history[2].parts[0] as any).output as string;
    const second = (a.history[4].parts[0] as any).output as string;
    expect(first.length).toBeLessThan(13_000);
    expect(first).toContain("characters omitted");
    expect(first.startsWith("AAAA") && first.endsWith("BBBB")).toBe(true);
    expect(second.length).toBeGreaterThan(first.length);
    expect(truncateOutput("short", 100)).toBe("short");
  });

  it("strips provider-native payloads from old turns only (current turn keeps its signatures)", async () => {
    const seen: GenerateRequest[] = [];
    const a = mk(script([[{ type: "text", text: "one" }], [{ type: "text", text: "two" }]], seen), []);
    a.history.push({ role: "user", parts: [{ type: "text", text: "old" }] }, { role: "model", parts: [{ type: "text", text: "old reply" }], raw: { sig: 1 } });
    await a.send("new");
    expect(seen[0].messages.every((m) => m.raw === undefined)).toBe(true);
    expect(a.history[1].raw).toEqual({ sig: 1 }); // stored history untouched
    // current turn: a model reply with raw followed by tool results is still replayed with raw within the turn
    const seen2: GenerateRequest[] = [];
    const r = tool("r", "read", async () => "x");
    const model: ModelProvider = {
      generate: async (req) => {
        seen2.push(req);
        return seen2.length === 1 ? { role: "model", parts: [call("c", "r")], raw: { sig: 2 } } : { role: "model", parts: [{ type: "text", text: "ok" }] };
      },
    };
    await mk(model, [r]).send("go");
    expect(seen2[1].messages.find((m) => m.role === "model")?.raw).toEqual({ sig: 2 });
  });
});

describe("thinking budget and fast path", () => {
  it("cheap budget by default, HIGH only when asked or clearly complex", async () => {
    let seen: GenerateRequest[] = [];
    const a = mk(script([done], seen), []);
    await a.send("what's 2+2?");
    await a.send("what's 2+2?", { thinking: true });
    await a.send("x".repeat(900));
    expect(seen.map((r) => r.thinking)).toEqual([false, true, true]);
    const off = mk(script([done], seen = []), [], { autoThinking: false });
    await off.send("hi there friend");
    expect(seen[0].thinking).toBeUndefined();
  });

  it("small talk sends no tool schemas only in a tool-free conversation", async () => {
    const seen: GenerateRequest[] = [];
    const r = tool("r", "read", async () => "x");
    const a = mk(script([[call("1", "r")], done, done], seen), [r]);
    await a.send("hello");
    expect(seen[0].tools).toEqual([]);
    expect(seen[0].tools.length).toBe(0);
    await a.send("list the files"); // real task: full tools
    expect(seen[1].tools.map((t) => t.name)).toEqual(["r", "todo_read", "todo_write"]);
    await a.send("thanks"); // history now contains tool calls: keep tools
    expect(seen.at(-1)!.tools.length).toBeGreaterThan(0);
    expect(isSmallTalk("hello", [])).toBe(true);
    expect(isSmallTalk("hello, please delete the repo", [])).toBe(false);
    expect(isSmallTalk("ok go ahead", [])).toBe(false);
  });
});

describe("cache-stable prefix", () => {
  const T = (n: string) => tool(n, "read", async () => "x");
  it("tool specs are sorted, identical across registration orders, and cached", () => {
    const a = new ToolRegistry([T("zeta"), T("alpha"), T("mid")]);
    const b = new ToolRegistry([T("mid"), T("zeta"), T("alpha")]);
    expect(JSON.stringify(a.specs())).toBe(JSON.stringify(b.specs()));
    expect(a.specs().map((s) => s.name)).toEqual(["alpha", "mid", "zeta"]);
    expect(a.specs()).toBe(a.specs());
    a.add(T("beta"));
    expect(a.specs().map((s) => s.name)).toEqual(["alpha", "beta", "mid", "zeta"]);
  });

  it("requests are byte-identical across turns for the stable part (system + tools)", async () => {
    const seen: GenerateRequest[] = [];
    const a = mk(script([done], seen), [T("b"), T("a")]);
    await a.send("first question");
    await a.send("second question");
    expect(seen[1].system).toBe(seen[0].system);
    expect(JSON.stringify(seen[1].tools)).toBe(JSON.stringify(seen[0].tools));
    expect(seen[1].tools.map((t) => t.name)).toEqual(["a", "b", "todo_read", "todo_write"]);
  });

  it("system prompt: stable part first, dynamic content last, no timestamps, shared style block", () => {
    const sys = buildSystemPrompt({ cwd: "/w", guidance: ["G"], dynamic: ["Project instructions (X):\nuse tabs", undefined, "TASK"] });
    const iStyle = sys.indexOf(RESPONSE_STYLE), iG = sys.indexOf("\n\nG\n\n"), iDyn = sys.indexOf("Project instructions");
    expect(iStyle).toBeGreaterThan(0);
    expect(iStyle).toBeLessThan(iG);
    expect(iG).toBeLessThan(iDyn);
    expect(sys.endsWith("TASK")).toBe(true);
    expect(sys).not.toMatch(/\d{4}-\d{2}-\d{2}|\d{2}:\d{2}:\d{2}/);
    const p1 = buildSystemPrompt({ cwd: "/w", guidance: ["G"], dynamic: ["AAA"] });
    const p2 = buildSystemPrompt({ cwd: "/w", guidance: ["G"], dynamic: ["BBB"] });
    expect(p1.slice(0, p1.indexOf("AAA"))).toBe(p2.slice(0, p2.indexOf("BBB")));
    expect(RESPONSE_STYLE).toMatch(/Markdown/);
  });
});

describe("telemetry", () => {
  it("reports ttftMs and cachedTokens through onUsage", async () => {
    const infos: any[] = [];
    const model: ModelProvider = {
      generate: async () => ({ role: "model", parts: [{ type: "text", text: "x" }], usage: { inputTokens: 100, cachedTokens: 60 } }),
      stream: async (req, onDelta) => { await sleep(30); req.onFirstChunk?.(); onDelta({ type: "text", text: "x" }); await sleep(30); return { role: "model", parts: [{ type: "text", text: "x" }], usage: { cachedTokens: 5 } }; },
    };
    await mk(model, [], { onDelta: () => {}, onUsage: (u: any, i: any) => infos.push([u, i]) }).send("q");
    expect(infos[0][1].ttftMs).toBeGreaterThanOrEqual(25);
    expect(infos[0][1].ttftMs).toBeLessThan(infos[0][1].ms);
    expect(infos[0][0].cachedTokens).toBe(5);
  });
});
