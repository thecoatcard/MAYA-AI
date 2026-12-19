import { describe, expect, it } from "vitest";
import { retryCountdown, toUiError } from "./errors.js";
import { groupRows } from "./message.js";

describe("toUiError", () => {
  it("keeps the structured shape", () => {
    const u = toUiError({ message: "x", error: { kind: "models_quota", title: "AI quota used up", message: "Used up.", hint: "Add a key.", retryAfterMs: 90_000, retryable: true, detail: "70 slots" } });
    expect(u).toMatchObject({ kind: "models_quota", retryAfterMs: 90_000, retryable: true });
  });
  it("never renders a raw dump from a legacy payload", () => {
    const u = toUiError({ message: `Error: All Gemini keys/models unavailable (${"gemini-3.5-flash-lite#8: quota, ".repeat(70)})` });
    expect(u.title).toBe("Something went wrong");
    expect(u.message.length).toBeLessThan(80);
    expect(u.detail!.length).toBeLessThanOrEqual(200);
  });
});
describe("retryCountdown", () => {
  it("formats", () => {
    expect(retryCountdown(0)).toBeUndefined();
    expect(retryCountdown(4_200)).toBe("5s");
    expect(retryCountdown(65_000)).toBe("1:05");
  });
});
describe("groupRows", () => {
  it("passes the error card through with the last user text for retry", () => {
    const error = { kind: "models_quota", title: "t", message: "m", retryable: true };
    const rows = groupRows([{ kind: "msg", id: "1", role: "user", text: "hello" }, { kind: "notice", id: "2", text: "Error", error }], {});
    expect(rows[1]).toMatchObject({ kind: "notice", error, retryText: { role: "user", text: "hello" } });
  });
  it("retries the request that failed even when an independent check arrived later", () => {
    const error = { kind: "models_quota", title: "t", message: "m", retryable: true };
    const rows = groupRows([
      { kind: "msg", id: "1", role: "user", text: "fetch inbox" },
      { kind: "work", id: "2", turnId: "mail" },
      { kind: "msg", id: "3", role: "user", text: "is Notion connected?" },
      { kind: "work", id: "4", turnId: "check" },
      { kind: "notice", id: "5", turnId: "mail", text: "Error", error },
    ], {});
    expect(rows.at(-1)).toMatchObject({ retryText: { id: "1", text: "fetch inbox" } });
  });
});
