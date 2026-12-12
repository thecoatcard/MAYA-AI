import { afterEach, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as api from "../packages/models/src/aimagic.ts";
import { aimagicPool, aimagicPoolFromEnv } from "../packages/models/src/pool.ts";
import { aimagicEmbedder } from "../packages/rag/src/embed.ts";
import { synthesizeSpeech } from "../packages/voice/src/speech.ts";
import { composioRequest } from "../apps/desktop/sidecar/composio.ts";
import { registerAuthIpc } from "../apps/desktop/electron/authIpc.mjs";
import { inboxWorker } from "../apps/desktop/sidecar/instagram/worker.ts";
import { settingsFromEnv } from "../apps/desktop/sidecar/env.ts";

const email = "user@example.test";
const token = "local-fixture-token";
const req = { system: "Be concise", tools: [], messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }] };
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

// Real loopback requests. Reject unexpected methods, bearer headers and URLs.
async function fixture(t) {
  const calls = [];
  const chat = { candidates: [{ content: { parts: [{ text: "pong" }] }, finishReason: "STOP" }] };
  const routes = {
    "GET /health": { status: "ok" },
    "POST /auth/login": { message: "sent" },
    "POST /auth/verify": { token, message: "signed in" },
    "POST /auth/logout": { message: "signed out" },
    "GET /auth/me": { email, role: "user" },
    "GET /v1/users/me": { email, role: "user", plan: "free" },
    "GET /v1/quota": { plan: "free", used_today: 1, limit: 50, remaining: 49, reset_in_seconds: 60 },
    "GET /v1/models/available": { models: ["a"] },
    "POST /v1/embeddings": { embeddings: [{ values: [1, 0] }, { values: [0, 1] }] },
    "GET /v1/composio/toolkits?search=test&cursor=2": { items: [], cursor: null },
    "GET /v1/composio/search?q=test": { tools: [] },
    "GET /v1/composio/tool-meta?tool=TEST_READ": { readOnly: true, version: "v1" },
    "POST /v1/composio/connect": { redirectUrl: "https://example.test" },
    "POST /v1/composio/disconnect": { disconnected: true },
    "POST /v1/composio/execute": { resultType: "completed" },
  };
  const server = createServer(async (request, response) => {
    const route = request.method + " " + request.url;
    let data = "";
    for await (const part of request) data += part;
    const body = data ? JSON.parse(data) : undefined;
    calls.push({ route, body });
    const publicRoute = ["/auth/login", "/auth/verify", "/health"].includes(request.url);
    if (request.headers.authorization !== (publicRoute ? undefined : "Bearer " + token)) {
      return response.writeHead(401).end();
    }
    if (route === "POST /v1/generate/stream") {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(": ok\r\n\r\ndata: ");
      return response.end(JSON.stringify(chat) + "\r\n\r\n");
    }
    const reply = route === "POST /v1/generate"
      ? body.speechConfig ? { audio: "AQIDBA==", mimeType: "audio/L16;rate=24000" } : { text: "pong" }
      : routes[route];
    response.writeHead(reply ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(reply));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.onTestFinished(() => { server.close(); server.closeAllConnections(); });
  const baseUrl = "http://127.0.0.1:" + server.address().port + "/";
  vi.stubEnv("AIMAGIC_TOKEN", token);
  vi.stubEnv("AIMAGIC_BASE_URL", baseUrl);
  return { baseUrl, calls, opts: { baseUrl, token } };
}

it("scopes login and verification to Coatcard and restores the Electron session without returning the JWT", async t => {
  const { baseUrl, calls, opts } = await fixture(t);
  vi.stubEnv("AIMAGIC_TOKEN", "");
  const env = { AIMAGIC_BASE_URL: baseUrl };
  const handlers = {};
  const store = { env: () => env, set: async (_, fields) => { env.AIMAGIC_TOKEN = fields.token; } };
  registerAuthIpc({ ipcMain: { handle: (key, fn) => { handlers[key] = fn; } }, guard() {}, store, apply: async () => {} });
  const credentials = { email, otp: "123456", referralCode: "demo" };
  expect(await handlers.auth_request_otp({}, { email })).toMatchObject({ ok: true });
  const result = await handlers.auth_verify_otp({}, credentials);
  expect(result).toMatchObject({ ok: true, session: { email, authenticated: true, quota: { remaining: 49 } } });
  expect(JSON.stringify(result)).not.toContain(token);
  expect((await handlers.auth_quota({})).quota.remaining).toBe(49);
  expect((await handlers.auth_logout({})).session.authenticated).toBe(false);
  expect(await api.requestOtp({ email, baseUrl })).toMatchObject({ message: "sent" });
  expect(await api.verifyOtp({ ...credentials, baseUrl })).toMatchObject({ token });
  expect(await api.getMe(opts)).toMatchObject({ email });
  expect((await api.getUserProfile(opts)).role).toBe("user");
  expect((await api.getQuota(opts)).used_today).toBe(1);
  expect((await api.getAvailableModels(opts)).models).toEqual(["a"]);
  expect((await api.logoutSession(opts)).message).toBe("signed out");
  expect(calls.filter(c => c.route === "POST /auth/login").map(c => c.body)).toEqual(Array(2).fill({ email, client: "coatcard" }));
  expect(calls.filter(c => c.route === "POST /auth/verify").map(c => c.body)).toEqual(Array(2).fill({ ...credentials, client: "coatcard" }));
});

it("honors an explicit 401 when quota is offline and ignores stale rejections after a token change", async () => {
  const env = { AIMAGIC_BASE_URL: "https://example.test", AIMAGIC_TOKEN: token };
  const handlers = {};
  const store = { env: () => env, set: vi.fn(async (_, fields) => { env.AIMAGIC_TOKEN = fields.token; }) };
  registerAuthIpc({ ipcMain: { handle: (key, fn) => { handlers[key] = fn; } }, guard() {}, store, apply: async () => {} });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(new Response(null, { status: 401 })));
  expect(await handlers.auth_status({})).toMatchObject({ authenticated: false, expired: true });
  env.AIMAGIC_TOKEN = token;
  const pending = handlers.auth_quota({});
  env.AIMAGIC_TOKEN = "replacement-token";
  expect((await pending).ok).toBe(false);
  expect(env.AIMAGIC_TOKEN).toBe("replacement-token");
  expect(store.set).toHaveBeenCalledOnce();
});

it("uses the CLI and desktop model pool over HTTP, including streaming, batch embeddings, speech and connected tools", async t => {
  const { calls, opts } = await fixture(t);
  expect(settingsFromEnv({}).models).toEqual(["auto"]);
  const pool = aimagicPoolFromEnv();
  const delta = vi.fn();
  expect((await pool.stream(req, delta)).parts[0].text).toBe("pong");
  expect(delta).toHaveBeenCalledWith({ type: "text", text: "pong" });
  expect((await pool.generate(req)).parts[0].text).toBe("pong");
  expect(calls[0].body).toEqual({ parts: [{ text: "hello" }], systemInstruction: req.system });
  expect(await aimagicEmbedder(opts).embed(["a", "b"], "doc")).toHaveLength(2);
  expect(calls[2].body.text).toEqual(["a", "b"]);
  expect((await synthesizeSpeech("hello", process.env, new AbortController().signal)).sampleRate).toBe(24000);
  expect(calls[3].body).toMatchObject({ model: "gemini-3.1-flash-tts-preview", responseModalities: ["AUDIO"] });
  expect(await composioRequest("toolkits?search=test&cursor=2")).toMatchObject({ items: [] });
  expect(await composioRequest("search?q=test")).toMatchObject({ tools: [] });
  expect(await composioRequest("connect", { toolkit: "test" })).toHaveProperty("redirectUrl");
  expect(await composioRequest("execute", { tool: "TEST_READ", arguments: {} })).toMatchObject({ resultType: "completed" });
  expect(await composioRequest("tool-meta?tool=TEST_READ")).toMatchObject({ readOnly: true });
  expect(await composioRequest("disconnect", { toolkit: "test" })).toMatchObject({ disconnected: true });
});

it("keeps the dev bridge serving chat after an excess SSE client disconnects", async t => {
  const { baseUrl } = await fixture(t);
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const cwd = await mkdtemp(join(tmpdir(), "aimagic-bridge-"));
  const child = spawn(process.execPath, ["--import", "tsx", "sidecar/bridge.ts"], {
    cwd: new URL("../apps/desktop/", import.meta.url),
    env: { ...process.env, HOME: cwd, USERPROFILE: cwd, VITEST: "", BRIDGE_PORT: String(port),
      COATCARD_RAG: "off", COATCARD_CWD: cwd, COATCARD_USER_DATA: cwd, AIMAGIC_TOKEN: token, AIMAGIC_BASE_URL: baseUrl },
    windowsHide: true,
  });
  const exited = once(child, "exit");
  const ctrl = new AbortController();
  const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(22_000)]);
  try {
    await once(child.stdout, "data", { signal });
    const url = "http://127.0.0.1:" + port;
    const events = () => fetch(url + "/events", { signal });
    const streams = [];
    for (let i = 0; i < 8; i++) streams.push(await events());
    expect(streams.map(s => s.status)).toEqual(Array(8).fill(200));
    const excess = await events();
    expect(excess.status).toBe(429);
    await excess.text();
    await streams.pop().body.cancel();
    const res = await fetch(url + "/rpc", { method: "POST", signal,
      body: JSON.stringify({ id: 7, method: "chat.send", params: { text: "hello" } }) });
    expect(res.status).toBe(204);
    let reply = "";
    for await (const chunk of streams[0].body) {
      reply += Buffer.from(chunk).toString();
      if (reply.includes('"event":"chat.done"')) break;
    }
    expect(reply).toContain('"text":"pong"');
    expect(reply).not.toContain(token);
    const replacement = await events();
    expect(replacement.status).toBe(200);
  } finally {
    ctrl.abort();
    child.kill();
    await exited;
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

it("generates a dry-run Instagram reply through the shared AiMagic provider", async t => {
  const { calls } = await fixture(t);
  const job = { timestamp: Date.now(), mid: "1", sender: "2" };
  const queue = { next: () => job, prune() {}, finish: vi.fn() };
  const meta = { history: async () => ({ messages: [{ ...job, from: "sender", text: "test" }] }), unchanged: async () => true };
  const worker = inboxWorker({ queue, meta, model: aimagicPoolFromEnv(), autoSend: false, status() {} });
  await worker.tick();
  await worker.stop();
  expect(queue.finish).toHaveBeenCalledWith(job, "dry-run");
  expect(calls[0].route).toBe("POST /v1/generate");
  expect(JSON.parse(calls[0].body.parts[0].text).latestMessage).toBe("test");
});

it.each([[401, "UNAUTHORIZED"], [403, "ACCOUNT_BLOCKED"], [429, "RATE_LIMIT_EXCEEDED"], [429, "DAILY_LIMIT_EXCEEDED"]])(
  "does not retry per-user %i %s across model slots", async (status, code) => {
    const fetchImpl = vi.fn(async () => Response.json({ error: code, code, reset_in_seconds: 17 }, { status }));
    const pool = aimagicPool({ token, models: ["one", "two", "three"], fetchImpl });
    await expect(pool.generate(req)).rejects.toMatchObject({ status, code, retryAfterMs: 17000 });
    expect(fetchImpl).toHaveBeenCalledOnce();
  },
);

it("keeps credentials with identical suffixes in separate pools", () => {
  const pool = value => aimagicPoolFromEnv({ AIMAGIC_TOKEN: value });
  expect(pool("a-12345678")).not.toBe(pool("b-12345678"));
  expect(pool("a-12345678")).toBe(pool("a-12345678"));
});

it.each([["data: broken\n\n", "INVALID_STREAM"], [": ok\n\n", "EMPTY_STREAM"],
  ['data: {"error":{"message":"busy","code":503,"status":"UNAVAILABLE"}}\n\n', "UNAVAILABLE"]])(
  "rejects invalid SSE responses %s", async (payload, code) => {
    const model = api.aimagicModel({ token, fetchImpl: async () => new Response(payload) });
    await expect(model.stream(req, vi.fn())).rejects.toMatchObject({ code });
  },
);

it("cancels a still-open reader at the terminal marker or failure", async () => {
  for (const terminal of ["[DONE]", "broken"]) {
    const cancel = vi.fn();
    const body = new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode('data: {"candidates":[{"content":{"parts":[{"text":"hello"}]}}]}\n\ndata: ' + terminal + "\n\n")); },
      cancel,
    });
    const model = api.aimagicModel({ token, fetchImpl: async () => new Response(body) });
    const run = model.stream(req, vi.fn());
    if (terminal === "[DONE]") expect((await run).parts[0].text).toBe("hello");
    else await expect(run).rejects.toMatchObject({ code: "INVALID_STREAM" });
    expect(cancel).toHaveBeenCalledOnce();
  }
});

it("rejects missing vector data, empty text and ambiguous connected app results", async () => {
  const embed = aimagicEmbedder({ token, fetch: async () => Response.json({ embeddings: [{ values: [1, 2] }, {}] }) });
  await expect(embed.embed(["a", "b"], "doc")).rejects.toThrow(/invalid|mismatched/);
  await expect(api.aimagicModel({ token, fetchImpl: async () => Response.json({}) }).generate(req)).rejects.toMatchObject({ code: "EMPTY_RESPONSE" });
  vi.stubEnv("AIMAGIC_TOKEN", token);
  vi.stubGlobal("fetch", vi.fn(async () => new Response("truncated")));
  await expect(composioRequest("execute", { tool: "TEST_DO", arguments: {} })).rejects.toThrow(/may have completed/);
  expect(fetch).toHaveBeenCalledOnce();
});
