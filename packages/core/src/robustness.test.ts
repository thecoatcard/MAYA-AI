import { mkdtemp, rm, writeFile, mkdir, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Agent, Permissions, ToolRegistry, compactHistory, loadSession, redactSecrets, registerSecret, repairHistory, saveSession, type Message, type ModelProvider, type Tool } from "./index.js";

const txt = (role: "user" | "model", t: string): Message => ({ role, parts: [{ type: "text", text: t }] });
const call = (id: string, name = "echo"): Message => ({ role: "model", parts: [{ type: "call", id, name, args: { s: id } }] });
const echo: Tool = { name: "echo", description: "", risk: "read", schema: z.object({ s: z.string() }), run: async ({ s }) => `got ${s}` };
const mk = (model: ModelProvider, tools: Tool[] = [echo], extra: object = {}) =>
  new Agent({ model, tools: new ToolRegistry(tools), permissions: new Permissions(async () => "allow"), system: "", ctx: { cwd: "." }, ...extra });

/** Every call is answered, in order, by the immediately following user message. */
function assertValid(h: Message[]) {
  h.forEach((m, i) => {
    expect(m.parts.length).toBeGreaterThan(0);
    const calls = m.parts.filter((p) => p.type === "call") as any[];
    if (!calls.length) return;
    const next = h[i + 1];
    expect(next?.role).toBe("user");
    expect(next.parts.filter((p) => p.type === "result").map((p: any) => p.id)).toEqual(calls.map((c) => c.id));
  });
}

describe("agent history integrity", () => {
  it("abort during the 2nd of 2 parallel calls leaves every call answered", async () => {
    const slow: Tool = { ...echo, name: "slow", run: (_a, ctx) => new Promise((_, rej) => ctx.signal!.addEventListener("abort", () => rej(new Error("Aborted")))) };
    const model: ModelProvider = { generate: async () => ({ role: "model", parts: [{ type: "call", id: "a", name: "echo", args: { s: "1" } }, { type: "call", id: "b", name: "slow", args: { s: "2" } }, { type: "call", id: "c", name: "echo", args: { s: "3" } }] }) };
    const a = mk(model, [echo, slow], { maxParallelTools: 1 });
    const p = a.send("go");
    setTimeout(() => a.abort(), 10);
    await expect(p).rejects.toThrow(/Abort/);
    assertValid(a.history);
    const results = a.history.at(-1)!.parts as any[];
    expect(results.map((r) => r.id)).toEqual(["a", "b", "c"]);
    expect(results[0].output).toBe("got 1");
    expect(results[2].isError).toBe(true);
  });

  it("model failure after tool results keeps history valid and the next send works", async () => {
    let n = 0;
    const model: ModelProvider = {
      generate: async ({ messages }) => {
        n++;
        if (n === 1) return call("x");
        if (n === 2) throw new Error("boom");
        return txt("model", `ok:${messages.length}`);
      },
    };
    const a = mk(model);
    await expect(a.send("one")).rejects.toThrow("boom");
    assertValid(a.history);
    expect(await a.send("two")).toMatch(/^ok:/);
    assertValid(a.history);
  });

  it("max steps stops with a consistent history", async () => {
    const a = mk({ generate: async () => call(`c${Math.random()}`) }, [echo], { maxSteps: 3 });
    await expect(a.send("loop")).rejects.toThrow(/max steps/);
    assertValid(a.history);
    expect(a.history.filter((m) => m.role === "model")).toHaveLength(3);
  });

  it("empty replies are retried once, never stored; persistent emptiness is an error naming the finish reason", async () => {
    let n = 0;
    const flaky: ModelProvider = { generate: async () => (n++ === 0 ? { role: "model", parts: [], finishReason: "STOP" } : txt("model", "fine")) };
    const a = mk(flaky);
    expect(await a.send("x")).toBe("fine");
    expect(a.history.every((m) => m.parts.length > 0)).toBe(true);
    const b = mk({ generate: async () => ({ role: "model", parts: [], finishReason: "STOP" }) });
    await expect(b.send("x")).rejects.toThrow(/empty reply \(STOP\)/);
    expect(b.history.every((m) => m.parts.length > 0)).toBe(true);
    const blocked = mk({ generate: async () => ({ role: "model", parts: [], finishReason: "SAFETY" }) });
    await expect(blocked.send("x")).rejects.toMatchObject({ code: "MODEL_FINISH_REJECTED" });
  });

  it("flags truncated replies", async () => {
    const a = mk({ generate: async () => ({ ...txt("model", "partial"), finishReason: "MAX_TOKENS" }) });
    expect(await a.send("x")).toContain("truncated");
  });

  it("send() repairs a resumed history that ends with an unanswered call", async () => {
    let seen: Message[] = [];
    const a = mk({ generate: async ({ messages }) => ((seen = messages.map((m) => ({ ...m }))), txt("model", "ok")) });
    a.history.push(txt("user", "old"), call("p1"));
    await a.send("next");
    assertValid(a.history);
    expect(seen.length).toBeGreaterThanOrEqual(4);
  });

  it("tool errors are redacted before reaching the model", async () => {
    const leak: Tool = { ...echo, name: "leak", run: async () => { throw new Error("GET https://x/?key=AIzaSyA1234567890abcdefghijklmnopqrstu failed"); } };
    let n = 0;
    const a = mk({ generate: async () => (n++ === 0 ? call("l", "leak") : txt("model", "done")) }, [leak]);
    await a.send("go");
    expect(JSON.stringify(a.history)).not.toContain("AIzaSyA1234567890");
  });
});

