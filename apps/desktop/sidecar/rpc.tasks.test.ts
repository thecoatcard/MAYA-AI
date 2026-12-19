import { afterEach, describe, expect, it, vi } from "vitest";
import { TaskManager } from "./tasks.js";
import { readOfficeArtifactReceipt } from "./artifacts.js";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, MemoryStore, ModeController, Permissions, ToolRegistry, type Message } from "@coatcard/core";
import { z } from "zod";
import { Rpc, type Deps } from "./rpc.js";
import { Workspace } from "./workspace.js";

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean | Promise<boolean>, ms = 3000) {
  const t0 = Date.now();
  while (!(await f())) { if (Date.now() - t0 > ms) throw new Error("until timeout"); await tick(5); }
}
const dirs: string[] = [];
const tmp = async () => { const d = await mkdtemp(join(tmpdir(), "cc-tasks-")); dirs.push(d); return d; };
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

async function setup(taskAgent: Deps["makeTaskAgent"], mode: "manual" | "plan" | "auto-edit" = "manual") {
  const cwd = await tmp();
  const mem = await tmp();
  const events: any[] = [];
  const modes = new ModeController(mode);
  const rpc = new Rpc({
    workspace: new Workspace({ cwd }), env: {}, modes, userMemory: new MemoryStore(mem),
    makeAgent: () => ({ send: async () => "chat" }),
    makeTaskAgent: taskAgent,
    startVoice: async () => ({ sendAudio() {}, sendText() {}, close() {} }),
  }, (event, data) => events.push({ event, data }));
  const call = (method: string, params?: any) => rpc.handle({ id: 1, method, params });
  const ok = async (method: string, params?: any) => { const r = await call(method, params); if (r.error) throw new Error(r.error); return r.result as any; };
  return { rpc, cwd, events, call, ok, modes, of: (e: string) => events.filter((x) => x.event === e).map((x) => x.data) };
}

describe("background task admission ownership", () => {
  it.each(["images", "mentions"] as const)("cancel during %s preparation never admits a model send", async (phase) => {
    const cwd = await tmp();
    let ready!: () => void;
    const preparation = new Promise<void>(resolve => { ready = resolve; });
    const send = vi.fn(async () => "not expected");
    const loadImages = vi.fn(async () => { await preparation; return []; });
    const expandPrompt = vi.fn(async () => { await preparation; return "expanded"; });
    const tasks = new TaskManager({ cwd, makeAgent: () => ({ send }), loadImages, expandPrompt, emit: () => {} });
    const t = tasks.create("Summarize @fixture.txt");
    if (phase === "images") tasks.setImages(t.id, [{ id: "fixture", name: "fixture.png", mime: "image/png", bytes: 5 }]);
    tasks.start(t.id);
    expect(phase === "images" ? loadImages : expandPrompt).toHaveBeenCalledOnce();
    expect(tasks.cancel(t.id).status).toBe("cancelled");
    ready();
    await tick();
    expect(send).not.toHaveBeenCalled();
    expect(tasks.get(t.id).status).toBe("cancelled");
    expect(tasks.runningCount()).toBe(0);
  });

  it("an older cancelled send may settle without changing the new run of the same task", async () => {
    const cwd = await tmp();
    const replies: ((value: string) => void)[] = [];
    const tasks = new TaskManager({
      cwd, makeAgent: () => ({ send: () => new Promise(resolve => { replies.push(resolve); }) }), emit: () => {},
    });
    const t = tasks.create("write outline");
    tasks.start(t.id);
    tasks.cancel(t.id);
    tasks.start(t.id);
    expect(replies).toHaveLength(2);
    replies[0]!("old result");
    await tick();
    expect(tasks.get(t.id)).toMatchObject({ status: "running" });
    expect(tasks.get(t.id).result).toBeUndefined();
    replies[1]!("new result");
    await until(() => tasks.runningCount() === 0);
    expect(tasks.get(t.id)).toMatchObject({ status: "done", result: "new result" });
  });

  it("only releases a cancelled provider slot after the pending request settles", async () => {
    const cwd = await tmp();
    const releases: ((reason: Error) => void)[] = [];
    const tasks = new TaskManager({
      cwd, max: 1,
      makeAgent: () => ({ send: () => new Promise((_, reject) => { releases.push(reject); }), abort: () => {} }),
      emit: () => {},
    });
    const a = tasks.create("one"), b = tasks.create("two");
    tasks.start(a.id);
    expect(tasks.cancel(a.id).status).toBe("cancelled");
    expect(tasks.runningCount()).toBe(1);
    expect(() => tasks.start(b.id)).toThrow(/Too many tasks/);
    expect(releases).toHaveLength(1);
    releases[0]!(new Error("Cancelled"));
    await until(() => tasks.runningCount() === 0);
    expect(tasks.start(b.id).status).toBe("running");
    tasks.cancel(b.id);
    releases[1]!(new Error("Cancelled"));
    await until(() => tasks.runningCount() === 0);
    expect(tasks.get(b.id).status).toBe("cancelled");
  });
});

