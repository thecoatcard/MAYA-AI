// Run from CoatcardAi with node --import tsx scripts/bench-aimagic.mjs.
// Local HTTP fixtures only. Measures client wall time and request count, not provider latency.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import * as api from "../packages/models/src/aimagic.ts";
import { aimagicPool } from "../packages/models/src/pool.ts";
import { aimagicEmbedder } from "../packages/rag/src/embed.ts";
import { synthesizeSpeech } from "../packages/voice/src/speech.ts";
import { composioRequest } from "../apps/desktop/sidecar/composio.ts";

const token = "fixture-token";
const email = "client@example.test";
const quota = { plan: "free", used_today: 1, remaining: 49, limit: 50, reset_in_seconds: 60 };
const user = { email, role: "user" };
const fixtures = {
  "/auth/login": { message: "sent" },
  "/auth/verify": { token, message: "signed in" },
  "/auth/logout": { message: "signed out" },
  "/auth/me": user,
  "/v1/users/me": user,
  "/v1/quota": quota,
  "/v1/models/available": { models: ["a", "b", "c"] },
  "/v1/embeddings": { embeddings: [{ values: [1, 0] }, { values: [0, 1] }] },
  "/v1/composio/toolkits": { items: [], cursor: null },
  "/v1/composio/search": { items: [] },
  "/v1/composio/tool-meta": { readOnly: true, version: "v1" },
  "/v1/composio/execute": { resultType: "completed" },
  "/v1/composio/connect": { redirectUrl: "https://example.test" },
  "/v1/composio/disconnect": { disconnected: true },
};
const chunk = { candidates: [{ content: { parts: [{ text: "hello" }] }, finishReason: "STOP" }] };
let count = 0;
const server = createServer(async (req, res) => {
  count++;
  let data = "";
  for await (const part of req) data += part;
  const path = req.url.split("?")[0];
  if (!["/auth/login", "/auth/verify", "/health"].includes(path)) {
    assert.equal(req.headers.authorization, "Bearer " + token);
  }
  if (path === "/v1/generate/stream") {
    res.setHeader("Content-Type", "text/event-stream");
    res.end("data: " + JSON.stringify(chunk) + "\n\n");
    return;
  }
  let payload = fixtures[path];
  if (path === "/health") payload = { status: "ok" };
  if (path === "/v1/generate") {
    const body = JSON.parse(data);
    payload = body.speechConfig ? { audio: "AQIDBA==", mimeType: "audio/L16;rate=24000" } : { text: "hello" };
    if (body.parts?.[0]?.text === "limited") {
      res.statusCode = 429;
      payload = { error: "Rate limit exceeded", code: "RATE_LIMIT_EXCEEDED", reset_in_seconds: 45 };
    }
  }
  assert.ok(payload, path);
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(payload));
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const baseUrl = "http://127.0.0.1:" + server.address().port;
const opts = { token, baseUrl };
const env = { AIMAGIC_TOKEN: token, AIMAGIC_BASE_URL: baseUrl };
Object.assign(process.env, env);
const request = text => ({ messages: [{ role: "user", parts: [{ type: "text", text }] }], tools: [], system: "" });
const model = api.aimagicModel(opts);
const embedder = aimagicEmbedder(opts);
const cases = {
  "/health": async () => (await fetch(baseUrl + "/health")).json(),
  "/auth/login": () => api.requestOtp({ baseUrl, email }),
  "/auth/verify": () => api.verifyOtp({ baseUrl, email, otp: "123456" }),
  "/auth/logout": () => api.logoutSession(opts),
  "/auth/me": () => api.getMe(opts),
  "/v1/users/me": () => api.getUserProfile(opts),
  "/v1/quota": () => api.getQuota(opts),
  "/v1/models/available": () => api.getAvailableModels(opts),
  "/v1/generate": () => model.generate(request("hi")),
  "/v1/generate/stream": () => model.stream(request("hi"), () => {}),
  "/v1/generate AUDIO": () => synthesizeSpeech("hi", env, new AbortController().signal),
  "/v1/embeddings": () => embedder.embed(["hi", "bye"], "doc"),
  "/v1/composio/toolkits": () => composioRequest("toolkits?search=test"),
  "/v1/composio/search": () => composioRequest("search?q=test"),
  "/v1/composio/tool-meta": () => composioRequest("tool-meta?tool=TEST_READ"),
  "/v1/composio/execute": () => composioRequest("execute", { tool: "TEST_READ", arguments: {} }),
  "/v1/composio/connect": () => composioRequest("connect", { toolkit: "test" }),
  "/v1/composio/disconnect": () => composioRequest("disconnect", { toolkit: "test" }),
  "/v1/generate 429 (3 models)": async () => {
    const pool = aimagicPool({ ...opts, models: ["a", "b", "c"] });
    await assert.rejects(pool.generate(request("limited")), e => e.status === 429 || e.summary?.cause === "quota");
  },
};
try {
  const results = {};
  for (const [path, run] of Object.entries(cases)) {
    const samples = [];
    for (let i = 0; i < 10; i++) await run();
    const start = count;
    for (let i = 0; i < 100; i++) {
      const now = performance.now();
      await run();
      samples.push(performance.now() - now);
    }
    samples.sort((a, b) => a - b);
    results[path] = [samples[49].toFixed(3), samples[94].toFixed(3), (count - start) / samples.length];
  }
  console.log(JSON.stringify(results, null, 2));
} finally {
  server.close();
}