describe("repairHistory", () => {
  it("fills missing/partial results and drops empty messages", () => {
    const h: Message[] = [txt("user", "q"), { role: "model", parts: [] }, { role: "model", parts: [{ type: "call", id: "1", name: "t", args: {} }, { type: "call", id: "2", name: "t", args: {} }] }, { role: "user", parts: [{ type: "result", id: "2", name: "t", output: "two" }] }, txt("model", "end")];
    repairHistory(h);
    assertValid(h);
    expect((h[2].parts as any[]).map((p) => p.id)).toEqual(["1", "2"]);
    expect(h[2].parts[1]).toMatchObject({ output: "two" });
  });
});

describe("compaction hardening", () => {
  const big = (i: number) => "x".repeat(2000) + i;
  it("falls back to a mechanical digest when the summarizer fails", async () => {
    const h: Message[] = [];
    for (let i = 0; i < 6; i++) h.push(txt("user", `ask${i} ` + big(i)), txt("model", "a"));
    const failing: ModelProvider = { generate: async () => { throw new Error("quota"); } };
    expect(await compactHistory(h, failing, { thresholdTokens: 100, keepTurns: 2 })).toBe(true);
    expect((h[0].parts[0] as any).text).toContain("ask0");
    expect(h.length).toBe(4);
  });
  it("compacts inside one giant turn without splitting call/result pairs", async () => {
    const h: Message[] = [txt("user", "do it")];
    for (let i = 0; i < 8; i++) {
      h.push(call(`c${i}`), { role: "user", parts: [{ type: "result", id: `c${i}`, name: "echo", output: big(i) }] });
    }
    h.push(txt("model", "done"));
    expect(await compactHistory(h, { generate: async () => txt("model", "SUM") }, { thresholdTokens: 100, keepTurns: 2 })).toBe(true);
    assertValid(h);
    expect(h[0].role).toBe("user");
    expect((h[0].parts[0] as any).text).toContain("SUM");
    expect(h.length).toBeLessThan(18);
  });
  it("aborts propagate instead of being swallowed", async () => {
    const h: Message[] = [];
    for (let i = 0; i < 6; i++) h.push(txt("user", big(i)), txt("model", "a"));
    const c = new AbortController(); c.abort();
    await expect(compactHistory(h, { generate: async () => { throw new Error("Aborted"); } }, { thresholdTokens: 100, keepTurns: 2 }, c.signal)).rejects.toThrow();
  });
});

describe("redaction", () => {
  it("scrubs keys, URLs with key=, bearer tokens and registered secrets", () => {
    registerSecret("my-very-secret-value");
    const s = redactSecrets("a AIzaSyA1234567890abcdefghijklmnopqrstu b ?key=abc123 c Bearer abcdefghijklmnop1234 d my-very-secret-value");
    expect(s).not.toMatch(/AIza|abc123|abcdefghijklmnop1234|my-very-secret/);
  });
});

describe("session robustness", () => {
  it("corrupted file yields a clear error; list skips it; concurrent saves never corrupt", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "cc-"));
    try {
      await mkdir(join(cwd, ".coatcard", "sessions"), { recursive: true });
      await writeFile(join(cwd, ".coatcard", "sessions", "bad.json"), "{ not json");
      await writeFile(join(cwd, ".coatcard", "sessions", "shape.json"), JSON.stringify({ history: [{ role: "x" }] }));
      await expect(loadSession(cwd, "bad")).rejects.toThrow(/corrupted/);
      await expect(loadSession(cwd, "shape")).rejects.toThrow(/corrupted/);
      await expect(loadSession(cwd, "nope")).rejects.toThrow(/No such session/);
      const h = [txt("user", "hi"), call("z")];
      await Promise.all(Array.from({ length: 20 }, (_, i) => saveSession(cwd, "s", [...h, txt("user", `m${i}`)])));
      const s = await loadSession(cwd, "s");
      assertValid(s.history); // unanswered call repaired on load
      expect((await readdir(join(cwd, ".coatcard", "sessions"))).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });
});

describe("permissions stickiness", () => {
  const mkTool = (name: string, risk: any): Tool => ({ ...echo, name, risk });
  it("always never sticks for bash/exec-style, external or destructive tools; unknown answers deny", async () => {
    let asked = 0;
    const p = new Permissions(async () => (asked++, "allow-always"));
    for (const t of [mkTool("bash", "write"), mkTool("PowerShell", "write"), mkTool("send", "external"), mkTool("rm", "destructive")]) {
      asked = 0;
      expect(await p.check(t, {})).toBe(true);
      expect(await p.check(t, {})).toBe(true);
      expect(asked).toBe(2);
    }
    const w = mkTool("write_file", "write");
    asked = 0;
    await p.check(w, {}); await p.check(w, {});
    expect(asked).toBe(1);
    expect(await new Permissions(async () => "maybe" as any).check(mkTool("x", "write"), {})).toBe(false);
  });
});

import { redactSecrets as _redact } from "./redact.js";
describe("redaction of newer Google key format", () => {
  it("scrubs AQ.-prefixed API keys even when not registered", () => {
    const out = _redact("failed with key AQ.Ab8RN6Kexample_KEY-0123456789abcdef in url");
    expect(out).not.toContain("AQ.Ab8RN6K");
    expect(out).toContain("[REDACTED]");
  });
});