it("retracts only discarded stream text from the task log and its saved copy", async () => {
  const s = await setup(h => ({ send: async () => {
    h.onDelta({ type: "text", text: "Accepted outline. " });
    h.onToolStart("read_file", { path: "fixture.txt" }, "accepted");
    h.onToolEnd("read_file", { path: "fixture.txt" }, { ok: true, ms: 10 }, "accepted");
    h.onDelta({ type: "text", text: "Discarded stream draft. ".repeat(1000) });
    h.onUsage(); // a discarded reply may still report billing; not a text commit
    h.onDelta({ type: "reset" });
    h.onDelta({ type: "reset" });
    h.onDelta({ type: "text", text: "Replacement text." });
    return "Replacement text.";
  } }));
  try {
    const { id } = await s.ok("tasks.create", { prompt: "Write an outline" });
    await s.ok("tasks.start", { id });
    await until(() => s.rpc.tasks.runningCount() === 0);
    const final = "Accepted outline. Replacement text.";
    expect(await s.ok("tasks.get", { id })).toMatchObject({ output: final, outputRevision: 4 });
    const output = s.of("task.output");
    expect(output.filter(e => e.replace)).toEqual([{ taskId: id, text: "Accepted outline. ", replace: true, revision: 3 }]);
    expect(output.at(-1)).toEqual({ taskId: id, text: "Replacement text.", revision: 4 });
    await until(async () => { try {
      const stored = JSON.parse(await readFile(join(s.cwd, ".coatcard", "tasks.json"), "utf8")).tasks[0];
      return stored.status === "done" && stored.output === final && stored.outputRevision === 4;
    } catch { return false; } });
  } finally { await s.rpc.shutdown(); }
});

