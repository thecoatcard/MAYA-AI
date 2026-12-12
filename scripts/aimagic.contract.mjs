// Run against AiMagicBackend/scripts/benchmark-integrations.mjs --serve.
// The real Fastify process owns MongoDB and Redis, and substitutes mail and model transport.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import * as api from "../packages/models/src/aimagic.ts";
import { aimagicEmbedder } from "../packages/rag/src/embed.ts";
import { synthesizeSpeech } from "../packages/voice/src/speech.ts";

const path = process.env.AIMAGIC_TEST_FIXTURE;
assert.ok(path, "Set AIMAGIC_TEST_FIXTURE to the disposable server's clients.json");
const { base: baseUrl, mailbox, tokens } = JSON.parse(await readFile(path, "utf8"));
assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);

test("Coatcard SDK and current AiMagicBackend", { timeout: 60_000 }, async t => {
  const email = "coatcard-" + randomUUID() + "@example.test";
  const login = await api.requestOtp({ email, baseUrl });
  assert.equal(login.session_client, "coatcard");
  const otp = String(JSON.parse(await readFile(mailbox, "utf8"))[email]);
  assert.match(otp, /^\d{6}$/);
  const { token } = await api.verifyOtp({ email, otp, baseUrl });
  assert.ok(typeof token === "string" && token.length > 20);
  const account = { baseUrl, token };
  let signedOut = false;
  t.after(async () => { if (!signedOut) await api.logoutSession(account); });
  const req = {
    system: "x".repeat(32_768), tools: [],
    messages: [{ role: "user", parts: [{ type: "text", text: "ping" }] }],
  };
  const post = (route, data, bearer = token) => fetch(baseUrl + route, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { authorization: "Bearer " + bearer, "content-type": "application/json" },
    body: JSON.stringify(data),
  });
  const unauthorized = e => e.status === 401 && e.code === "UNAUTHORIZED";
  await t.test("legacy identity, private fields, model inventory and invalid-input quota", async () => {
    const user = await api.getUserProfile(account);
    assert.equal(user.email, email);
    assert.equal((await api.getMe(account)).role, user.role);
    assert.ok(!("previous_otp" in user));
    assert.ok((await api.getAvailableModels(account)).models.length);
    const quota = await api.getQuota(account);
    assert.equal(quota.plan, user.plan);
    assert.equal(quota.used_today, 0);
    assert.ok(quota.limit > 0 && quota.remaining === quota.limit);
    for (const route of ["/v1/generate", "/v1/generate/stream"]) {
      const res = await post(route, { prompt: "ping", systemInstruction: req.system + "x" });
      assert.equal(res.status, 400);
      assert.equal(typeof (await res.json()).error, "string");
    }
    assert.equal((await api.getQuota(account)).used_today, 0);
  });

  await t.test("full system prompt, SSE deltas, speech, batch vectors and quota accounting", async () => {
    const seen = [];
    const model = api.aimagicModel({ ...account, fetchImpl(url, init) {
      seen.push(JSON.parse(init.body).systemInstruction?.length);
      return fetch(url, init);
    } });
    assert.equal((await model.generate(req)).parts[0].text, "pong");
    const deltas = [];
    const answer = await model.stream(req, d => { if (d.type === "text") deltas.push(d.text); });
    assert.equal(answer.parts[0].text, "pong");
    assert.equal(deltas.join(""), "pong");
    assert.deepEqual(seen, [32_768, 32_768]);
    assert.equal((await api.getQuota(account)).used_today, 2);
    const vectors = await aimagicEmbedder(account).embed(["one", "two"], "document");
    assert.deepEqual(vectors.map(v => v.length), [768, 768]);
    const sound = await synthesizeSpeech("test", { AIMAGIC_TOKEN: token, AIMAGIC_BASE_URL: baseUrl }, AbortSignal.timeout(10_000));
    assert.equal(sound.sampleRate, 24_000);
    assert.ok(sound.pcmBase64.length);
  });

  await t.test("installation refresh, mismatch rejection and scoped logout", async () => {
    const session = await api.createInstallationSession({ ...account, platform: "windows", version: "0.2.0" });
    assert.equal(session.product, "coatcard");
    const binding = { baseUrl, installation_id: session.installation_id, refresh_token: session.refresh_token };
    await assert.rejects(api.refreshInstallationSession({ ...binding, installation_id: randomUUID() }),
      e => e.status === 403 && e.code === "FORBIDDEN");
    const rotated = await api.refreshInstallationSession(binding);
    assert.equal(rotated.installation_id, session.installation_id);
    assert.ok(rotated.refresh_token && rotated.refresh_token !== session.refresh_token);
    const installed = { baseUrl, token: rotated.access_token };
    assert.equal((await api.getMe(installed)).email, email);
    assert.equal((await api.getQuota(installed)).plan, rotated.user.plan);
    assert.equal((await api.aimagicModel(installed).generate(req)).parts[0].text, "pong");
    const next = { ...binding, refresh_token: rotated.refresh_token };
    assert.equal((await api.logoutInstallationSession(next)).logged_out, true);
    await assert.rejects(api.getMe(installed), unauthorized);
    await assert.rejects(api.refreshInstallationSession(next), unauthorized);
    assert.equal((await api.getMe(account)).email, email);
  });

  await t.test("Composio routes report unavailable on the isolated server and perform no actions", async () => {
    for (const route of ["toolkits", "search?q=demo", "tool-meta?tool=TEST_ACTION", "connect", "disconnect", "execute"]) {
      const url = "/v1/composio/" + route;
      const res = ["connect", "disconnect", "execute"].includes(route)
        ? await post(url, {})
        : await fetch(baseUrl + url, { headers: { authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(5000) });
      assert.equal(res.status, 503, url);
      assert.equal((await res.json()).code, "COMPOSIO_UNAVAILABLE");
    }
  });
  await t.test("daily limit returns a typed 429 on both paths without extra charges", async () => {
    const limit = (await api.getQuota(account)).used_today;
    assert.ok(limit > 0);
    const saved = await fetch(baseUrl + "/v1/users/" + encodeURIComponent(email) + "/limits", {
      method: "PATCH", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { authorization: "Bearer " + tokens["admin-mobile"], "content-type": "application/json" },
      body: JSON.stringify({ max_requests_per_day: limit }),
    });
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).updated, true);
    const model = api.aimagicModel(account);
    const atLimit = e => e.status === 429 && e.code === "DAILY_LIMIT_EXCEEDED" && e.limit === limit && e.retryAfterMs > 0;
    await assert.rejects(model.generate(req), atLimit);
    await assert.rejects(model.stream(req, () => {}), atLimit);
    assert.equal((await api.getQuota(account)).used_today, limit);
  });
  await api.logoutSession(account);
  signedOut = true;
  await assert.rejects(api.getQuota(account), e => unauthorized(e) && e.reason === "session_superseded");
});
