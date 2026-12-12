import { describe, expect, it, vi } from "vitest";
import { createRpcCore, createTransport, isUnsupported, RpcError } from "./transport.js";

const setup = (timeout?: number) => {
  const sent: any[] = [];
  const core = createRpcCore((l) => sent.push(JSON.parse(l)), timeout);
  return { sent, core };
};

describe("transport.request", () => {
  it("rejects asynchronous IPC failures promptly and reports only fire-and-forget failures as events", async () => {
    const { transport } = createRpcCore(async () => { throw new Error("sidecar not running"); });
    const events = vi.fn();
    transport.onEvent(events);
    await expect(transport.request("chat.send")).rejects.toMatchObject({ message: "sidecar not running", code: "disconnected" });
    expect(events).not.toHaveBeenCalled();
    transport.call("voice.audio");
    await Promise.resolve();
    expect(events).toHaveBeenCalledWith("error", { message: "sidecar not running" });
  });
  it("rejects all pending requests on loss and never replays them on reconnect", async () => {
    const { sent, core } = setup();
    const requests = ["chat.send", "permission.reply"].map((method) => core.transport.request(method));
    core.dispatch(JSON.stringify({ event: "transport.disconnected", data: { message: "gone" } }));
    await Promise.all(requests.map((request) => expect(request).rejects.toMatchObject({ code: "disconnected", message: "gone" })));
    core.dispatch(JSON.stringify({ event: "transport.ready" }));
    expect(sent).toHaveLength(2);
    const recovered = core.transport.request("workspace.get");
    core.dispatch(JSON.stringify({ id: sent[0].id, result: "stale" }));
    core.dispatch(JSON.stringify({ id: sent[2].id, result: "ok" }));
    await expect(recovered).resolves.toBe("ok");
  });
  it("detaches the preload listener and rejects pending calls on sign-out, even across strict remounts", async () => {
    const off = vi.fn();
    const onLine = vi.fn(() => off);
    vi.stubGlobal("window", { coatcard: { send: async () => {}, onLine } });
    try {
      const tp = createTransport();
      expect(onLine).not.toHaveBeenCalled();
      tp.onEvent(() => {});
      const p = tp.request("workspace.get");
      tp.dispose?.(); tp.dispose?.();
      await expect(p).rejects.toMatchObject({ code: "disconnected" });
      expect(off).toHaveBeenCalledTimes(1);
      tp.onEvent(() => {});
      expect(onLine).toHaveBeenCalledTimes(2);
      tp.dispose?.();
    } finally { vi.unstubAllGlobals(); }
  });
  it("rejects non-success bridge responses and closes the event stream", async () => {
    const close = vi.fn();
    vi.stubGlobal("window", {});
    vi.stubGlobal("EventSource", class { close = close; });
    vi.stubGlobal("fetch", async () => ({ ok: false, status: 413 }));
    try {
      const tp = createTransport();
      await expect(tp.request("chat.send")).rejects.toThrow(/HTTP 413/);
      tp.dispose?.();
      expect(close).toHaveBeenCalledOnce();
    } finally { vi.unstubAllGlobals(); }
  });
  it("resolves with the matching result", async () => {
    const { sent, core } = setup();
    const p = core.transport.request("workspace.get");
    core.dispatch(JSON.stringify({ id: 999, result: "other" }));
    core.dispatch(JSON.stringify({ id: sent[0].id, result: { cwd: "/x" } }));
    await expect(p).resolves.toEqual({ cwd: "/x" });
    expect(sent[0].method).toBe("workspace.get");
  });
  it("rejects on error and flags unknown methods", async () => {
    const { sent, core } = setup();
    const p = core.transport.request("nope");
    core.dispatch(JSON.stringify({ id: sent[0].id, error: "unknown method: nope" }));
    const e = await p.catch((x) => x);
    expect(e).toBeInstanceOf(RpcError);
    expect(isUnsupported(e)).toBe(true);
  });
  it("does not emit error events for request failures but does for call failures", () => {
    const { sent, core } = setup();
    const events: any[] = [];
    core.transport.onEvent((ev, d) => events.push([ev, d]));
    core.transport.request("a").catch(() => {});
    core.transport.call("b");
    core.dispatch(JSON.stringify({ id: sent[0].id, error: "x" }));
    core.dispatch(JSON.stringify({ id: sent[1].id, error: "y" }));
    expect(events).toEqual([["error", { message: "y" }]]);
  });
  it("times out", async () => {
    vi.useFakeTimers();
    const { core } = setup(100);
    const p = core.transport.request("slow");
    const assertion = expect(p).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(150);
    await assertion;
    vi.useRealTimers();
  });
  it("forwards events and ignores garbage", () => {
    const { core } = setup();
    const got: any[] = [];
    const off = core.transport.onEvent((e, d) => got.push([e, d]));
    core.dispatch("not json");
    core.dispatch(JSON.stringify({ event: "text", data: { text: "hi" } }));
    off();
    core.dispatch(JSON.stringify({ event: "text", data: { text: "again" } }));
    expect(got).toEqual([["text", { text: "hi" }]]);
  });
});