describe("background checklist completion", () => {
  const todos = (completed = 0) => Array.from({ length: 19 }, (_, i) => ({
    content: i === 18 ? "Assemble and verify the PDF" : "Draft section " + (i + 1),
    status: i < completed ? "completed" as const : "pending" as const,
  }));
  const prompt = "# Master Prompt: Complete Java Programming Notes\nDevelop the lessons and examples.\n\n" +
    "Where file-generation capabilities are available, export the main notes into:\n\n- Professionally formatted PDF\n- Editable Word document";

  it("reaches 19/19 through Tasks Start and verifies the generated file after a plan-only reply", async () => {
    const work = vi.fn<(step: number) => void>();
    const calls = (id: string, name: string, args: Record<string, unknown>): Message => ({
      role: "model", parts: [{ type: "call", id, name, args }],
    });
    const words = (text: string): Message => ({ role: "model", parts: [{ type: "text", text }] });
    const replies = [calls("plan", "todo_write", { todos: todos() }), words("The plan is ready. Waiting to start.")];
    for (let i = 1; i <= 19; i++) {
      replies.push(calls("work-" + i, "write_section", { step: i }), calls("todo-" + i, "todo_write", { todos: todos(i) }),
        words(i < 19 ? "I finished this step. Ready to proceed." : "All chapters were assembled."));
    }
    const generate = vi.fn(async () => replies.shift()!);
    const s = await setup(h => new Agent({
      model: { generate }, permissions: new Permissions(h.ask), system: "", ctx: { cwd: h.cwd },
      tools: new ToolRegistry([{
        name: "write_section", description: "Synthetic fixture writer", risk: "read", schema: z.object({ step: z.number() }),
        async run({ step }) {
          work(step);
          if (step === 19) {
            for (const name of ["finished-notes.pdf", "finished-notes.docx"]) {
              await writeFile(join(h.cwd, name), "synthetic artifact for the receipt test");
              h.onOfficeArtifact((await readOfficeArtifactReceipt(h.cwd, name))!);
            }
          }
          return "Fixture section processed";
        },
      }]),
      onTodos: h.onTodos, onText: h.onText, onToolStart: h.onToolStart, onToolEnd: h.onToolEnd,
    }));
    try {
      const { id } = await s.ok("tasks.create", { prompt });
      await s.ok("tasks.start", { id });
      await until(() => s.rpc.tasks.runningCount() === 0);
      const task = await s.ok("tasks.get", { id });
      expect(task).toMatchObject({ status: "done", todos: todos(19),
        officeOutput: { verified: ["finished-notes.pdf", "finished-notes.docx"], missing: [] } });
      expect(task.result).toContain("19 of 19");
      expect(task.output).not.toContain("Waiting to start");
      expect(work.mock.calls.map(([step]) => step)).toEqual(Array.from({ length: 19 }, (_, i) => i + 1));
      expect(s.of("task.update").filter(e => e.task.id === id && e.task.status === "done")).toHaveLength(1);
    } finally { await s.rpc.shutdown(); }
  });

  it("keeps pending items and reports missing Office files even if a task agent claims success", async () => {
    const send = vi.fn();
    const s = await setup(h => ({ send: send.mockImplementation(async () => {
      h.onTodos(todos());
      return "The PDF is done!";
    }) }));
    try {
      const { id } = await s.ok("tasks.create", { prompt });
      await s.ok("tasks.start", { id });
      await until(() => s.rpc.tasks.runningCount() === 0);
      const task = await s.ok("tasks.get", { id });
      expect(task).toMatchObject({ status: "failed", todos: todos(),
        officeOutput: { verified: [], missing: ["PDF", "DOCX"] } });
      expect(task.result).toContain("0 of 19");
      expect(send).toHaveBeenCalledOnce();
    } finally { await s.rpc.shutdown(); }
  });

  it("leaves explicit plan-only tasks alone but repairs an older false Done label", async () => {
    const cwd = await tmp();
    const storage = join(cwd, ".coatcard");
    await mkdir(storage);
    const saved = (id: string, text: string) => ({
      id, title: id, prompt: text, status: "done", mode: "allow-all", finishedAt: "2026-01-01T00:00:08Z",
      createdAt: "2026-01-01T00:00:00Z", output: "original notes", todos: todos(), steps: [],
    });
    await writeFile(join(storage, "tasks.json"), JSON.stringify({ tasks: [saved("execute", prompt), saved("plan", "Make a 19-step plan for a Java book")] }));
    const send = vi.fn();
    const tasks = new TaskManager({ cwd, makeAgent: () => ({ send }), emit: () => {} });
    await tasks.load(cwd);
    expect(tasks.get("execute")).toMatchObject({ status: "failed", todos: todos(), output: "original notes",
      finishedAt: "2026-01-01T00:00:08Z", result: expect.stringContaining("0 of 19") });
    expect(tasks.get("plan").status).toBe("done");
    expect(send).not.toHaveBeenCalled();
  });

  it("respects an explicit stop after planning rather than automatically running the next step", async () => {
    const send = vi.fn();
    const s = await setup(h => ({ send: send.mockImplementation(async () => {
      h.onTodos(todos());
      return "Plan ready for review";
    }) }));
    try {
      const { id } = await s.ok("tasks.create", { prompt: "Create the Java book, but stop after the first planning step." });
      await s.ok("tasks.start", { id });
      await until(() => s.rpc.tasks.runningCount() === 0);
      expect(await s.ok("tasks.get", { id })).toMatchObject({ status: "failed", todos: todos() });
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.any(String), undefined);
    } finally { await s.rpc.shutdown(); }
  });
});

