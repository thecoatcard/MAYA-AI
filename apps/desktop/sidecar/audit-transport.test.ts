import { afterEach, expect, it, vi } from "vitest";
import { composioRequest } from "./composio.js";
import { aimagicModel } from "../../../packages/models/src/aimagic.js";
import { fallbackPool } from "../../../packages/models/src/pool.js";
import { userError } from "./rpc.js";
import { toUiError } from "../src/lib/errors.js";

afterEach(() => vi.unstubAllGlobals());
afterEach(() => vi.unstubAllEnvs());
afterEach(() => vi.restoreAllMocks());

it("reports uncertain mutation when the response body aborts without replaying", async () => {
  vi.stubEnv("AIMAGIC_TOKEN", "synthetic-test-token");
  const call = vi.fn(async () => ({ ok: true, json: async () => {
    throw new DOMException("stopped", "AbortError");
  }}));
  vi.stubGlobal("fetch", call);
  await expect(composioRequest("execute", { tool: "MOCK" })).rejects.toThrow("may have completed");
  expect(call).toHaveBeenCalledTimes(1);
});

it("carries a safe stream support ID through the actual model, pool and RPC diagnostic", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const body = `data: ${JSON.stringify({ candidates: [{ finishReason: "MALFORMED_RESPONSE" }], usageMetadata: { promptTokenCount: 7 } })}\n\n`;
  const model = aimagicModel({ token: "synthetic-test-token", fetchImpl: async () =>
    new Response(body, { headers: { "X-Request-Id": "fixture_request-91" } }) });
  const pool = fallbackPool([{ id: "fixture", model: "mock", keyId: "fixture", provider: model }]);
  try {
    await pool.stream!({ system: "", messages: [], tools: [] }, () => {});
    throw new Error("Expected stream error");
  } catch (err) {
    expect(toUiError({ error: userError(err) }).requestId).toBe("fixture_request-91");
    expect(userError(Object.assign(new Error("failure"), { requestId: "unsafe request id" })).requestId).toBeUndefined();
  }
});
