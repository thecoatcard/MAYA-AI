import { afterEach, expect, it, vi } from "vitest";
import { composioAuthorizationUrl, createComposioWatch, type ConnectAttempt } from "./composioChatConnection.js";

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

it("offers a safe manual link if the browser refuses and supports timeout, cancel, and explicit retry", async () => {
  const f = make();
  f.open.mockRejectedValue(new Error("synthetic browser refused"));
  await f.flow.start();
  expect(f.states.at(-1)).toEqual({ stage:"waiting", url:safe });
  await vi.advanceTimersByTimeAsync(51);
  expect(f.states.at(-1)).toEqual({ stage:"timed-out" });
  const count = f.status.mock.calls.length;
  await f.flow.start();
  f.flow.cancel();
  await vi.advanceTimersByTimeAsync(100);
  expect(f.states.at(-1)).toEqual({ stage:"cancelled" });
  expect(f.status).toHaveBeenCalledTimes(count);
  expect(f.authorize).toHaveBeenCalledTimes(2);
});

it("ignores old launch/status completions after invalidation, including after a newer retry", async () => {
  const f = make();
  let reply!: (value: string) => void;
  f.authorize.mockImplementationOnce(() => new Promise(resolve => {reply=resolve;}));
  const old = f.flow.start();
  f.flow.invalidate();
  reply(safe);
  await old;
  expect(f.open).not.toHaveBeenCalled();
  let checked!: (value:"connected") => void;
  f.status.mockImplementationOnce(() => new Promise(resolve=>{checked=resolve;}));
  await f.flow.start();
  await vi.advanceTimersByTimeAsync(11);
  f.flow.invalidate();
  await f.flow.start();
  checked("connected");
  await Promise.resolve();
  expect(f.states.at(-1)).toEqual({stage:"waiting",url:safe});
});

it.each(["file:///test","http://example.test","https://fixture:secret@example.test","https://example.test/\nlink"])( "does not open invalid broker link %s", async unsafe => {
  const f = make(); f.authorize.mockResolvedValueOnce(unsafe);
  await f.flow.start();
  expect(f.states.at(-1)).toEqual({stage:"error"});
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