describe("requested Office task outputs", () => {
  it("marks a model-only completion unverified even when a preexisting file has the requested name", async () => {
    const send = vi.fn(async () => "I created brief.pdf.");
    const s = await setup(() => ({ send }));
    try {
      await writeFile(join(s.cwd, "brief.pdf"), "synthetic unrelated old file");
      const { id } = await s.ok("tasks.create", { prompt: "Create brief.pdf" });
      await s.ok("tasks.start", { id });
      await until(() => s.rpc.tasks.runningCount() === 0);
      expect(await s.ok("tasks.get", { id })).toMatchObject({ status: "failed",
        officeOutput: { verified: [], missing: ["brief.pdf"] }, result: expect.stringContaining("without verifying") });
      expect(send).toHaveBeenCalledOnce();
    } finally { await s.rpc.shutdown(); }
  });

  it("rechecks the verified file version before accepting completion", async () => {
    const s = await setup(h => ({ send: async () => {
      const path = join(h.cwd, "brief.pdf");
      await writeFile(path, "synthetic verified version");
      h.onOfficeArtifact((await readOfficeArtifactReceipt(h.cwd, "brief.pdf"))!);
      await writeFile(path, "synthetic externally changed version of a different length");
      return "Mocked task reply";
    } }));
    try {
      const { id } = await s.ok("tasks.create", { prompt: "Create brief.pdf" });
      await s.ok("tasks.start", { id });
      await until(() => s.rpc.tasks.runningCount() === 0);
      expect(await s.ok("tasks.get", { id })).toMatchObject({ status: "failed", officeOutput: { verified: [], missing: ["brief.pdf"] } });
    } finally { await s.rpc.shutdown(); }
  });

  it("uses only current-run matching receipts and never counts an earlier run's file", async () => {
    let attempt = 0;
    const s = await setup(h => ({ send: async () => {
      const name = ++attempt === 1 ? "brief.pdf" : "other.pdf";
      await writeFile(join(h.cwd, name), "synthetic mocked writer output");
      h.onOfficeArtifact((await readOfficeArtifactReceipt(h.cwd, name))!);
      return "Mocked task reply";
    } }));
    try {
      const { id } = await s.ok("tasks.create", { prompt: "Create brief.pdf" });
      const run = async () => { await s.ok("tasks.start", { id }); await until(() => s.rpc.tasks.runningCount() === 0); return s.ok("tasks.get", { id }); };
      expect(await run()).toMatchObject({ status: "done", officeOutput: { verified: ["brief.pdf"], missing: [] } });
      expect(await run()).toMatchObject({ status: "failed", officeOutput: { verified: [], missing: ["brief.pdf"] } });
      expect(attempt).toBe(2);
    } finally { await s.rpc.shutdown(); }
  });
});

describe("background provider task failures", () => {
  it.each([
    { status: 429, code: "DAILY_LIMIT_EXCEEDED", retryAfterMs: 240_000, title: "Daily quota reached", kind: "models_quota", hint: "~4 min" },
    { status: 503, code: "MAINTENANCE_MODE", retryAfterMs: 120_000, title: "AiMagic maintenance", kind: "models_overloaded", hint: "~2 min" },
    { status: 504, code: "DEADLINE_EXCEEDED", title: "Took too long", kind: "timeout", hint: "Try again" },
    { status: 502, code: "UNRECOGNIZED_PROVIDER_ERROR", title: "Something went wrong", kind: "unknown", hint: "Review what completed" },
  ])("keeps safe recovery information for $code", async ({ title, hint, kind, ...provider }) => {
    const s = await setup(() => ({ send: async () => {
      throw Object.assign(new Error("Synthetic internal provider explanation"), { ...provider, requestId: "support-fixture-123" });
    } }));
    try {
      const { id } = await s.ok("tasks.create", { prompt: "Write an outline" });
      await s.ok("tasks.start", { id });
      await until(() => s.rpc.tasks.runningCount() === 0);
      const task = await s.ok("tasks.get", { id });
      expect(task).toMatchObject({ status: "failed", error: { title, kind, hint: expect.stringContaining(hint),
        requestId: "support-fixture-123", ...(provider.retryAfterMs ? { retryAfterMs: provider.retryAfterMs } : {}) } });
      expect(task.error.detail).toBeUndefined();
      expect(JSON.stringify(task)).not.toContain("Synthetic internal provider explanation");
    } finally { await s.rpc.shutdown(); }
  });
});

