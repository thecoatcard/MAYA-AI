import { afterEach, describe, expect, it, vi } from "vitest";
import { describeError, redactSecrets, type GenerateRequest } from "@coatcard/core";
import {
  aimagicModel, createInstallationSession, getMe, getQuota, logoutInstallationSession, refreshInstallationSession,
} from "./aimagic.js";
import { aimagicPool } from "./pool.js";

const token = "fixture-secret-token";
const req: GenerateRequest = {
  system: "x".repeat(32_768), tools: [],
  messages: [{ role: "user", parts: [{ type: "text", text: "ping" }] }],
};
const frame = (parts: unknown[], finishReason?: string) =>
  "data: " + JSON.stringify({ candidates: [{ content: { parts }, finishReason }] }) + "\r\n\r\n";
const pong = frame([{ text: "pong" }], "STOP");
const ok = (stream: boolean) => stream ? new Response(pong) : Response.json({ text: "pong" });
const legacy = { code: "FST_ERR_VALIDATION", message: "body/systemInstruction must NOT have more than 8192 characters" };

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe("AiMagic model contract", () => {
  it.each([true, false])("learns an old deployment's length limit only after pre-admission validation, stream=%s", async stream => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(Response.json(legacy, { status: 400 }))
      .mockResolvedValueOnce(ok(stream)).mockResolvedValueOnce(ok(stream));
    const model = aimagicModel({ token, fetchImpl });
    const run = () => stream ? model.stream!(req, vi.fn()) : model.generate(req);
    await run();
    await run();
    const bodies = fetchImpl.mock.calls.map(([, options]) => JSON.parse(options.body));
    expect(bodies.map(b => b.systemInstruction.length)).toEqual([32768, 8192, 8192]);
    for (const body of bodies) expect(body).toEqual({ systemInstruction: body.systemInstruction, parts: [{ text: "ping" }] });
    expect(fetchImpl.mock.calls[0][1].signal).toBe(fetchImpl.mock.calls[1][1].signal);
  });

  it("clips on a Unicode boundary, keeps the full 200-message history and rejects overflow locally", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(ok(false));
    const model = aimagicModel({ token, fetchImpl, systemInstructionMaxChars: 8192 });
    const messages = Array.from({ length: 201 }, () => req.messages[0]);
    await model.generate({ ...req, messages, system: "x".repeat(8191) + "😀" });
    const body = JSON.parse(fetchImpl.mock.calls[0][1].body);
    expect(body.systemInstruction).toBe("x".repeat(8191));
    expect(body.history).toHaveLength(200);
    await expect(model.generate({ ...req, messages: [...messages, ...req.messages] })).rejects.toMatchObject({ code: "HISTORY_TOO_LONG" });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it.each([[400, "BAD_REQUEST"], [413, "FST_ERR_CTP_BODY_TOO_LARGE"], [503, "MAINTENANCE_MODE"], [503, "GENERATION_DISABLED"], [503, "SERVICE_STARTING"]] as const)(
    "does not replay HTTP %i %s or trust echoed diagnostics", async (status, code) => {
      const fetchImpl = vi.fn(async () => Response.json({ ...legacy, code, error: "private prompt " + token }, { status }));
      const model = aimagicPool({ token, models: ["a", "b"], fetchImpl });
      const err = await model.generate(req).catch(e => e);
      expect(err).toMatchObject({ status, code });
      expect(err.message).not.toContain("private prompt");
      expect(fetchImpl).toHaveBeenCalledOnce();
    },
  );

  it("retains fallback on a rejected model name", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(Response.json({ code: "INVALID_MODEL" }, { status: 400 }))
      .mockResolvedValueOnce(ok(false));
    await aimagicPool({ token, models: ["a", "b"], fetchImpl }).generate(req);
    expect(fetchImpl.mock.calls.map(([, init]) => JSON.parse(init.body).model)).toEqual(["a", "b"]);
  });

  it("preserves unknown 429s, both Retry-After formats, and gives reset_in_seconds precedence", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T00:00:00Z"));
    for (const [retry, body, retryAfterMs] of [["12", "<html>private</html>", 12000],
      ["Sat, 12 Dec 2026 00:00:30 GMT", "{}", 30000], ["12", '{"reset_in_seconds":7,"limit":null}', 7000]] as const) {
      const fetchImpl = vi.fn(async () => new Response(body, { status: 429, headers: { "Retry-After": retry } }));
      const pool = aimagicPool({ token, models: ["a", "b"], fetchImpl });
      const error = await pool.stream!(req, vi.fn()).catch(e => e);
      expect(error).toMatchObject({ status: 429, retryAfterMs, limit: undefined });
      expect(describeError(error)).toMatchObject({ title: "Rate limit reached", retryAfterMs });
      expect(fetchImpl).toHaveBeenCalledOnce();
    }
  });

  it("preserves the deadline even with an external cancellation signal", async () => {
    const deadline = new AbortController();
    const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const caller = new AbortController();
    const reason = new DOMException("Timed out", "TimeoutError");
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      deadline.abort(reason);
      init?.signal?.throwIfAborted();
      return Response.json({});
    });
    await expect(getQuota({ token, fetchImpl, signal: caller.signal })).rejects.toBe(reason);
    expect(timer).toHaveBeenCalledWith(15000);
    caller.abort();
    await expect(getMe({ token, fetchImpl, signal: caller.signal })).rejects.toBe(caller.signal.reason);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("retains split UTF-8 and final usage, ignoring heartbeats and metadata for first-token timing", async () => {
    const onFirstChunk = vi.fn();
    const events = ': keepalive\r\n\r\ndata: {"usageMetadata":{}}\r\n\r\n' +
      frame([{ text: "😀" }], "STOP") + 'data: {"usageMetadata":{"promptTokenCount":21}}';
    const body = new ReadableStream({ start(c) {
      for (const byte of new TextEncoder().encode(events)) c.enqueue(Uint8Array.of(byte));
      c.close();
    } });
    const model = aimagicModel({ token, fetchImpl: async () => new Response(body) });
    const reply = await model.stream!({ ...req, onFirstChunk }, vi.fn());
    expect(reply.parts).toEqual([{ type: "text", text: "😀" }]);
    expect(reply.usage?.inputTokens).toBe(21);
    expect(onFirstChunk).toHaveBeenCalledOnce();
  });

  it("cancels and releases a pending reader on caller abort, preserving the reason", async () => {
    const cancel = vi.fn();
    const caller = new AbortController();
    const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(frame([{ text: "first" }]))); }, cancel });
    const model = aimagicModel({ token, fetchImpl: async () => new Response(body) });
    const reason = new Error("Stopped");
    await expect(model.stream!({ ...req, signal: caller.signal }, () => caller.abort(reason))).rejects.toBe(reason);
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  });

  it.each([[frame([{ text: "partial" }]), "STREAM_INTERRUPTED"],
    [frame([{ functionCall: { name: "", args: [] } }]), "INVALID_STREAM"],
    ['data: {"error":"private upstream diagnostics","code":"STREAM_IDLE_TIMEOUT"}', "STREAM_IDLE_TIMEOUT"]] as const)(
    "rejects unfinished or invalid streams", async (data, code) => {
      const model = aimagicModel({ token, fetchImpl: async () => new Response(data) });
      const error = await model.stream!(req, vi.fn()).catch(e => e);
      expect(error.code).toBe(code);
      expect(error.message).not.toContain("private upstream");
    },
  );
});

