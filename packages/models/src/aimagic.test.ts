import { afterEach, describe, expect, it, vi } from "vitest";
import { aimagicModel } from "./aimagic.js";
import { aimagicPool, aimagicPoolFromEnv } from "./pool.js";

const baseUrl = "https://aimagicbackend.onrender.com";
const token = "synthetic-coatcard-session";
const req = { system: "Be brief", messages: [{ role: "user" as const, parts: [{ type: "text" as const, text: "Hello" }] }], tools: [] };
const chunk = (text: string, finishReason?: string) => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason } ] })}\n\n`;
const sse = (text: string) => new Response(text, { headers: { "Content-Type": "text/event-stream" } });

afterEach(() => vi.unstubAllGlobals());

describe("AiMagic app-session Text Chat", () => {
  it("keeps a safe existing support request ID across streaming errors", async () => {
    const headers = { "content-type": "text/event-stream", "x-request-id": "req-fixture-850b" };
    const failed = new ReadableStream({ start(controller) { controller.error(new Error("fixture transport detail")); } });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { headers }))
      .mockResolvedValueOnce(new Response(chunk("incomplete"), { headers }))
      .mockResolvedValueOnce(new Response('data: {"error":"Interrupted","code":"STREAM_IDLE_TIMEOUT"}\n\n', { headers }))
      .mockResolvedValueOnce(new Response(failed, { headers }))
      .mockResolvedValueOnce(new Response(null, { status: 503, headers }));
    const model = aimagicModel({ token, baseUrl, fetchImpl });
    for (const code of ["EMPTY_STREAM", "INCOMPLETE_STREAM", "STREAM_IDLE_TIMEOUT", "NETWORK_ERROR", "HTTP_503"]) {
      await expect(model.stream!(req, vi.fn())).rejects.toMatchObject({ code, requestId: "req-fixture-850b" });
    }
  });

  it.each(["Bearer unsafe", "a".repeat(129)])("drops unsafe stream request ID headers", async value => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { headers: { "x-request-id": value } }));
    const model = aimagicModel({ token, baseUrl, fetchImpl });
    await expect(model.stream!(req, vi.fn())).rejects.toMatchObject({ code: "EMPTY_STREAM", requestId: undefined });
  });
  it("uses the first-party legacy SSE route, model and request format, without forwarding redirects", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => sse(": ok\n\n" + chunk("He") + chunk("llo", "STOP")));
    const first = vi.fn();
    const delta = vi.fn();
    const model = aimagicModel({ token, baseUrl, model: "fixture-model", fetchImpl });
    const result = await model.stream!({ ...req, onFirstChunk: first }, delta);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(baseUrl + "/v1/generate/stream");
    expect(init).toMatchObject({ method: "POST", redirect: "error", headers: { Authorization: "Bearer " + token, Accept: "text/event-stream" } });
    expect(JSON.parse(String(init?.body))).toMatchObject({ parts: [{ text: "Hello" }], model: "fixture-model" });
    expect(result).toMatchObject({ finishReason: "STOP", parts: [{ type: "text", text: "Hello" }] });
    expect(first).toHaveBeenCalledTimes(1);
    expect(delta.mock.calls).toEqual([[{ type: "text", text: "He" }], [{ type: "text", text: "llo" }]]);
  });

  it("rejects clean EOF without a terminal frame, while preserving backend error codes", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(sse(chunk("Incomplete")))
      .mockResolvedValueOnce(sse('data: {"error":"Stream interrupted","code":"STREAM_IDLE_TIMEOUT"}\n\n'));
    const model = aimagicModel({ token, baseUrl, fetchImpl });
    await expect(model.stream!(req, vi.fn())).rejects.toMatchObject({ code: "INCOMPLETE_STREAM" });
    await expect(model.stream!(req, vi.fn())).rejects.toMatchObject({ code: "STREAM_IDLE_TIMEOUT" });
  });

  it("passes through caller cancellation with its original reason and emits no further text", async () => {
    const ac = new AbortController();
    const stop = new DOMException("Cancelled", "AbortError");
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new TextEncoder().encode(chunk("first") + chunk("ignored", "STOP")));
      controller.close();
    }});
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }));
    const model = aimagicModel({ token, baseUrl, fetchImpl });
    const seen = vi.fn(() => ac.abort(stop));
    await expect(model.stream!({ ...req, signal: ac.signal }, seen)).rejects.toBe(stop);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][1]?.signal).toBe(ac.signal);
  });

  it("reports a disconnected stream as network failure without exposing transport details", async () => {
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      controller.error(new Error("private transport diagnostic"));
    }});
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(body));
    await expect(aimagicModel({ token, baseUrl, fetchImpl }).stream!(req, vi.fn()))
      .rejects.toMatchObject({ code: "NETWORK_ERROR", message: "Could not finish the AiMagic response. Check your internet connection." });
  });

  it("stops on a rejected session without trying another model or direct Gemini", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ error: "Expired, check quota", code: "session_superseded" }, { status: 401 }));
    const pool = aimagicPool({ token, baseUrl, models: ["first", "second"], fetchImpl }, { maxWaitMs: 0 });
    await expect(pool.stream!(req, vi.fn())).rejects.toMatchObject({ summary: { cause: "auth" } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not reuse the previous bearer when session tokens share a suffix", async () => {
    const suffix = "identical";
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ text: "OK" }));
    vi.stubGlobal("fetch", fetchMock);
    const env = { AIMAGIC_BASE_URL: baseUrl, AIMAGIC_TOKEN: "first." + suffix };
    const first = aimagicPoolFromEnv(env);
    expect(aimagicPoolFromEnv(env)).toBe(first);
    await first.generate(req);
    await aimagicPoolFromEnv({ ...env, AIMAGIC_TOKEN: "second." + suffix }).generate(req);
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.headers, init?.redirect])).toEqual(
      ["first.", "second."].map(prefix => [baseUrl + "/v1/generate", expect.objectContaining({ Authorization: "Bearer " + prefix + suffix }), "error"]),
    );
  });
});

it("sends image input to the same locked gateway transport", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ text: "OK" }));
  await aimagicModel({ token, baseUrl, fetchImpl }).generate({
    ...req, messages: [{ role: "user", parts: [{ type: "image", mime: "image/png", data: "AA==" }] }],
  });
  const [url, init] = fetchImpl.mock.calls[0];
  expect(url).toBe(baseUrl + "/v1/generate");
  expect(init?.redirect).toBe("error");
  expect(JSON.parse(String(init?.body))).toMatchObject({ parts: [{ inlineData: { mimeType: "image/png", data: "AA==" } }] });
});

describe("legacy AiMagic failure contracts", () => {
  it.each(["RATE_LIMIT_EXCEEDED", "DAILY_LIMIT_EXCEEDED"])("keeps quota code and reset on one-shot inference: %s", async (code) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ error: "AiMagic quota exhausted.", code, reset_in_seconds: 60, limit: 30 }, { status: 429 }));
    await expect(aimagicModel({ token, baseUrl, fetchImpl }).generate(req))
      .rejects.toMatchObject({ code, status: 429, retryAfterMs: 60_000, limit: 30 });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0][0]).toBe(baseUrl + "/v1/generate");
  });

  it("surfaces model-unavailable failures from the gateway without changing origin", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ error: "The requested model is temporarily unavailable.", code: "MODEL_UNAVAILABLE" }, { status: 503 }));
    await expect(aimagicModel({ token, baseUrl, fetchImpl }).stream!(req, vi.fn()))
      .rejects.toMatchObject({ code: "MODEL_UNAVAILABLE", status: 503, message: "The requested model is temporarily unavailable." });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0][0]).toBe(baseUrl + "/v1/generate/stream");
  });

  it("does not finalize a turn after the stream emits text then an error", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => sse(chunk("partial") + 'data: {"error":"Interrupted","code":"STREAM_ERROR"}\n\n'));
    const delta = vi.fn();
    await expect(aimagicModel({ token, baseUrl, fetchImpl }).stream!(req, delta))
      .rejects.toMatchObject({ code: "STREAM_ERROR" });
    expect(delta.mock.calls).toEqual([[{ type: "text", text: "partial" }]]);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});
