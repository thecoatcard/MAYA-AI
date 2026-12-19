import { describe, it, expect, vi } from "vitest";
import { Agent, Permissions, ToolRegistry, type ModelProvider } from "@coatcard/core";
import { Rpc, userError, type Deps } from "./rpc.js";
import { aimagicPool } from "@coatcard/models";
import { toUiError } from "../src/lib/errors.js";

const until = async (f: () => boolean) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > 3000) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 5)); } };
const KEY = "AIzaSyA1234567890abcdefghijklmnopqrstuv";
const exhausted = () => Object.assign(new Error("All AI models are busy or out of quota right now. Try again in ~40 min."), {
  name: "ModelsUnavailableError", code: "MODELS_UNAVAILABLE",
  summary: { cause: "quota", retryAfterMs: 2_400_000, slots: 70, keys: 5, models: 14, counts: { quota: 70 } },
  detail: `gemini-3.5-flash-lite#8: quota ${KEY}, `.repeat(70),
});

function setup(err: unknown, provider?: ModelProvider) {
  const events: any[] = [];
  const model: ModelProvider = provider ?? { generate: async () => { throw err; } };
  const deps: Deps = {
    makeAgent: (h) => new Agent({ model, tools: new ToolRegistry([]), permissions: new Permissions(h.ask as any), system: "", compaction: false, ctx: { cwd: ".", ask: h.askUser }, ...(provider ? { onDelta: h.onDelta } : { onText: h.onText }) }),
    makeTaskAgent: (h) => new Agent({ model, tools: new ToolRegistry([]), permissions: new Permissions(h.ask as any), system: "", compaction: false, ctx: { cwd: ".", ask: h.askUser } }),
    startVoice: async () => ({ sendAudio() {}, sendText() {}, close: vi.fn() }),
  };
  return { rpc: new Rpc(deps, (event, data) => events.push({ event, data })), events };
}

describe("error events", () => {
  it("carries the safe existing gateway request ID through the normal streaming pool and RPC to user details, not logs", async () => {
    const requestId = "support-req-fixture";
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 503, headers: { "x-request-id": requestId } }));
      const model = aimagicPool({ token: "fixture-gateway-token", models: ["gemini-3.5-flash-lite"], fetchImpl }, { maxWaitMs: 0 });
      const s = setup(null, model);
      await s.rpc.handle({ method: "chat.send", params: { text: "fixture" } });
      await until(() => s.events.some(e => e.event === "chat.done"));
      const payload = s.events.find(e => e.event === "error").data;
      expect(payload.error.requestId).toBe(requestId);
      expect(toUiError(payload).requestId).toBe(requestId);
      expect(payload.message).not.toContain(requestId);
      expect(JSON.stringify(log.mock.calls)).not.toContain(requestId);
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(fetchImpl.mock.calls[0][0]).toMatch(/\/v1\/generate\/stream$/);
    } finally {
      log.mockRestore();
    }
  });

  it("omits support IDs on cancellation and rejects unsafe values", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(userError(Object.assign(new DOMException("Cancelled", "AbortError"), { requestId: "safe-id" })).requestId).toBeUndefined();
      expect(userError(Object.assign(new Error("gone"), { requestId: "Bearer unsafe" })).requestId).toBeUndefined();
      expect(toUiError({ error: { title: "Error", message: "gone", requestId: "Bearer unsafe" } }).requestId).toBeUndefined();
    } finally {
      log.mockRestore();
    }
  });
  it("chat failure emits a compact structured error, then chat.done", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const s = setup(exhausted());
    await s.rpc.handle({ method: "chat.send", params: { text: "go" } });
    await until(() => s.events.some((e) => e.event === "chat.done"));
    const e = s.events.find((x) => x.event === "error").data;
    expect(e.error).toMatchObject({ kind: "models_quota", retryable: true, retryAfterMs: 2_400_000 });
    expect(e.message.length).toBeLessThan(200);
    const all = JSON.stringify(s.events);
    expect(all).not.toContain(KEY);
    expect(all).not.toMatch(/flash-lite#8/);
    expect(s.events.findIndex((x) => x.event === "error")).toBeLessThan(s.events.findIndex((x) => x.event === "chat.done"));
  });
  it("userError redacts keys and truncates unknown failures", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const u = userError(new Error(`kaboom ${KEY} `.repeat(100)));
    expect(JSON.stringify(u)).not.toContain(KEY);
    expect(u.message.length).toBeLessThan(320);
    expect((u.detail ?? "").length).toBeLessThanOrEqual(220);
  });
});
