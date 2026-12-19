import { afterEach, describe, expect, it, vi } from "vitest";
import { AIMAGIC_GENERATION_LIMITS, aimagicModel } from "./aimagic.js";
import { aimagicPool, aimagicPoolFromEnv, fallbackPool } from "./pool.js";

const baseUrl = "https://aimagicbackend.onrender.com";
const token = "synthetic-coatcard-session";
const req = { system: "Be brief", messages: [{ role: "user" as const, parts: [{ type: "text" as const, text: "Hello" }] }], tools: [] };
const chunk = (text: string, finishReason?: string) => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason } ] })}\n\n`;
const sse = (text: string) => new Response(text, { headers: { "Content-Type": "text/event-stream" } });

afterEach(() => vi.unstubAllGlobals());

describe("native function routing", () => {
  const tools = [{ name: "lookup", description: "lookup", parameters: { type: "object" } }];
  it("ranks capable models for tools and fast models for plain conversation", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_, init) => Response.json({ model: JSON.parse(String(init?.body)).model, text: "ok" }));
    const model = aimagicPool({ token, baseUrl, models: ["chat-only", "gemini-3.5-flash-lite", "gemini-2.5-flash"], fetchImpl });
    await model.generate(req);
    await model.generate({ ...req, tools });
    expect(fetchImpl.mock.calls.map(c => JSON.parse(String(c[1]?.body)).model)).toEqual(["gemini-3.5-flash-lite", "gemini-2.5-flash"]);
  });
  it("rejects unsupported configuration and a downgraded stream before any text is shown", async () => {
    const delta = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(chunk("bad", "STOP"), { headers: { "X-Model-Used": "chat-only" } }));
    await expect(aimagicPool({ token, models: ["chat-only"], fetchImpl }).generate({ ...req, tools })).rejects.toThrow(/native tool/);
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(aimagicPool({ token, fetchImpl }).stream!({ ...req, tools }, delta)).rejects.toMatchObject({ code: "UNVERIFIED_TOOL_MODEL" });
    expect(delta).not.toHaveBeenCalled();
  });
  it("pins auto continuation to the actual signed function caller", async () => {
    const model = "gemini-3.5-flash-lite";
    const part = { functionCall: { name: "lookup", id: "c", args: {} }, thoughtSignature: "signed" };
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ model, parts: [part], finishReason: "STOP" }))
      .mockResolvedValueOnce(Response.json({ model, text: "done" }));
    const pool = aimagicPool({ token, fetchImpl });
    const reply = await pool.generate({ ...req, tools });
    await pool.generate({ ...req, tools, messages: [{ ...reply }, { role: "user", parts: [{ type: "result", name: "lookup", id: "c", output: "ok" }] }] });
    const payload = JSON.parse(String(fetchImpl.mock.calls[1][1]?.body));
    expect(payload.model).toBe(model);
    expect(payload.history[0].parts).toEqual([part]);
  });
});

describe("legacy generation request limits", () => {
  it("rejects overlong instructions before transport without falling back to another model", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const model = aimagicPool({ token, baseUrl, fetchImpl, models: ["first", "second"] });
    const system = "x".repeat(AIMAGIC_GENERATION_LIMITS.systemChars + 1);
    await expect(model.stream!({ ...req, system }, vi.fn())).rejects.toMatchObject({ status: 400, code: "REQUEST_SYSTEM_TOO_LONG" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("counts Unicode code points for the system field and accepts exactly 200 earlier entries", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ text: "Fixture" }));
    const system = "🟢".repeat(AIMAGIC_GENERATION_LIMITS.systemChars);
    const messages = Array.from({ length: 201 }, () => req.messages[0]);
    const model = aimagicModel({ token, baseUrl, fetchImpl });
    await expect(model.generate({ ...req, system, messages })).resolves.toMatchObject({ parts: [{ text: "Fixture" }] });
    const wire = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body));
    expect(wire.systemInstruction).toBe(system);
    expect(wire.history).toHaveLength(200);
    await expect(model.generate({ ...req, messages: [...messages, ...req.messages] })).rejects.toMatchObject({ code: "REQUEST_HISTORY_TOO_LONG" });
    await expect(model.generate({ ...req, messages: [{ role: "user", parts: [] }] })).rejects.toMatchObject({ code: "REQUEST_EMPTY" });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("caps the actual UTF-8 request size before fetch", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const text = "€".repeat(Math.ceil(AIMAGIC_GENERATION_LIMITS.bodyBytes / 3));
    await expect(aimagicModel({ token, baseUrl, fetchImpl }).generate({ ...req, messages: [{ role: "user", parts: [{ type: "text", text }] }] }))
      .rejects.toMatchObject({ status: 413, code: "REQUEST_TOO_LARGE" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    [400, "FST_ERR_VALIDATION", "body/systemInstruction must NOT have more than 8192 characters", "REQUEST_SYSTEM_TOO_LONG"],
    [400, "FST_ERR_VALIDATION", "body/history must NOT have more than 200 items", "REQUEST_HISTORY_TOO_LONG"],
    [400, "FST_ERR_VALIDATION", "Unmapped fixture with private prose", "REQUEST_INVALID"],
    [400, "400", "Some model-provider detail", "REQUEST_REJECTED_UPSTREAM"],
    [413, "FST_ERR_CTP_BODY_TOO_LARGE", "Some attachment data", "REQUEST_TOO_LARGE"],
  ])("returns safe %s %s diagnostics without replay (%s)", async (status, code, message, expected) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(
      { error: "private fixture detail", code, message }, { status, headers: { "x-request-id": "req-safe-validation" } },
    ));
    const model = aimagicPool({ token, baseUrl, fetchImpl, models: ["first", "second"] });
    const error = await model.stream!(req, vi.fn()).catch(e => e);
    expect(error).toMatchObject({ status, code: expected, requestId: "req-safe-validation" });
    expect(error.message).not.toContain("private fixture detail");
    expect(error.message).not.toContain(message);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("still switches models for an explicit INVALID_MODEL response without returning the provider text", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ code: "INVALID_MODEL", error: "fixture model detail" }, { status: 400 }))
      .mockResolvedValueOnce(sse(chunk("Using alternate model", "STOP")));
    const model = aimagicPool({ token, baseUrl, fetchImpl, models: ["first", "second"] });
    await expect(model.stream!(req, vi.fn())).resolves.toMatchObject({ parts: [{ text: "Using alternate model" }] });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe("AiMagic app-session Text Chat", () => {
  it("keeps an older valid tool reply compatible without inventing STOP or native provenance", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      model: "fixture-model", text: "Choose a tool.", functionCalls: [{ name: "fixture_read", args: {} }],
    }));
    const model = aimagicModel({ token, baseUrl, model: "fixture-model", fetchImpl });
    const reply = await model.generate(req);
    expect(reply.finishReason).toBeUndefined();
    expect(reply.raw).toBeUndefined();
    expect(reply.parts).toMatchObject([{ type: "text", text: "Choose a tool." }, { type: "call", name: "fixture_read", args: {} }]);
  });

  it("replays whitelisted ordered signed parts only with matching explicit model provenance", async () => {
    const newBrokerReply = {
      model: "fixture-model", finishReason: "STOP",
      parts: [
        { text: "before", thoughtSignature: "opaque-one", incidental: "not part of the contract" },
        { functionCall: { id: "fixture-native-call", name: "fixture_read", args: { sample: 1 }, incidental: "drop" }, thoughtSignature: "opaque-two" },
        { text: "after", thoughtSignature: "opaque-three" },
        { text: "not forwarded as native history", thought: true, thoughtSignature: "opaque-hidden" },
        { arbitrary: "not a known part", thoughtSignature: "opaque-unrecognized" },
      ],
    };
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(newBrokerReply))
      .mockImplementation(async () => Response.json({ text: "next" }));
    const model = aimagicModel({ token, baseUrl, model: "fixture-model", fetchImpl });
    const reply = await model.generate(req);
    expect(reply.finishReason).toBe("STOP");
    expect(reply.parts.map(p => p.type)).toEqual(["text", "call", "text"]);
    const call = reply.parts[1];
    if (call.type !== "call") throw new Error("fixture did not return a tool");
    const followup = { ...req, messages: [reply, { role: "user" as const, parts: [{ type: "result" as const, id: call.id, name: call.name, output: "fixture" }] }] };
    await model.generate(followup);
    await aimagicModel({ token, baseUrl, model: "other-model", fetchImpl }).generate(followup);
    await aimagicModel({ token, baseUrl, fetchImpl }).generate(followup);
    const copiedReply = { ...reply, raw: structuredClone(reply.raw) };
    await model.generate({ ...followup, messages: [copiedReply, followup.messages[1]] });
    const history = (i: number) => JSON.parse(String(fetchImpl.mock.calls[i][1]?.body)).history[0].parts;
    expect(history(1)).toEqual([
      { text: "before", thoughtSignature: "opaque-one" },
      { functionCall: { id: call.id, name: "fixture_read", args: { sample: 1 } }, thoughtSignature: "opaque-two" },
      { text: "after", thoughtSignature: "opaque-three" },
    ]);
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body)).parts[0].functionResponse.id).toBe(call.id);
    for (const i of [2, 3, 4]) {
      expect(JSON.stringify(history(i))).not.toContain("opaque-");
      expect(history(i)).toMatchObject([{ text: "before" }, { functionCall: { id: call.id, name: "fixture_read" } }, { text: "after" }]);
    }
  });

  it("keeps signed SSE part boundaries and rejects later attempts to overwrite a blocked finish", async () => {
    const frame = (parts: unknown[], finishReason?: string) =>
      `data: ${JSON.stringify({ candidates: [{ content: { parts }, finishReason }] })}\n\n`;
    const headers = { "content-type": "text/event-stream", "x-model-used": "fixture-model" };
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(frame([{ text: "one", thoughtSignature: "signed-1" }, { text: "two", thoughtSignature: "signed-2" }], "STOP"), { headers }))
      .mockResolvedValueOnce(new Response(frame([{ text: "preview" }]) + frame([{ text: "blocked remainder" }], "SAFETY") + frame([{ text: "late STOP" }], "STOP"), { headers }));
    const model = aimagicModel({ token, baseUrl, model: "fixture-model", fetchImpl });
    const valid = await model.stream!(req, vi.fn());
    expect(valid.parts).toEqual([{ type: "text", text: "onetwo" }]);
    expect(valid.raw).toMatchObject({ model: "fixture-model", parts: [{ text: "one", thoughtSignature: "signed-1" }, { text: "two", thoughtSignature: "signed-2" }] });
    const delta = vi.fn();
    const blocked = await model.stream!(req, delta);
    expect(blocked.finishReason).toBe("SAFETY");
    expect(delta.mock.calls).toEqual([[{ type: "text", text: "preview" }]]);
  });
  it("reports a malformed response with safe usage and ID and ignores later output", async () => {
    const payload = 'data: {"candidates":[{"finishReason":"MALFORMED_RESPONSE","content":{"parts":[{"text":"unusable"}]}}],"usageMetadata":{"promptTokenCount":7}}\n\n'
      + chunk("not part of the answer", "STOP");
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(payload, { headers: { "x-request-id": "req-book-fixture" } }));
    const delta = vi.fn();
    await expect(aimagicModel({ token, baseUrl, fetchImpl }).stream!(req, delta)).rejects.toMatchObject({
      code: "MALFORMED_RESPONSE", usage: { inputTokens: 7 }, requestId: "req-book-fixture",
    });
    expect(delta).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("sends an exact provider tool allowlist for a scoped book recovery", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ text: "fixture" }));
    await aimagicModel({ token, baseUrl, fetchImpl }).generate({
      ...req, tools: [{ name: "draft_pdf_chapter", description: "fixture", parameters: { type: "object" } }],
      requiredTool: "draft_pdf_chapter",
    });
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)).toolConfig).toEqual({
      functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["draft_pdf_chapter"] },
    });
  });

  it("preserves the nonstreaming malformed response contract", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      code: "MALFORMED_RESPONSE", usageMetadata: { promptTokenCount: 5 }, request_id: "req-json-fixture",
    }, { status: 502 }));
    await expect(aimagicModel({ token, baseUrl, fetchImpl }).generate(req)).rejects.toMatchObject({
      code: "MALFORMED_RESPONSE", usage: { inputTokens: 5 }, requestId: "req-json-fixture",
    });
  });

  it("preserves the provider's explicit malformed terminal outcome without reading a later STOP", async () => {
    const malformed = 'data: {"candidates":[{"finishReason":"MALFORMED_FUNCTION_CALL"}],"usageMetadata":{"promptTokenCount":7}}\n\n';
    const cancel = vi.fn();
    const wire = chunk("partial") + malformed + chunk("not part of the answer", "STOP");
    const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(wire)); }, cancel });
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(body, { headers: { "x-request-id": "req-malformed-fixture" } }));
    const delta = vi.fn();
    await expect(aimagicModel({ token, baseUrl, fetchImpl }).stream!(req, delta)).rejects.toMatchObject({
      code: "MALFORMED_FUNCTION_CALL", usage: { inputTokens: 7 }, requestId: "req-malformed-fixture",
    });
    expect(delta.mock.calls).toEqual([[{ type: "text", text: "partial" }]]);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("rejects explicit nonobject arguments without rejecting legitimate omitted no-argument calls", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ functionCalls: [{ name: "fixture_tool", args: "fixture text" }] }))
      .mockResolvedValueOnce(Response.json({ functionCalls: [{ name: "fixture_tool" }] }))
      .mockResolvedValueOnce(Response.json({ finishReason: "MALFORMED_FUNCTION_CALL" }, { headers: { "x-request-id": "req-generate-fixture" } }));
    const m = aimagicModel({ token, baseUrl, fetchImpl });
    await expect(m.generate(req)).rejects.toMatchObject({ code: "MALFORMED_FUNCTION_CALL" });
    await expect(m.generate(req)).resolves.toMatchObject({ parts: [{ type: "call", name: "fixture_tool", args: {} }] });
    await expect(m.generate(req)).rejects.toMatchObject({ code: "MALFORMED_FUNCTION_CALL", requestId: "req-generate-fixture" });
  });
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

  it("OBS-05 retains a safe body-only receipt when an early stream response has no valid header", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error:"request refused", code:"FST_ERR_VALIDATION", request_id:"req-boundary-12" },
        { status:400, headers:{"x-request-id":"private text, not an ID"} }))
      .mockResolvedValueOnce(Response.json({ error:"request refused", code:"FST_ERR_VALIDATION", request_id:"private text, not an ID" },
        { status:400 }));
    const model = aimagicModel({ token, baseUrl, fetchImpl });
    await expect(model.stream!(req, vi.fn())).rejects.toMatchObject({code:"REQUEST_INVALID", requestId:"req-boundary-12"});
    await expect(model.stream!(req, vi.fn())).rejects.toMatchObject({code:"REQUEST_INVALID", requestId:undefined});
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

  it("does not let a usage-only AiMagic frame beat a hedge with an actual answer", async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn();
      const metadata = new ReadableStream({ start(c) {
        c.enqueue(new TextEncoder().encode('data: {"usageMetadata":{"promptTokenCount":10}}\n\n'));
      }, cancel });
      const primary = aimagicModel({ token, baseUrl, fetchImpl: vi.fn<typeof fetch>(async () => new Response(metadata)) });
      const secondary = aimagicModel({ token, baseUrl, fetchImpl: vi.fn<typeof fetch>(async () => sse(chunk("answer", "STOP"))) });
      const p = fallbackPool([
        { id: "a", keyId: "a", model: "a", provider: primary },
        { id: "b", keyId: "b", model: "b", provider: secondary },
      ], { hedgeMs: 10 });
      const first = vi.fn();
      const seen = vi.fn();
      const pending = p.stream!({ ...req, onFirstChunk: first }, seen);
      await vi.advanceTimersByTimeAsync(10);
      await expect(pending).resolves.toMatchObject({ parts: [{ type: "text", text: "answer" }] });
      expect(cancel).toHaveBeenCalledOnce();
      expect(first).toHaveBeenCalledOnce();
      expect(seen.mock.calls).toEqual([[{ type: "text", text: "answer" }]]);
    } finally { vi.useRealTimers(); }
  });

  it("TX04 attributes a gateway fallback to the actual model and keeps the next different request portable", async () => {
    const wire = (text: string) => 'data: ' + JSON.stringify({candidates:[{content:{parts:[{ text, thoughtSignature:"opaque-b" }]},finishReason:"STOP"}]}) + '\n\n';
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(wire("First"), { headers: { "x-model-used": "fixture-b" } }))
      .mockResolvedValueOnce(new Response(wire("Second"), { headers: { "x-model-used": "fixture-a" } }));
    const pool = fallbackPool([{ id: "fixture-a", keyId: "fixture", model: "fixture-a",
      provider: aimagicModel({ token, baseUrl, model: "fixture-a", fetchImpl }) }]);
    const prior = await pool.stream!(req, vi.fn());
    expect(prior.raw).toMatchObject({ model: "fixture-b" });
    expect(pool.stats().models).toMatchObject({ "fixture-b": { samples: 1 } });
    expect(pool.stats().models).not.toHaveProperty("fixture-a");
    await pool.stream!({ ...req, messages: [...req.messages, prior, { role: "user", parts: [{ type:"text", text:"Follow up" }] }] }, vi.fn());
    expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body)).history.at(-1).parts).toEqual([{text:"First"}]);
  });

  it("keeps synthetic tool IDs unique across JSON and stream replies in the same millisecond", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1700000000000);
    try {
      const parts = [
        { functionCall: { name: "fixture_read" } },
        { functionCall: { id: "native-provider-id", name: "fixture_write" } },
      ];
      const frame = "data: " + JSON.stringify({ candidates: [{ content: { parts }, finishReason: "STOP" }] }) + "\n\n";
      const jsonFetch = vi.fn<typeof fetch>(async () => Response.json({ parts, finishReason: "STOP" }));
      const streamFetch = vi.fn<typeof fetch>(async () => sse(frame));
      const json = aimagicModel({ token, baseUrl, fetchImpl: jsonFetch });
      const stream = aimagicModel({ token, baseUrl, fetchImpl: streamFetch });
      const replies = await Promise.all([json.generate(req), json.generate(req), stream.stream!(req, vi.fn()), stream.stream!(req, vi.fn())]);
      const ids = replies.map(reply => {
        const calls = reply.parts.filter(part => part.type === "call");
        expect(calls).toHaveLength(2);
        expect(calls[1].id).toBe("native-provider-id");
        return calls[0].id;
      });
      expect(new Set(ids).size).toBe(4);
    } finally {
      clock.mockRestore();
    }
  });

  it("TX25 uses the same portable ID on an id-less provider call and its result", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      model: "fixture-model", finishReason: "STOP", parts: [{ functionCall: { name:"fixture_read" }, thoughtSignature:"opaque-idless" }],
    })).mockResolvedValueOnce(Response.json({ text: "Done", finishReason: "STOP" }));
    const model = aimagicModel({ token, baseUrl, model: "fixture-model", fetchImpl });
    const reply = await model.generate(req);
    const call = reply.parts[0];
    if (call?.type !== "call") throw new Error("Expected fixture call");
    await model.generate({ ...req, messages: [...req.messages, reply,
      { role:"user", parts:[{type:"result", id:call.id, name:call.name, output:"fixture"}] }] });
    const body = JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body));
    expect(body.history.at(-1).parts[0].functionCall.id).toBe(call.id);
    expect(body.parts[0].functionResponse.id).toBe(call.id);
    expect(JSON.stringify(body)).not.toContain("opaque-idless");
  });

  it("TX20 preserves a measured response-token alias without overriding an explicit canonical zero", async () => {
    const stream = (meta: object) => sse(chunk("done", "STOP") + 'data: ' + JSON.stringify({usageMetadata:meta}) + '\n\n');
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(stream({ responseTokenCount: 4 }))
      .mockResolvedValueOnce(stream({ responseTokenCount: 4, candidatesTokenCount: 0 }));
    const model = aimagicModel({ token, baseUrl, fetchImpl });
    await expect(model.stream!(req, vi.fn())).resolves.toMatchObject({usage:{outputTokens:4}});
    await expect(model.stream!(req, vi.fn())).resolves.toMatchObject({usage:{outputTokens:0}});
  });

  it("TX18 retains only a safe request ID when non-stream model attempts are exhausted", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ code:"NO_KEYS", error:"fixture busy", request_id:"req-one-shot" }, {status:503}))
      .mockResolvedValueOnce(Response.json({ code:"NO_KEYS", error:"fixture busy", request_id:"private invalid text" }, {status:503}));
    const pool = aimagicPool({ token, baseUrl, fetchImpl, models:["fixture-a","fixture-b"] }, { maxWaitMs:0 });
    await expect(pool.generate(req)).rejects.toMatchObject({code:"MODELS_UNAVAILABLE", requestId:"req-one-shot"});
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("TX17 treats a typed backend input rejection as one safe non-replayable result", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      code:"REQUEST_REJECTED_UPSTREAM", error:"internal fixture explanation", request_id:"req-provider-400",
    }, {status:400}));
    const model = aimagicPool({ token, baseUrl, fetchImpl, models:["fixture-a","fixture-b"] }, {});
    await expect(model.generate(req)).rejects.toMatchObject({
      status:400, code:"REQUEST_REJECTED_UPSTREAM", message:"The model provider rejected the request.", requestId:"req-provider-400",
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("TX16 never hedges two independently charged legacy gateway requests", async () => {
    vi.useFakeTimers();
    try {
      let resolve!: (response: Response) => void;
      const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce(() => new Promise(done => { resolve = done; }))
        .mockResolvedValue(sse(chunk("unexpected hedge", "STOP")));
      const pool = aimagicPool({ token, baseUrl, fetchImpl, models: ["fixture-a", "fixture-b"] }, { hedgeMs: 10 });
      const pending = pool.stream!(req, vi.fn());
      await vi.advanceTimersByTimeAsync(100);
      expect(fetchImpl).toHaveBeenCalledOnce();
      resolve(sse(chunk("first request", "STOP")));
      await expect(pending).resolves.toMatchObject({parts:[{type:"text", text:"first request"}]});
      expect(pool.stats().hedgesStarted).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("TX05 rejects usage-only DONE without starting a second model request", async () => {
    const first = vi.fn<typeof fetch>(async () => sse('data: {"usageMetadata":{"promptTokenCount":7}}\n\ndata: [DONE]\n\n'));
    const second = vi.fn<typeof fetch>(async () => sse(chunk("should not be requested", "STOP")));
    const model = fallbackPool([
      { id: "first", keyId: "first", model: "first", provider: aimagicModel({ token, baseUrl, fetchImpl: first }) },
      { id: "second", keyId: "second", model: "second", provider: aimagicModel({ token, baseUrl, fetchImpl: second }) },
    ]);
    await expect(model.stream!(req, vi.fn())).rejects.toMatchObject({ code: "EMPTY_STREAM_OUTPUT" });
    expect(first).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
  });

  it("TX12 waits briefly for trailing usage after STOP without waiting indefinitely for the socket", async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn();
      let source!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({ start(c) {
        source = c;
        c.enqueue(new TextEncoder().encode(chunk("complete", "STOP")));
      }, cancel });
      const model = aimagicModel({ token, baseUrl, fetchImpl: vi.fn<typeof fetch>(async () => new Response(body)) });
      const pending = model.stream!(req, vi.fn());
      await vi.advanceTimersByTimeAsync(100);
      source.enqueue(new TextEncoder().encode('data: {"usageMetadata":{"candidatesTokenCount":4}}\n\n'));
      await vi.advanceTimersByTimeAsync(300);
      await expect(pending).resolves.toMatchObject({ finishReason: "STOP", parts: [{ type: "text", text: "complete" }], usage: { outputTokens: 4 } });
      expect(cancel).toHaveBeenCalledOnce();
      expect(body.locked).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it("TX07 keeps only app-authored stream errors and validates the support ID", async () => {
    const response = new Response('data: {"error":"private fixture diagnostic","code":"PRIVATE_MARKER","status":713}\n\n',
      { headers: { "x-request-id": "req-fixture-850b" } });
    const model = aimagicModel({ token, baseUrl, fetchImpl: vi.fn<typeof fetch>(async () => response) });
    const error = await model.stream!(req, vi.fn()).catch(e => e);
    expect(error).toMatchObject({ message: "AiMagic could not complete the streamed reply.", code: "STREAM_ERROR", status: 502, requestId: "req-fixture-850b" });
    expect(String(error)).not.toContain("private fixture diagnostic");
  });

  it("merges sparse cumulative token snapshots, preserving explicit zero and ignoring unrecognized or invalid fields", async () => {
    const stream = [
      'data: {"usageMetadata":{"promptTokenCount":7,"cachedContentTokenCount":2,"other":900}}\n\n',
      chunk("answer", "STOP"),
      'data: {"usageMetadata":{"candidatesTokenCount":4,"promptTokenCount":8,"thoughtsTokenCount":0,"cachedContentTokenCount":-1}}\n\n',
      'data: [DONE]\n\n',
    ].join("");
    const model = aimagicModel({ token, baseUrl, fetchImpl: vi.fn<typeof fetch>(async () => sse(stream)) });
    const out = await model.stream!(req, vi.fn());
    expect(out.usage).toEqual({ inputTokens: 8, cachedTokens: 2, outputTokens: 4, thoughtTokens: 0 });
  });

  it("returns at DONE despite an open source and ignores trailing text and usage in the same chunk", async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const bytes = new TextEncoder().encode(chunk("kept") + 'data: {"usageMetadata":{"promptTokenCount":7}}\n\ndata: [DONE]\n\n' + chunk("ignored", "STOP") + 'data: {"usageMetadata":{"promptTokenCount":999}}\n\n');
    const body = new ReadableStream({ start(c) { c.enqueue(bytes); }, cancel });
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(body));
    const seen = vi.fn();
    const result = await aimagicModel({ token, baseUrl, fetchImpl }).stream!(req, seen);
    expect(result).toMatchObject({ parts: [{ type: "text", text: "kept" }], usage: { inputTokens: 7 } });
    expect(result.finishReason).toBeUndefined();
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
    expect(seen.mock.calls).toEqual([[{ type: "text", text: "kept" }]]);
  });

  it("assembles multiline SSE data with UTF-8 and CR/LF boundaries split across reads", async () => {
    const wire = 'event: message\r\ndata: {"candidates": [\r\ndata: {"content":{"parts":[{"text":"café"}]},"finishReason":"STOP"}],\r\ndata: "usageMetadata":{"candidatesTokenCount":2}}\r\n\r\n';
    const bytes = new TextEncoder().encode(wire);
    const body = new ReadableStream({ start(c) { for (const byte of bytes) c.enqueue(Uint8Array.of(byte)); c.close(); } });
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(body));
    const result = await aimagicModel({ token, baseUrl, fetchImpl }).stream!(req, vi.fn());
    expect(result).toMatchObject({ finishReason: "STOP", parts: [{ type: "text", text: "café" }], usage: { outputTokens: 2 } });
  });

  it("cancels an idle reader promptly and preserves caller reason", async () => {
    const controller = new AbortController();
    const stop = new Error("fixture cancel");
    const cancel = vi.fn();
    const body = new ReadableStream({ cancel });
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(body));
    const pending = aimagicModel({ token, baseUrl, fetchImpl }).stream!({ ...req, signal: controller.signal }, vi.fn());
    while (!body.locked) await Promise.resolve();
    controller.abort(stop);
    await expect(pending).rejects.toBe(stop);
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  });

  it("rejects clean EOF without a terminal frame, while preserving backend error codes", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(sse(chunk("Incomplete")))
      .mockResolvedValueOnce(sse('data: {"error":"Stream interrupted","code":"STREAM_IDLE_TIMEOUT"}\n\n'));
    const model = aimagicModel({ token, baseUrl, fetchImpl });
    await expect(model.stream!(req, vi.fn())).rejects.toMatchObject({ code: "INCOMPLETE_STREAM" });
    await expect(model.stream!(req, vi.fn())).rejects.toMatchObject({ code: "STREAM_IDLE_TIMEOUT" });
  });

  it("TX19 reports safe observed counters once on ordinary incomplete EOF, not as a reply or a retry", async () => {
    const body = [
      'data: {"usageMetadata":{"promptTokenCount":7,"cachedContentTokenCount":2}}\n\n',
      chunk("partial"),
      'data: {"usageMetadata":{"promptTokenCount":8,"candidatesTokenCount":4,"thoughtsTokenCount":0,"cachedContentTokenCount":-1}}\n\n',
    ].join("");
    const fetchImpl = vi.fn<typeof fetch>(async () => sse(body));
    const onInterruptedUsage = vi.fn();
    const model = aimagicModel({ token, baseUrl, fetchImpl });
    await expect(model.stream!({ ...req, onInterruptedUsage }, vi.fn())).rejects.toMatchObject({ code: "INCOMPLETE_STREAM" });
    expect(onInterruptedUsage).toHaveBeenCalledExactlyOnceWith({ inputTokens: 8, cachedTokens: 2, outputTokens: 4, thoughtTokens: 0 });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("TX19 keeps validated counters carried on the terminal error itself", async () => {
    const body = 'data: {"error":"interrupted","code":"STREAM_IDLE_TIMEOUT","usageMetadata":{"candidatesTokenCount":0,"thoughtsTokenCount":-1}}\n\n';
    const onInterruptedUsage = vi.fn();
    const model = aimagicModel({ token, baseUrl, fetchImpl: vi.fn<typeof fetch>(async () => sse(body)) });
    await expect(model.stream!({ ...req, onInterruptedUsage }, vi.fn())).rejects.toMatchObject({ code: "STREAM_IDLE_TIMEOUT" });
    expect(onInterruptedUsage).toHaveBeenCalledExactlyOnceWith({ outputTokens: 0 });
  });

  it("TX19 leaves malformed usage on its existing typed exception and drops an observer after caller cancellation", async () => {
    const prefix = 'data: {"usageMetadata":{"promptTokenCount":7}}\n\n';
    const onInterruptedUsage = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(sse(prefix + 'data: {"candidates":[{"finishReason":"MALFORMED_FUNCTION_CALL"}]}\n\n'))
      .mockResolvedValueOnce(sse(prefix + chunk("cancel fixture")));
    const model = aimagicModel({ token, baseUrl, fetchImpl });
    await expect(model.stream!({ ...req, onInterruptedUsage }, vi.fn())).rejects.toMatchObject({ code: "MALFORMED_FUNCTION_CALL", usage: { inputTokens: 7 } });
    const ac = new AbortController();
    const stopped = new Error("fixture stopped");
    await expect(model.stream!({ ...req, onInterruptedUsage, signal: ac.signal }, () => ac.abort(stopped))).rejects.toBe(stopped);
    expect(onInterruptedUsage).not.toHaveBeenCalled();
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