describe("AiMagic account contract", () => {
  it("keeps the server code and the specific session-ended reason without guessing a cause", async () => {
    const fetchImpl = async () => Response.json({ code: "UNAUTHORIZED", error: "session_superseded" }, { status: 401 });
    const error = await getMe({ token, fetchImpl }).catch(e => e);
    expect(error).toMatchObject({ code: "UNAUTHORIZED", reason: "session_superseded" });
    expect(describeError(error)).toMatchObject({ kind: "auth", message: "Your AiMagic session ended or was replaced." });
  });

  it("binds installation rotations to their ID, redacts credentials and never forwards a bearer on refresh or logout", async () => {
    const data = {
      product: "coatcard", installation_id: "fixture-install", access_token: "fixture-access-token",
      access_expires_in: 900, refresh_expires_at: "2027-01-01T00:00:00Z", refresh_token: "r".repeat(32),
      user: { email: "sample@example.test", role: "user" },
    };
    const next = { ...data, refresh_token: "n".repeat(32) };
    const fetchImpl = vi.fn().mockResolvedValueOnce(Response.json(data)).mockResolvedValueOnce(Response.json(next))
      .mockResolvedValueOnce(Response.json({ logged_out: true })).mockResolvedValueOnce(Response.json({ ...data, product: "flow" }));
    const session = await createInstallationSession({ token, platform: "linux", version: "1.0", fetchImpl });
    const renewed = await refreshInstallationSession({ ...session, fetchImpl });
    await logoutInstallationSession({ ...renewed, fetchImpl });
    const calls = fetchImpl.mock.calls.map(([, init]) => [init.headers.Authorization, JSON.parse(init.body)]);
    expect(calls).toEqual([
      ["Bearer " + token, { product: "coatcard", platform: "linux", version: "1.0" }],
      [undefined, { installation_id: data.installation_id, refresh_token: data.refresh_token }],
      [undefined, { installation_id: next.installation_id, refresh_token: next.refresh_token }],
    ]);
    for (const secret of [token, session.access_token, data.refresh_token, next.refresh_token]) expect(redactSecrets(secret)).toBe("[REDACTED]");
    await expect(refreshInstallationSession({ ...renewed, fetchImpl })).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    await expect(logoutInstallationSession({ ...renewed, installation_id: "", fetchImpl })).rejects.toThrow(/required/);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });
});
