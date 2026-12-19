import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Permissions, ToolRegistry } from "@coatcard/core";
import { LiveSession, type ConnectArgs, type ToolResp } from "@coatcard/voice";
import { z } from "zod";
import { Rpc } from "./rpc.js";
import { voiceFilePilotEnabled } from "./voice-file-pilot.js";
import { Workspace } from "./workspace.js";

// These RPC fixtures do real Windows I/O, including journal flushes.
const waitForFilePilot = (assertion: () => void) => vi.waitFor(assertion, { timeout: 10_000 });

const clean: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const fn of clean.splice(0).reverse()) await fn(); });

async function setup(flags: NodeJS.ProcessEnv = { COATCARD_NATIVE_DESKTOP: "1", COATCARD_DESKTOP_VOICE_FILE_PILOT: "1", COATCARD_DESKTOP_DURABLE_PILOT: "1" }) {
  const root = await mkdtemp(join(tmpdir(), "maya-voice-file-pilot-"));
  const cwd = join(root, "project"), userData = join(root, "user-data");
  const file = join(cwd, "note.txt"), sibling = join(cwd, "other.txt");
  clean.push(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  await mkdir(cwd); await mkdir(userData);
  await writeFile(file, "before\n");
  await writeFile(sibling, "leave this alone\n");

  const events: Array<{ name: string; data: any }> = [];
  const connects: ConnectArgs[] = [];
  const responses: Array<{ index: number; result: ToolResp[] }> = [];
  const legacyRun = vi.fn(async () => "legacy fixture");
  const rpc = new Rpc({
    env: { COATCARD_USER_DATA: userData, COATCARD_RAG: "off", ...flags },
    workspace: new Workspace({ cwd, explicit: true }),
    makeAgent: () => ({ send: async () => "chat fixture" }),
    async startVoice({ pilotTools, modes, events: voiceEvents }) {
      return LiveSession.start({
        keys: ["fixture-key"], models: ["fixture-model"], system: "",
        tools: new ToolRegistry([{ name: "legacy_write", description: "test only", risk: "write", schema: z.object({}), run: legacyRun }]),
        permissions: new Permissions(async () => "allow", ["read"], { modes }),
        pilotTools, events: voiceEvents, ctx: { cwd }, reconnectAfterMs: 0, maxWaitMs: 0,
        transport: async (args) => {
          const index = connects.push(args) - 1;
          return {
            sendAudio() {}, sendText() {}, close() {},
            sendToolResponses(result) { responses.push({ index, result }); },
          };
        },
      });
    },
  }, (name, data) => events.push({ name, data }));
  clean.push(() => rpc.shutdown());
  const call = (method: string, params?: Record<string, unknown>) => rpc.handle({ method, params });
  const ok = async (method: string, params?: Record<string, unknown>) => {
    const result = await call(method, params);
    expect(result.error).toBeUndefined();
    return result.result;
  };
  const of = (name: string) => events.filter((event) => event.name === name).map((event) => event.data);
  const request = async (count = 1) => {
    await waitForFilePilot(() => expect(of("permission.request")).toHaveLength(count));
    return of("permission.request")[count - 1];
  };
  const edit = (id = "edit", index = 0) => {
    connects[index].handlers.onToolCalls([{ id, name: "edit_file", args: { path: "note.txt", old_string: "before", new_string: "after" } }]);
  };
  await ok("voice.start");
  return { call, ok, file, sibling, connects, responses, legacyRun, of, request, edit, shutdown: () => rpc.shutdown() };
}

describe("desktop Voice file pilot", () => {
  it("requires its own native flag; Chat opt-in alone preserves legacy Voice", async () => {
    expect(voiceFilePilotEnabled({ COATCARD_DESKTOP_VOICE_FILE_PILOT: "1" })).toBe(false);
    expect(voiceFilePilotEnabled({ COATCARD_NATIVE_DESKTOP: "1" })).toBe(false);
    const s = await setup({ COATCARD_NATIVE_DESKTOP: "1", COATCARD_DESKTOP_FILE_PILOT: "1" });
    expect(s.connects[0].tools.map((t) => t.name)).toEqual(["legacy_write"]);
  });

  it("submits only guarded read/edit and requires exact one-time UI approval, including in allow-all", async () => {
    const s = await setup();
    expect(s.connects[0].tools.map((t) => t.name).sort()).toEqual(["edit_file", "read_file"]);
    await s.ok("mode.set", { mode: "allow-all" });
    s.connects[0].handlers.onToolCalls([
      { id: "legacy", name: "legacy_write", args: {} },
      { id: "read", name: "read_file", args: { path: "note.txt" } },
    ]);
    await waitForFilePilot(() => expect(s.responses).toMatchObject([{ index: 0, result: [
      { id: "legacy", isError: true }, { id: "read", output: "before\n" },
    ] }]));
    expect(s.legacyRun).not.toHaveBeenCalled();

    s.edit();
    const card = await s.request();
    expect(card).toMatchObject({ turnId: "voice", fileDiff: { path: "note.txt", offset: 0, removed: "before", added: "after" } });
    expect(card.digest).toBeUndefined();
    expect((await s.call("permission.reply", { id: card.id, decision: "allow-always" })).error).toBeTruthy();
    expect(await readFile(s.file, "utf8")).toBe("before\n");

    await s.ok("permission.reply", { id: card.id, decision: "allow" });
    await waitForFilePilot(() => expect(s.responses[1]?.result[0]).toMatchObject({ id: "edit", output: expect.stringContaining("Edited note.txt") }));
    expect(await readFile(s.file, "utf8")).toBe("after\n");
    expect((await s.call("permission.reply", { id: card.id, decision: "allow" })).error).toBeTruthy();
    const receipt = s.of("chat.filePilot.receipt")[0];
    expect(receipt).toMatchObject({ id: expect.any(String), path: "note.txt" });
    await writeFile(s.sibling, "user changed this\n");
    await s.ok("voice.stop");
    expect((await s.call("chat.filePilot.undo", { id: receipt.id })).error).toMatch(/unknown method/);
    expect(await readFile(s.file, "utf8")).toBe("after\n");
    expect(await readFile(s.sibling, "utf8")).toBe("user changed this\n");
  });

  it("withdraws the exact replaced generation card; a new approval can make a fresh edit", async () => {
    const s = await setup();
    s.edit("same-provider-id");
    const old = await s.request();
    s.connects[0].handlers.onGoAway();
    expect(s.of("permission.cancel")).toEqual([{ id: old.id }]);
    expect((await s.call("permission.reply", { id: old.id, decision: "allow" })).error).toBeTruthy();
    expect(await readFile(s.file, "utf8")).toBe("before\n");
    expect(s.responses).toEqual([]);
    await waitForFilePilot(() => expect(s.of("voice.reconnect")).toHaveLength(1));

    s.edit("same-provider-id", 1);
    const fresh = await s.request(2);
    expect(fresh.id).not.toBe(old.id);
    await s.ok("permission.reply", { id: fresh.id, decision: "allow" });
    await waitForFilePilot(() => expect(s.responses).toMatchObject([{ index: 1, result: [{ id: "same-provider-id", output: expect.stringContaining("Edited") }] }]));
    expect(await readFile(s.file, "utf8")).toBe("after\n");
  });

  it("invalidates stopped Voice cards and rejects late UI replies", async () => {
    const s = await setup();
    s.edit();
    const card = await s.request();
    await s.ok("voice.stop");
    expect(s.of("permission.cancel")).toEqual([{ id: card.id }]);
    expect((await s.call("permission.reply", { id: card.id, decision: "allow" })).error).toBeTruthy();
    expect(await readFile(s.file, "utf8")).toBe("before\n");
    expect(s.of("chat.filePilot.receipt")).toEqual([]);
  });

  it("withdraws a pending card across mode changes; reopening the old mode cannot revive it", async () => {
    const s = await setup();
    s.edit();
    const card = await s.request();
    await s.ok("mode.set", { mode: "plan" });
    expect(s.of("permission.cancel")).toEqual([{ id: card.id }]);
    await s.ok("mode.set", { mode: "manual" });
    expect((await s.call("permission.reply", { id: card.id, decision: "allow" })).error).toBeTruthy();
    await waitForFilePilot(() => expect(s.responses[0]?.result[0]).toMatchObject({ id: "edit", isError: true }));
    expect(await readFile(s.file, "utf8")).toBe("before\n");
    expect(s.of("chat.filePilot.receipt")).toEqual([]);
  });
  it("invalidates pending Voice authorization on sidecar shutdown", async () => {
    const s = await setup();
    s.edit();
    const card = await s.request();
    await s.shutdown();
    expect(s.of("permission.cancel")).toEqual([{ id: card.id }]);
    expect((await s.call("permission.reply", { id: card.id, decision: "allow" })).error).toBeTruthy();
    expect(await readFile(s.file, "utf8")).toBe("before\n");
    expect(s.of("chat.filePilot.receipt")).toEqual([]);
  });
  it("records approved native Voice operations through the same durable workspace status RPC when enabled", async () => {
    const s = await setup({ COATCARD_NATIVE_DESKTOP: "1", COATCARD_DESKTOP_VOICE_FILE_PILOT: "1", COATCARD_DESKTOP_DURABLE_PILOT: "1" });
    s.edit("durable-voice-fixture");
    const card = await s.request();
    await s.ok("permission.reply", { id: card.id, decision: "allow" });
    // The terminal result follows durable journal flushes and real Windows filesystem I/O.
    // Wait for the response, rather than using Vitest's one-second polling budget.
    await waitForFilePilot(() => expect(s.responses).toMatchObject([
      { index: 0, result: [{ id: "durable-voice-fixture", output: expect.stringContaining("Edited note.txt") }] },
    ]));
    expect(await readFile(s.file, "utf8")).toBe("after\n");
    const status = await s.ok("chat.filePilot.recovery");
    expect(status).toMatchObject({ enabled: true, blocked: false, attempts: [{ surface: "voice", operation: "edit", status: "applied" }] });
    expect(JSON.stringify(status)).not.toMatch(/note\.txt|before|after|durable-voice-fixture/);
  });
});
