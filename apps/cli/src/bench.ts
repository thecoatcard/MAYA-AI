// Dev script: latency benchmark against the REAL Gemini pool (spends a few calls of quota; never prints keys).
//   npx tsx apps/cli/src/bench.ts [--baseline] [--reps=2] [--only=chat,tool1,tool2,smalltalk]
// --baseline turns the latency optimisations off (sequential tools, model-default thinking, no hedging, no fast path,
// no output truncation) so the same script produces the "before" numbers.
import { fileURLToPath } from "node:url";
for (const f of [".env", fileURLToPath(new URL("../../../.env", import.meta.url))]) { try { process.loadEnvFile(f); } catch {} }
const args = process.argv.slice(2);
const baseline = args.includes("--baseline");
const reps = Number(args.find((a) => a.startsWith("--reps="))?.slice(7) ?? 2);
const only = args.find((a) => a.startsWith("--only="))?.slice(7).split(",");
if (baseline) { process.env.COATCARD_HEDGE_MS = "0"; process.env.COATCARD_THINKING_DEFAULT = "model"; }

const { Agent, Permissions, ToolRegistry, buildSystemPrompt, redactSecrets } = await import("@coatcard/core");
const { geminiPoolFromEnv, prewarm } = await import("@coatcard/models");
const { fsTools } = await import("@coatcard/tools-fs");

const model = geminiPoolFromEnv();
const system = buildSystemPrompt({ cwd: process.cwd() });
const tools = () => new ToolRegistry(fsTools.filter((t) => t.risk === "read"));

interface Run { ttft: number; firstText: number; total: number; tps: number; steps: number; cached: number; input: number }
const scenarios: Record<string, string> = {
  smalltalk: "hello",
  chat: "In two sentences, what is a mutex?",
  tool1: "Use the glob tool with pattern packages/core/src/*.ts and tell me how many files match. Be brief.",
  tool2: "In ONE reply, call glob for packages/core/src/*.ts and glob for packages/models/src/*.ts at the same time (two independent calls), then give both counts. Be brief.",
};

async function once(prompt: string): Promise<Run> {
  const usages: Array<{ out: number; ms: number; ttft: number; cached: number; input: number }> = [];
  let firstText = 0;
  const t0 = Date.now();
  const agent = new Agent({
    model, tools: tools(), permissions: new Permissions(async () => "deny"), system, ctx: { cwd: process.cwd() }, maxSteps: 6,
    onDelta: (d) => { if (d.type === "text" && !firstText) firstText = Date.now() - t0; },
    onUsage: (u, i) => { if (!i.interrupted) usages.push({ out: (u.outputTokens ?? 0) + (u.thoughtTokens ?? 0), ms: i.ms, ttft: i.ttftMs ?? i.ms, cached: u.cachedTokens ?? 0, input: u.inputTokens ?? 0 }); },
    ...(baseline ? { maxParallelTools: 1, autoThinking: false, fastPath: false, maxToolOutputChars: 0 } : {}),
  });
  await agent.send(prompt);
  const total = Date.now() - t0;
  const out = usages.reduce((a, u) => a + u.out, 0);
  const ms = usages.reduce((a, u) => a + u.ms, 0);
  return { ttft: usages[0]?.ttft ?? total, firstText: firstText || total, total, tps: ms ? Math.round((out / ms) * 10000) / 10 : 0, steps: usages.length, cached: usages.reduce((a, u) => a + u.cached, 0), input: usages.reduce((a, u) => a + u.input, 0) };
}

const avg = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length));
console.log(`mode=${baseline ? "baseline" : "optimized"} reps=${reps} routing=${process.env.COATCARD_ROUTING ?? "priority"}`);
prewarm();
await once("Say OK.").catch(() => {}); // warm the connection + first-use costs so rep 1 is comparable
const rows: string[] = [];
for (const [name, prompt] of Object.entries(scenarios)) {
  if (only && !only.includes(name)) continue;
  const runs: Run[] = [];
  for (let i = 0; i < reps; i++) {
    try { runs.push(await once(prompt)); } catch (e) { console.log(`  ${name}: ${redactSecrets(String((e as Error).message)).slice(0, 120)}`); }
  }
  if (!runs.length) continue;
  rows.push(`${name.padEnd(10)} ${String(avg(runs.map((r) => r.ttft))).padStart(7)} ${String(avg(runs.map((r) => r.firstText))).padStart(9)} ${String(avg(runs.map((r) => r.total))).padStart(8)} ${String(Math.round(avg(runs.map((r) => r.tps * 10))) / 10).padStart(7)} ${String(avg(runs.map((r) => r.steps))).padStart(6)} ${String(avg(runs.map((r) => r.input))).padStart(8)} ${String(avg(runs.map((r) => r.cached))).padStart(8)}`);
}
console.log("scenario   ttft_ms firstText_ms total_ms tok/s  calls  inTok    cachedTok");
console.log(rows.join("\n"));
console.log("pool stats:", JSON.stringify(model.stats()));