describe("background task required context", () => {
  it("blocks a partially missing image batch and admits it only after explicit retry with all images", async () => {
    const cwd = await tmp();
    const send = vi.fn(async () => "done");
    const refs = ["one", "two"].map(id => ({ id, name: id + ".png", mime: "image/png", bytes: 2 }));
    const parts = refs.map(ref => ({ type: "image" as const, ref: ref.id, mime: ref.mime, data: "AAA=" }));
    const loadImages = vi.fn().mockResolvedValueOnce(parts.slice(0, 1)).mockResolvedValueOnce(parts);
    const tasks = new TaskManager({ cwd, makeAgent: () => ({ send }), loadImages, emit: () => {} });
    const t = tasks.create("describe both images");
    tasks.setImages(t.id, refs);
    tasks.start(t.id);
    await until(() => tasks.runningCount() === 0);
    expect(tasks.get(t.id)).toMatchObject({ status: "failed", preflight: "images", images: refs,
      result: expect.stringContaining("No model request was sent") });
    expect(send).not.toHaveBeenCalled();
    tasks.start(t.id);
    await until(() => tasks.runningCount() === 0);
    expect(send).toHaveBeenCalledExactlyOnceWith("describe both images", expect.objectContaining({ images: parts }));
    expect(tasks.get(t.id)).toMatchObject({ status: "done", result: "done" });
    expect(tasks.get(t.id).preflight).toBeUndefined();
  });

  it("keeps an unreadable mention task unsent, then accepts an explicit retry after restore", async () => {
    const send = vi.fn(async () => "done");
    const s = await setup(() => ({ send }));
    try {
      const original = "Summarize @fixture.txt";
      const { id } = await s.ok("tasks.create", { prompt: original });
      await s.ok("tasks.start", { id });
      await until(() => s.rpc.tasks.runningCount() === 0);
      expect(await s.ok("tasks.get", { id })).toMatchObject({ status: "failed", preflight: "mentions",
        prompt: original, result: expect.stringContaining("removed or replaced") });
      expect(send).not.toHaveBeenCalled();
      await writeFile(join(s.cwd, "fixture.txt"), "Synthetic restored notes");
      expect(send).not.toHaveBeenCalled();
      await s.ok("tasks.start", { id });
      await until(() => s.rpc.tasks.runningCount() === 0);
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Synthetic restored notes"), expect.objectContaining({ finishChecklist: "new" }));
      expect(await s.ok("tasks.get", { id })).toMatchObject({ status: "done", prompt: original });
    } finally { await s.rpc.shutdown(); }
  });
});

