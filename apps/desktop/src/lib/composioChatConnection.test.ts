import { afterEach, expect, it, vi } from "vitest";
import { composioAuthorizationUrl, createComposioWatch, type ConnectAttempt } from "./composioChatConnection.js";

import { RpcError } from "../transport.js";

const safe = "https://fixture.example.test/authorize";
const make = () => {
  vi.useFakeTimers();
  const authorize = vi.fn<() => Promise<string>>().mockResolvedValue(safe);
  const status = vi.fn<() => Promise<"connected" | "not-connected" | "unknown">>().mockResolvedValue("not-connected");
  const open = vi.fn<(url: string) => void | Promise<void>>();
  const states: ConnectAttempt[] = [];
  const flow = createComposioWatch({ authorize, open, status }, state => states.push(state), { watchMs: 50, pollMs: 10 });
  return {flow, authorize, status, open, states};
};
afterEach(() => vi.useRealTimers());

it("waits for a click, authorizes once, and only trusts positive confirmation from backend status", async () => {
  const f = make();
  await vi.advanceTimersByTimeAsync(500);
  expect(f.authorize).not.toHaveBeenCalled();
  expect(f.status).not.toHaveBeenCalled();
  f.status.mockResolvedValueOnce("unknown").mockResolvedValueOnce("connected");
  await Promise.all([f.flow.start(), f.flow.start()]);
  expect(f.authorize).toHaveBeenCalledOnce();
  expect(f.open).toHaveBeenCalledExactlyOnceWith(safe);
  expect(f.states.at(-1)).toEqual({ stage:"waiting", url:safe });
  await vi.advanceTimersByTimeAsync(21);
  expect(f.states.at(-1)).toEqual({ stage:"connected" });
  await vi.advanceTimersByTimeAsync(100);
  expect(f.status).toHaveBeenCalledTimes(2);
});

it("CA05 retains the known link if the browser refuses and after timeout or cancel without another POST", async () => {
  const f = make();
  f.open.mockRejectedValue(new Error("synthetic browser refused"));
  await f.flow.start();
  expect(f.states.at(-1)).toEqual({ stage:"waiting", url:safe });
  await vi.advanceTimersByTimeAsync(51);
  expect(f.states.at(-1)).toEqual({ stage:"timed-out", url:safe });
  const count = f.status.mock.calls.length;
  await f.flow.start();
  await f.flow.checkAgain();
  f.flow.cancel();
  await vi.advanceTimersByTimeAsync(100);
  expect(f.states.at(-1)).toEqual({ stage:"cancelled", url:safe });
  expect(f.status).toHaveBeenCalledTimes(count);
  expect(f.authorize).toHaveBeenCalledOnce();
  expect(f.open).toHaveBeenCalledOnce();
});

it("CA05 retries only a definitive pre-send failure", async () => {
  const f = make();
  f.authorize.mockRejectedValueOnce(new RpcError("synthetic pre-send refusal", "not_sent"));
  await f.flow.start();
  expect(f.states.at(-1)).toEqual({ stage: "not-sent" });
  await f.flow.start();
  expect(f.states.at(-1)).toEqual({ stage: "waiting", url: safe });
  expect(f.authorize).toHaveBeenCalledTimes(2);
});

it.each(["timeout", "delivery_unknown", "remote"] as const)("CA05 never sends a second POST after %s", async (code) => {
  const f = make();
  f.authorize.mockRejectedValueOnce(new RpcError("synthetic ambiguous outcome", code));
  await f.flow.start();
  expect(f.states.at(-1)).toEqual({ stage: "uncertain" });
  await f.flow.start();
  await f.flow.checkAgain();
  await vi.advanceTimersByTimeAsync(11);
  expect(f.authorize).toHaveBeenCalledOnce();
  expect(f.status).toHaveBeenCalledOnce();
  expect(f.open).not.toHaveBeenCalled();
});

it("CA05 ignores a late authorization receipt after the watch was invalidated", async () => {
  const f = make();
  let reply!: (value: string) => void;
  f.authorize.mockImplementationOnce(() => new Promise(resolve => {reply=resolve;}));
  const old = f.flow.start();
  f.flow.invalidate();
  reply(safe);
  await old;
  await f.flow.start();
  expect(f.open).not.toHaveBeenCalled();
  expect(f.authorize).toHaveBeenCalledOnce();
});

it("CA11 coalesces an unsettled status check after cancel/restart and publishes only to the current watcher", async () => {
  const f = make();
  let checked!: (value: "connected") => void;
  f.status.mockImplementationOnce(() => new Promise(resolve => { checked = resolve; }));
  await f.flow.start();
  await vi.advanceTimersByTimeAsync(11);
  f.flow.cancel();
  await f.flow.checkAgain();
  await vi.advanceTimersByTimeAsync(11);
  expect(f.status).toHaveBeenCalledOnce();
  checked("connected");
  await vi.advanceTimersByTimeAsync(0);
  expect(f.states.filter(s => s.stage === "connected")).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(100);
  expect(f.status).toHaveBeenCalledOnce();
});

it.each(["file:///test","http://example.test","https://fixture:secret@example.test","https://example.test/\nlink"])( "does not open invalid broker link %s", async unsafe => {
  const f = make(); f.authorize.mockResolvedValueOnce(unsafe);
  await f.flow.start();
  expect(f.states.at(-1)).toEqual({stage:"uncertain"});
  expect(f.open).not.toHaveBeenCalled();
  expect(()=>composioAuthorizationUrl(unsafe)).toThrow();
});

it("checks again only after user opt-in and never opens a new authorization on that action", async () => {
  const f = make();
  await f.flow.checkAgain();
  expect(f.status).not.toHaveBeenCalled();
  await f.flow.start();
  await vi.advanceTimersByTimeAsync(51);
  f.status.mockResolvedValueOnce("connected");
  await f.flow.checkAgain();
  await vi.advanceTimersByTimeAsync(11);
  expect(f.states.at(-1)).toEqual({stage:"connected"});
  expect(f.authorize).toHaveBeenCalledOnce();
  expect(f.open).toHaveBeenCalledOnce();
});
