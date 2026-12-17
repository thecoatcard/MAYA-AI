import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Rpc } from "./rpc.js";
import { Workspace } from "./workspace.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); });

async function fixture() {
  const cwd = await mkdtemp(join(tmpdir(), "coatcard-usage-"));
  const seen: Array<[string, unknown]> = [];
  const jobs: Array<{ settle: (value: string) => void; usage: (usage?: unknown, info?: { interrupted?: true }) => void }> = [];
  const rpc = new Rpc({
    workspace: new Workspace({ cwd }),
    env: { COATCARD_USER_DATA: cwd, AIMAGIC_TOKEN: "fake-token", AIMAGIC_EMAIL: "fixture@example.test" },
    makeAgent: h => ({ send: async text => {
      if (text === "synthetic interruption") {
        h.onUsage({ inputTokens: 11, outputTokens: 0 }, { ms: 30, interrupted: true });
        throw new Error("fixture stream interrupted");
      }
      h.onUsage({}, { ms: 30 });
      return "chat complete";
    } }),
    makeTaskAgent: h => ({
      send: () => new Promise(resolve => jobs.push({ settle: resolve, usage: h.onUsage })),
      abort: () => {},
    }),
    startVoice: async () => ({ sendAudio() {}, sendText() {}, close() {} }),
  }, (e, v) => seen.push([e,v]));
  cleanup.push(async () => {
    for (const job of jobs) job.settle("");
    await rpc.shutdown();
    await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  });
  const only = (name: string) => seen.filter(([event]) => event === name).map(([,data])=> data);
  const send = async (method: string, params: object) => {
    const response = await rpc.handle({ id: 1, method, params });
    if (response.error) throw new Error(response.error);
    return response.result;
  };
  const task = async () => {
    const {id} = await send("tasks.create", {prompt:"summarize fixture"}) as {id:string};
    await send("tasks.start", {id});
    return id;
  };
  return { rpc, task, jobs, seen, only, send };
}

it("marks settled observed foreground generation, not a slash command", async () => {
  const f = await fixture();
  await f.send("chat.send", {text:"/clear"});
  await vi.waitFor(() => expect(f.only("chat.done")).toHaveLength(1));
  expect(f.only("chat.done")[0]).toMatchObject({command:true});
  expect(f.only("chat.done")[0]).not.toHaveProperty("usageObserved");
  await f.send("chat.send", {text:"Summarize fixture"});
  await vi.waitFor(() => expect(f.only("chat.done")).toHaveLength(2));
  expect(f.only("chat.done")[1]).toMatchObject({outcome:"completed", usageObserved:true});
});

it("emits observed background use once on actual settlement after cancellation, never on progress", async () => {
  const f = await fixture();
  const id = await f.task();
  f.jobs[0]!.usage(); f.jobs[0]!.usage();
  await f.send("tasks.cancel", {id});
  expect(f.only("account.generation-settled")).toEqual([]);
  f.jobs[0]!.settle("partial");
  await vi.waitFor(() => expect(f.only("account.generation-settled")).toEqual([{source:"task"}]));
});

it("TX19 separates foreground interruption counters and never marks interrupted-only background usage as completed model work", async () => {
  const f = await fixture();
  await f.send("chat.send", { text: "synthetic interruption" });
  await vi.waitFor(() => expect(f.only("chat.done")).toHaveLength(1));
  expect(f.only("chat.done")[0]).toMatchObject({ outcome: "failed" });
  expect(f.only("chat.done")[0]).not.toHaveProperty("usageObserved");
  expect(f.only("turn.end")[0]).toMatchObject({
    outcome: "failed", turns: 0, tokensPerSec: 0, interruptedUsage: { inputTokens: 11, outputTokens: 0 },
  });
  await f.task();
  f.jobs[0]!.usage({ outputTokens: 7 }, { interrupted: true });
  f.jobs[0]!.settle("fixture task ended");
  await vi.waitFor(() => expect(f.rpc.tasks.runningCount()).toBe(0));
  expect(f.only("account.generation-settled")).toEqual([]);
});

it("skips background no-usage and old-account completions", async () => {
  const f = await fixture();
  await f.task();
  f.jobs[0]!.settle("no observed usage");
  await vi.waitFor(() => expect(f.rpc.tasks.runningCount()).toBe(0));
  await f.task();
  f.jobs[1]!.usage();
  f.rpc.secrets.apply({env:{AIMAGIC_TOKEN:"new-fixture",AIMAGIC_EMAIL:"next@example.test"}});
  f.jobs[1]!.settle("old account");
  await vi.waitFor(() => expect(f.rpc.tasks.runningCount()).toBe(0));
  expect(f.only("account.generation-settled")).toEqual([]);
});
