import { describe, expect, it } from "vitest";
import { describeError, formatErrorLine } from "./errors.js";

const mu = (cause: string, retryAfterMs?: number) =>
  Object.assign(new Error("All AI models are busy"), { name: "ModelsUnavailableError", code: "MODELS_UNAVAILABLE", summary: { cause, retryAfterMs, slots: 70, keys: 5, models: 14, counts: { [cause]: 70 } }, detail: "a#1: quota, ".repeat(50) });

describe("describeError", () => {
  it("quota exhausted", () => {
    const u = describeError(mu("quota", 40 * 60_000));
    expect(u).toMatchObject({ kind: "models_quota", retryable: true, retryAfterMs: 2_400_000 });
    expect(u.hint).toMatch(/~40 min.*AiMagic/);
    expect(JSON.stringify(u)).not.toMatch(/#1/);
  });
  it("does not turn missing or unknown model failure evidence into quota advice", () => {
    for (const cause of ["unknown", undefined]) {
      const error = Object.assign(new Error(), { code: "MODELS_UNAVAILABLE", summary: { cause, slots: 0, counts: {} } });
      const u = describeError(error);
      expect(u.kind).toBe("models_unavailable");
      expect(u.title).toBe("No AI model is ready");
      expect(JSON.stringify(u)).not.toMatch(/quota|upgrade/);
    }
  });
  it("overloaded", () => expect(describeError(mu("overload", 20_000))).toMatchObject({ kind: "models_overloaded", retryable: true }));
  it.each([["MAINTENANCE_MODE", "AiMagic maintenance"], ["GENERATION_DISABLED", "AiMagic generation is disabled"]])(
    "identifies typed %s without echoing raw error details", (code, title) => {
      const error = { status: 503, code, requestId: "req-fixture-safe", message: "network timeout, private fixture" };
      const described = describeError(error);
      expect(described).toMatchObject({ title, detail: code, hint: "Try again later.", requestId: error.requestId });
      expect(JSON.stringify(described)).not.toContain(error.message);
      expect(describeError({ ...error, retryAfterMs: 7_000 })).toMatchObject({ retryAfterMs: 7_000, hint: expect.stringContaining("7 sec") });
    },
  );
  it("all keys rejected", () => expect(describeError(mu("auth"))).toMatchObject({ kind: "models_auth", retryable: false }));
  it("network", () => expect(describeError(new Error("getaddrinfo ENOTFOUND generativelanguage.googleapis.com")).kind).toBe("network"));
  it("timeout", () => expect(describeError(new Error("request timed out")).kind).toBe("timeout"));
  it("cancelled", () => expect(describeError(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })).kind).toBe("cancelled"));
  it("gives safe actionable generation-rejection diagnostics without copying raw messages", () => {
    const fields = { code: "REQUEST_SYSTEM_TOO_LONG", status: 400, message: "fixture private request", requestId: "req-safe-input" };
    expect(describeError(fields)).toMatchObject({ retryable: false, detail: "REQUEST_SYSTEM_TOO_LONG", requestId: "req-safe-input", message: expect.stringContaining("instructions") });
    expect(JSON.stringify(describeError(fields))).not.toContain(fields.message);
    expect(describeError({ ...fields, requestId: "not a safe ref" }).requestId).toBeUndefined();
  });

  it("keeps only a safe support reference on terminal malformed-call output", () => {
    const error = { code: "MALFORMED_FUNCTION_CALL", message: "Unparsed provider detail", requestId: "req-fixture-safe" };
    expect(describeError(error)).toMatchObject({ requestId: "req-fixture-safe", retryable: false, message: expect.stringContaining("wasn’t executed") });
    expect(JSON.stringify(describeError(error))).not.toContain(error.message);
    expect(describeError({ ...error, requestId: "invalid reference" }).requestId).toBeUndefined();
  });

  it("explains an invalid model tool call without encouraging a replay of the whole turn", () => {
    const u = describeError(new Error("Model returned an empty reply (MALFORMED_FUNCTION_CALL)."));
    expect(u).toMatchObject({ kind: "tool", retryable: false, detail: "MALFORMED_FUNCTION_CALL" });
    expect(u.hint).toContain("continue from the last successful step");
    expect(u.message).not.toContain("MALFORMED_FUNCTION_CALL");
  });
  it("auth never echoes the key", () => {
    const key = "AIzaSyA1234567890abcdefghijklmnopqrstuv";
    const u = describeError(Object.assign(new Error(`AiMagic session expired. key=${key}`), { status: 401 }));
    expect(u.kind).toBe("auth");
    expect(JSON.stringify(u)).not.toContain(key);
    const v = describeError(new Error(`weird failure for ${key}`));
    expect(JSON.stringify(v)).not.toContain(key);
  });
  it("unknown: truncated, stack stripped", () => {
    const e = new Error("boom ".repeat(200));
    e.stack = "Error: boom\n    at foo (file.ts:1:1)\n    at bar (file.ts:2:2)";
    const u = describeError(e);
    expect(u.kind).toBe("unknown");
    expect(u.title).toBe("Something went wrong");
    expect(u.message.length).toBeLessThan(260);
    expect(JSON.stringify(u)).not.toMatch(/at foo|file\.ts/);
    expect(u.detail!.length).toBeLessThanOrEqual(200);
    const m = describeError(new Error("bad\n    at x (y.ts:1:1)"));
    expect(m.message).not.toMatch(/y\.ts/);
  });
  it("one-line format", () => expect(formatErrorLine(describeError(mu("quota", 60_000))).split("\n")).toHaveLength(1));
});
