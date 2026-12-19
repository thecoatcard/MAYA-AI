import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Agent, Permissions, ToolRegistry, type ModelProvider } from "@coatcard/core";
import { fsTools } from "@coatcard/tools-fs";
import { Rpc, type AgentHandlers } from "./rpc.js";
import { Workspace } from "./workspace.js";
import { buildChatFilePilotRegistry, chatFilePilotEnabled } from "./chat-file-pilot.js";
import { WorkspaceRunLedger } from "./workspace-run-ledger.js";

// These RPC fixtures do real Windows I/O, including journal flushes.
const waitForFilePilot = (assertion: () => void) => vi.waitFor(assertion, { timeout: 10_000 });

const clean: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const fn of clean.splice(0).reverse()) await fn(); });

async function setup(enabled = true, request = "edit_file", durable = true, interrupted = false) {
  const root = await mkdtemp(join(tmpdir(), "maya-chat-file-pilot-"));
  clean.push(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const cwd = join(root, "project");
  const userData = join(root, "user-data");
  await mkdir(cwd); await mkdir(userData);
  const file = join(cwd, "note.txt"), other = join(cwd, "other.txt");
  await writeFile(file, "before\n");
  await writeFile(other, "untouched\n");
  if (interrupted) {
    await new WorkspaceRunLedger({ root: cwd, userData }).begin({
      runId: "interrupted-fixture", callId: "call-fixture", surface: "chat", operation: "edit",
    });
  }
  const events: { name: string; data: any }[] = [];
  let offered: string[] = [];
  let toolResult: unknown;
  let rootHandlers: AgentHandlers | undefined;
  const rpc = new Rpc({
    env: { COATCARD_USER_DATA: userData, COATCARD_RAG: "off", COATCARD_NATIVE_DESKTOP: "1", ...(enabled ? { COATCARD_DESKTOP_FILE_PILOT: "1" } : {}), ...(durable ? { COATCARD_DESKTOP_DURABLE_PILOT: "1" } : {}) },
    workspace: new Workspace({ cwd, explicit: true }),
    makeAgent(h) {
      rootHandlers = h;
      let step = 0;
      const model: ModelProvider = { generate: async ({ tools, messages }) => {
        if (step++ === 0) {
          offered = tools.map((tool) => tool.name);
          return { role: "model", parts: [{ type: "call", id: "edit-1", name: request, args: { path: "note.txt", old_string: "before", new_string: "after" } }] };
        }
        toolResult = messages.at(-1)?.parts[0];
        return { role: "model", parts: [{ type: "text", text: "Finished" }] };
      } };
      return new Agent({
        model, tools: h.executeTool ? buildChatFilePilotRegistry() : new ToolRegistry(fsTools), system: "", fastPath: false, compaction: false,
        ctx: { cwd }, executeTool: h.executeTool,
        permissions: new Permissions(h.ask as any, ["read"], { cwd, modes: h.modes }),
      });
    },
    async startVoice() { return { sendAudio() {}, sendText() {}, close() {} }; },
  }, (name, data) => events.push({ name, data }));
  clean.push(() => rpc.shutdown());
  const call = (method: string, params?: Record<string, unknown>) => rpc.handle({ method, params });
  const event = async (name: string) => {
    await waitForFilePilot(() => expect(events.some((e) => e.name === name)).toBe(true));
    return events.find((e) => e.name === name)!.data;
  };
  return { call, file, other, event, events, handlers: () => rootHandlers, offered: () => offered, result: () => toolResult };
}

describe("desktop Chat file pilot", () => {
  it("requires explicit native desktop opt-in; disabled Chat gets no execution hook", async () => {
    expect(chatFilePilotEnabled({ COATCARD_DESKTOP_FILE_PILOT: "1" })).toBe(false);
    expect(chatFilePilotEnabled({ COATCARD_NATIVE_DESKTOP: "1" })).toBe(false);
    const s = await setup(false);
    await s.call("chat.send", { text: "Edit the fixture" });
    const req = await s.event("permission.request");
    expect(s.handlers()?.executeTool).toBeUndefined();
    expect(req.fileDiff).toBeUndefined();
    await s.call("permission.reply", { id: req.id, decision: "deny" });
    await s.event("chat.done");
    expect(await readFile(s.file, "utf8")).toBe("before\n");
  });

  it.each(["bash", "todo_write", "mcp__unregistered", "spawn_agent"])("does not advertise or execute the non-pilot tool %s", async (name) => {
    const s = await setup(true, name);
    await s.call("mode.set", { mode: "allow-all" });
    await s.call("chat.send", { text: "Try an unavailable tool" });
    await s.event("chat.done");
    expect(s.offered()).toEqual(["edit_file", "read_file"]);
    expect(s.result()).toMatchObject({ type: "result", isError: true, name, output: "Tool unavailable in the workspace pilot." });
    expect(s.events.some((e) => e.name === "permission.request")).toBe(false);
    expect(await readFile(s.file, "utf8")).toBe("before\n");
  });

  it("refuses native writes when the durable ledger is not enabled", async () => {
    const s = await setup(true, "edit_file", false);
    await s.call("chat.send", { text: "Edit the fixture" });
    await s.event("chat.done");
    expect(s.events.some((e) => e.name === "permission.request" || e.name === "chat.filePilot.receipt")).toBe(false);
    expect(await readFile(s.file, "utf8")).toBe("before\n");
  });

  it("shows the complete diff, consumes only one explicit approval, and offers no in-product restore", async () => {
    const s = await setup();
    await s.call("mode.set", { mode: "allow-all" });
    await s.call("chat.send", { text: "Edit the fixture" });
    const req = await s.event("permission.request");
    expect(req.fileDiff).toEqual({ path: "note.txt", offset: 0, removed: "before", added: "after" });
    expect(req.digest).toBeUndefined();
    expect((await s.call("permission.preview", { id: req.id, patch: {} })).error).toBeTruthy();
    expect((await s.call("permission.reply", { id: req.id, decision: "allow-always" })).error).toBeTruthy();
    expect(await readFile(s.file, "utf8")).toBe("before\n");
    expect((await s.call("permission.reply", { id: req.id, decision: "allow" })).result).toEqual({ ok: true });
    const receipt = await s.event("chat.filePilot.receipt");
    await s.event("chat.done");
    expect((await s.call("permission.reply", { id: req.id, decision: "allow" })).error).toBeTruthy();
    expect(await readFile(s.file, "utf8")).toBe("after\n");
    await writeFile(s.other, "user edit\n");
    expect((await s.call("chat.filePilot.undo", { id: receipt.id })).error).toMatch(/unknown method/);
    expect(await readFile(s.file, "utf8")).toBe("after\n");
    expect(await readFile(s.other, "utf8")).toBe("user edit\n");
  });

  it("fails closed when a file changes after the card was displayed", async () => {
    const s = await setup();
    await s.call("chat.send", { text: "Edit the fixture" });
    const req = await s.event("permission.request");
    await writeFile(s.file, "user changed it\n");
    await s.call("permission.reply", { id: req.id, decision: "allow" });
    await s.event("chat.done");
    expect(await readFile(s.file, "utf8")).toBe("user changed it\n");
    expect(s.events.some((e) => e.name === "chat.filePilot.receipt")).toBe(false);
  });

  it("does not prompt or write while Chat is in plan mode", async () => {
    const s = await setup();
    await s.call("mode.set", { mode: "plan" });
    await s.call("chat.send", { text: "Edit the fixture" });
    await s.event("chat.done");
    expect(await readFile(s.file, "utf8")).toBe("before\n");
    expect(s.events.some((e) => e.name === "permission.request")).toBe(false);
  });

  it("does not supply the Chat pilot hook to the task fallback factory", async () => {
    const s = await setup();
    const created = await s.call("tasks.create", { prompt: "Edit the fixture" });
    const task = created.result as { id?: string };
    expect(task.id).toBeTruthy();
    const started = await s.call("tasks.start", { id: task.id });
    expect(started.error).toBeUndefined();
    const req = await s.event("permission.request");
    expect(s.handlers()?.executeTool).toBeUndefined();
    expect(req.taskId).toBe(task.id);
    expect(req.fileDiff).toBeUndefined();
    await s.call("permission.reply", { id: req.id, decision: "deny" });
    expect(await readFile(s.file, "utf8")).toBe("before\n");
  });

  it("withdraws approval on abort with no mutation and rejects a late reply", async () => {
    const s = await setup();
    await s.call("chat.send", { text: "Edit the fixture" });
    const req = await s.event("permission.request");
    await s.call("chat.abort");
    expect(await s.event("permission.cancel")).toEqual({ id: req.id });
    await s.event("chat.done");
    expect((await s.call("permission.reply", { id: req.id, decision: "allow" })).error).toBeTruthy();
    expect(await readFile(s.file, "utf8")).toBe("before\n");
    expect(s.events.some((e) => e.name === "chat.filePilot.receipt")).toBe(false);
  });
  it("journals approved Chat edit while omitting file contents, paths and raw call IDs", async () => {
    const s = await setup(true, "edit_file", true);
    const initial = await s.call("chat.filePilot.recovery");
    expect(initial.result).toMatchObject({ enabled: true, blocked: false, attempts: [] });
    await s.call("chat.send", { text: "Edit the fixture" });
    const req = await s.event("permission.request");
    expect((await s.call("permission.reply", { id: req.id, decision: "allow" })).error).toBeUndefined();
    const receipt = await s.event("chat.filePilot.receipt");
    await s.event("chat.done");
    expect(await readFile(s.file, "utf8")).toBe("after\n");
    expect((await s.call("chat.filePilot.undo", { id: receipt.id })).error).toMatch(/unknown method/);
    expect(await readFile(s.file, "utf8")).toBe("after\n");
    const state = await s.call("chat.filePilot.recovery");
    expect(state.result).toMatchObject({ enabled: true, blocked: false });
    const entries = (state.result as { attempts: { operation: string; status: string }[] }).attempts;
    expect(entries.map((e) => [e.operation, e.status]).sort()).toEqual([["edit", "applied"]]);
    expect(JSON.stringify(entries)).not.toMatch(/note\.txt|before|after|edit-1/);
  });

  it("surfaces a stale durable intent at startup and blocks a subsequent edit before opening an approval", async () => {
    const s = await setup(true, "edit_file", true, true);
    const state = await s.call("chat.filePilot.recovery");
    expect(state.result).toMatchObject({ enabled: true, blocked: true, attempts: [{ status: "outcome_unknown" }] });
    await s.call("chat.send", { text: "Edit the fixture" });
    await s.event("chat.done");
    expect(s.result()).toMatchObject({ type: "result", isError: true, output: expect.stringContaining("recovery is required") });
    expect(s.events.some((e) => e.name === "permission.request")).toBe(false);
    expect(await readFile(s.file, "utf8")).toBe("before\n");
  });

  it("keeps recovery disabled even when only the prior Chat pilot is enabled", async () => {
    const s = await setup(true, "edit_file", false);
    expect((await s.call("chat.filePilot.recovery")).result).toEqual({ enabled: false, blocked: false, attempts: [] });
  });
});
