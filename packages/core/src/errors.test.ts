import { describe, expect, it } from "vitest";
import { describeError, formatErrorLine } from "./errors.js";

const mu = (cause: string, retryAfterMs?: number) =>
  Object.assign(new Error("All AI models are busy"), { name: "ModelsUnavailableError", code: "MODELS_UNAVAILABLE", summary: { cause, retryAfterMs, slots: 70, keys: 5, models: 14, counts: { [cause]: 70 } }, detail: "a#1: quota, ".repeat(50) });

describe("describeError", () => {
  it.each([{ code: "SESSION_SUPERSEDED" }, { code: "session_superseded" }, { code: "UNAUTHORIZED", reason: "session_superseded" }])(
    "does not infer the reason a session ended", data => {
      expect(describeError(data)).toMatchObject({ kind: "auth", message: "Your AiMagic session ended or was replaced.", retryable: false });
    },
  );
  it("uses the server startup retry delay", () => {
    const error = describeError({ status: 503, code: "SERVICE_STARTING", retryAfterMs: 5000 });
    expect(error).toMatchObject({ kind: "models_unavailable", retryAfterMs: 5000, retryable: true });
    expect(error.hint).toContain("5 sec");
  });
  it("quota exhausted", () => {
    const u = describeError(mu("quota", 40 * 60_000));
    expect(u).toMatchObject({ kind: "models_quota", retryable: true, retryAfterMs: 2_400_000 });
    expect(u.hint).toMatch(/~40 min.*AiMagic/);
    expect(JSON.stringify(u)).not.toMatch(/#1/);
  });
  it("overloaded", () => expect(describeError(mu("overload", 20_000))).toMatchObject({ kind: "models_overloaded", retryable: true }));
  it("all keys rejected", () => expect(describeError(mu("auth"))).toMatchObject({ kind: "models_auth", retryable: false }));
  it("network", () => expect(describeError(new Error("getaddrinfo ENOTFOUND generativelanguage.googleapis.com")).kind).toBe("network"));
  it("timeout", () => expect(describeError(new Error("request timed out")).kind).toBe("timeout"));
  it("cancelled", () => expect(describeError(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })).kind).toBe("cancelled"));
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