describe("tasks.* CRUD", () => {
  it("create (queued) -> start -> streams step/output -> done; get returns log; list is summary only", async () => {
    let seen: any;
    const s = await setup((h) => {
      seen = h;
      return { send: async (prompt) => {
        h.onToolStart("read_file", { path: "a.txt" }, "c1");
        h.onToolEnd("read_file", { path: "a.txt" }, { ok: true, ms: 5 }, "c1");
        h.onDelta({ type: "text", text: "hello " });
        h.onText("world");
        return `done: ${prompt}`;
      } };
    });
    const c = await s.ok("tasks.create", { prompt: "  summarize a.txt " });
    expect(c.task).toMatchObject({ status: "queued", prompt: "summarize a.txt", title: "summarize a.txt" });
    expect((await s.ok("tasks.list"))[0]).toMatchObject({ id: c.id, status: "queued", stepCount: 0 });
    expect((await s.ok("tasks.list"))[0].steps).toBeUndefined();

    await s.ok("tasks.start", { id: c.id });
    await until(async () => (await s.ok("tasks.get", { id: c.id })).status === "done");
    const t = await s.ok("tasks.get", { id: c.id });
    expect(t.result).toBe("done: summarize a.txt");
    expect(t.output).toBe("hello world");
    expect(t.steps).toMatchObject([{ id: "c1", name: "read_file", summary: "path=a.txt", status: "done", ms: 5 }]);
    expect(s.of("task.step").map((e) => [e.taskId, e.step.status])).toEqual([[c.id, "running"], [c.id, "done"]]);
    expect(s.of("task.output").map((e) => e.text)).toEqual(["hello ", "world"]);
    expect(s.of("task.update").map((e) => e.task.status)).toEqual(["queued", "running", "done"]);
    expect(seen.taskId).toBe(c.id);
    // persisted with log
    await until(async () => { try { return JSON.parse(await readFile(join(s.cwd, ".coatcard", "tasks.json"), "utf8")).tasks[0].status === "done"; } catch { return false; } });
  });

  it("validates, renames, deletes (cancelling a running task and its approvals), caps concurrency at 3", async () => {
    const asks: any[] = [];
    const aborted: number[] = [];
    const s = await setup((h) => {
      asks.push(h.ask);
      return { abort: () => aborted.push(1), send: () => new Promise<string>(() => {}) };
    });
    expect((await s.call("tasks.create", { prompt: "" })).error).toMatch(/invalid params/);
    expect((await s.call("tasks.start", { id: "nope" })).error).toMatch(/unknown task/);
    const ids: string[] = [];
    for (const p of ["a", "b", "c", "d"]) ids.push((await s.ok("tasks.create", { prompt: p, title: `T-${p}` })).id);
    for (const id of ids.slice(0, 3)) await s.ok("tasks.start", { id });
    expect((await s.call("tasks.start", { id: ids[3] })).error).toMatch(/Too many tasks/);
    expect((await s.call("tasks.start", { id: ids[0] })).error).toMatch(/already running/);
    expect((await s.ok("tasks.rename", { id: ids[3], title: "renamed" })).task.title).toBe("renamed");

    // approval is tagged and flips the task to waiting-input; delete cancels everything
    const p = asks[0]({ name: "write_file", risk: "write" }, { path: "x" });
    expect(s.of("permission.request")[0].taskId).toBe(ids[0]);
    expect((await s.ok("tasks.get", { id: ids[0] })).status).toBe("waiting-input");
    await s.ok("tasks.delete", { id: ids[0] });
    expect(await p).toBe("deny");
    expect(s.of("permission.cancel").length).toBe(1);
    expect(aborted.length).toBe(1);
    expect((await s.ok("tasks.list")).some((t: any) => t.id === ids[0])).toBe(false);
    // Its fake provider never settles after abort: cancelled UI does not free a remote slot.
    expect((await s.call("tasks.start", { id: ids[3] })).error).toMatch(/Too many tasks/);
    // cancel a queued task
    const q = (await s.ok("tasks.create", { prompt: "q" })).id;
    expect((await s.ok("tasks.cancel", { id: q })).task.status).toBe("cancelled");
    s.rpc.shutdown();
  });

  it("cancels only its own task approval and rejects duplicate or stale replies", async () => {
    const asks = new Map<string, Parameters<NonNullable<Deps["makeTaskAgent"]>>[0]["ask"]>();
    const s = await setup((h) => {
      asks.set(h.taskId, h.ask);
      return { send: () => new Promise<string>(() => {}) };
    });
    try {
      const first = (await s.ok("tasks.create", { prompt: "edit a.txt" })).id;
      const second = (await s.ok("tasks.create", { prompt: "edit b.txt" })).id;
      await s.ok("tasks.start", { id: first });
      await s.ok("tasks.start", { id: second });

      const tool = { name: "write_file", risk: "write" } as const;
      const a = asks.get(first)!(tool, { path: "a.txt" });
      const b = asks.get(second)!(tool, { path: "b.txt" });
      const aCard = s.of("permission.request").find((event) => event.taskId === first);
      const bCard = s.of("permission.request").find((event) => event.taskId === second);
      expect((await s.ok("tasks.get", { id: first })).status).toBe("waiting-input");
      expect((await s.ok("tasks.get", { id: second })).status).toBe("waiting-input");

      await s.ok("tasks.cancel", { id: first });
      expect(await a).toBe("deny");
      expect(s.of("permission.cancel")).toEqual([{ id: aCard.id }]);
      expect((await s.ok("tasks.get", { id: first })).status).toBe("cancelled");
      expect((await s.call("permission.reply", { id: aCard.id, decision: "allow" })).error).toMatch(/unknown permission id/);
      expect((await s.ok("tasks.get", { id: second })).status).toBe("waiting-input");

      await s.ok("permission.reply", { id: bCard.id, decision: "allow" });
      expect(await b).toBe("allow");
      expect((await s.ok("tasks.get", { id: second })).status).toBe("running");
      expect((await s.call("permission.reply", { id: bCard.id, decision: "allow" })).error).toMatch(/unknown permission id/);
    } finally {
      await s.rpc.shutdown();
      await s.rpc.tasks.flush();
    }
  });

  it("a finished task can be re-run with a fresh log; legacy task.run still works", async () => {
    let n = 0;
    const s = await setup((h) => ({ send: async () => { h.onText(`run${++n}`); return `r${n}`; } }));
    const { id } = await s.ok("tasks.create", { prompt: "go" });
    await s.ok("tasks.run", { id });
    await until(async () => (await s.ok("tasks.get", { id })).status === "done");
    await s.ok("tasks.start", { id });
    await until(async () => (await s.ok("tasks.get", { id })).result === "r2");
    expect((await s.ok("tasks.get", { id })).output).toBe("run2");
    const legacy = await s.ok("task.run", { text: "old api" });
    await until(async () => (await s.ok("tasks.get", { id: legacy.id })).status === "done");
  });

  it("plan mode: the task agent gets a plan-mode controller and plan reviews are tagged with taskId", async () => {
    let h0: any;
    const s = await setup((h) => { h0 = h; return { send: () => new Promise<string>(() => {}) }; }, "plan");
    await s.ok("mode.set", { mode: "plan" });
    const { id } = await s.ok("tasks.create", { prompt: "refactor" });
    await s.ok("tasks.start", { id });
    await until(() => !!h0);
    expect(h0.modes.get()).toBe("plan");
    void h0.reviewPlan("1. do things");
    await until(() => s.of("plan.request").length === 1);
    expect(s.of("plan.request")[0].taskId).toBe(id);
    expect((await s.ok("tasks.get", { id })).status).toBe("waiting-input");
    await s.ok("plan.reply", { id: s.of("plan.request")[0].id, decision: "reject" });
    await until(async () => (await s.ok("tasks.get", { id })).status === "running");
    s.rpc.shutdown();
  });

  it("orphaned active tasks fail on reload; queued ones survive", async () => {
    const s = await setup(() => ({ send: () => new Promise<string>(() => {}) }));
    const a = (await s.ok("tasks.create", { prompt: "q" })).id;
    const b = (await s.ok("tasks.create", { prompt: "r" })).id;
    await s.ok("tasks.start", { id: b });
    await s.rpc.tasks.flush();
    await tick(50);
    await until(async () => JSON.parse(await readFile(join(s.cwd, ".coatcard", "tasks.json"), "utf8").catch(() => "{}")).tasks?.some((x: any) => x.status === "running"));
    await s.rpc.tasks.load(s.cwd);
    const l = s.rpc.tasks.list();
    expect(l.find((t) => t.id === a)!.status).toBe("queued");
    expect(l.find((t) => t.id === b)!.status).toBe("failed");
  });
});

describe("memory.* RPC", () => {
  it("list/add/update/delete, refuses secrets", async () => {
    const s = await setup(undefined);
    expect((await s.ok("memory.list")).memories).toEqual([]);
    const { memory } = await s.ok("memory.add", { text: "I prefer tabs", tags: ["Style"] });
    expect(memory).toMatchObject({ text: "I prefer tabs", source: "user", tags: ["style"] });
    expect((await s.call("memory.add", { text: "my password is hunter2hunter2" })).error).toMatch(/secret/);
    await s.ok("memory.update", { id: memory.id, text: "I prefer spaces" });
    expect((await s.ok("memory.list")).memories[0].text).toBe("I prefer spaces");
    await s.ok("memory.delete", { id: memory.id });
    expect((await s.call("memory.delete", { id: memory.id })).error).toMatch(/unknown/);
  });
});
