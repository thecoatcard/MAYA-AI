import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, ModeController } from "@coatcard/core";
import { startJob, shutdownJobs } from "@coatcard/tools-fs";
import { Rpc, type AgentHandlers } from "./rpc.js";
import { Workspace } from "./workspace.js";

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean | Promise<boolean>, ms = 8000) {
  const t0 = Date.now();
  while (!(await f())) { if (Date.now() - t0 > ms) throw new Error("until timeout"); await tick(20); }
}
const dirs: string[] = [];
const tmp = async () => { const d = await mkdtemp(join(tmpdir(), "cc-jobs-")); dirs.push(d); return d; };
afterEach(async () => {
  await shutdownJobs();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function setup() {
  const cwd = await tmp();
  const mem = await tmp();
  const events: { event: string; data: any }[] = [];
  let handlers: AgentHandlers | undefined;
  const rpc = new Rpc({
    workspace: new Workspace({ cwd }), env: {}, modes: new ModeController("manual"), userMemory: new MemoryStore(mem),
    makeAgent: (h) => { handlers = h; return { send: async () => "ok" }; },
    startVoice: async () => ({ sendAudio() {}, sendText() {}, close() {} }),
  }, (event, data) => events.push({ event, data }));
  const call = (method: string, params?: any) => rpc.handle({ id: 1, method, params });
  const ok = async (method: string, params?: any) => { const r = await call(method, params); if (r.error) throw new Error(r.error); return r.result as any; };
  return { rpc, cwd, events, call, ok, getHandlers: () => handlers };
}

describe("jobs.*", () => {
  it("lists, streams events, returns output, kills", async () => {
    const s = await setup();
    await s.ok("jobs.list"); // init
    const job = await startJob(`node -e "console.log('hello-job');setTimeout(()=>{},60000)"`, { workspace: s.cwd });
    const list = await s.ok("jobs.list");
    expect(list.jobs.map((j: any) => j.id)).toContain(job.id);
    expect(s.events.some((e) => e.event === "job" && e.data.type === "started" && e.data.job.id === job.id)).toBe(true);
    await until(async () => (await s.ok("jobs.output", { id: job.id })).text.includes("hello-job"));
    expect(s.events.some((e) => e.event === "job" && e.data.type === "output" && e.data.jobId === job.id)).toBe(true);
    const k = await s.ok("jobs.kill", { id: job.id });
    expect(k.ok).toBe(true);
    expect(k.job.status).not.toBe("running");
    s.rpc.shutdown();
  }, 20000);

  it("rejects unknown jobs and bad params", async () => {
    const s = await setup();
    expect((await s.call("jobs.kill", { id: "nope" })).error).toMatch(/unknown job/);
    expect((await s.call("jobs.output", { id: "nope" })).error).toMatch(/unknown job/);
    expect((await s.call("jobs.output", {})).error).toMatch(/invalid params/);
    s.rpc.shutdown();
  });

  it("shutdown kills running jobs", async () => {
    const s = await setup();
    await s.ok("jobs.list");
    const job = await startJob(`node -e "setTimeout(()=>{},60000)"`, { workspace: s.cwd });
    s.rpc.shutdown();
    await until(async () => (await s.ok("jobs.list")).jobs.find((j: any) => j.id === job.id)?.status !== "running");
  }, 20000);
});

describe("tool.output forwarding", () => {
  it("emits tool.output with the call id as the step id", async () => {
    const s = await setup();
    await s.ok("chat.send", { text: "hi" });
    const h = s.getHandlers()!;
    h.onOutput?.({ stream: "stdout", text: "line\n" }, "call-1");
    const ev = s.events.find((e) => e.event === "tool.output");
    expect(ev?.data).toMatchObject({ id: "call-1", stream: "stdout", text: "line\n" });
    h.onOutput?.({ stream: "stdout", text: "x" }, undefined);
    expect(s.events.filter((e) => e.event === "tool.output")).toHaveLength(1);
    s.rpc.shutdown();
  });
});
