import { describe, expect, it, vi } from "vitest";
import { createRpcCore, createTransport, isUnsupported, RpcError } from "./transport.js";

const setup = (timeout?: number) => {
  const sent: any[] = [];
  const core = createRpcCore((l) => sent.push(JSON.parse(l)), timeout);
  return { sent, core };
};

describe("transport.request", () => {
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

describe("opt-in sidecar interruption", () => {
  it("rejects queued chat and approvals, does not resend them on restart, and permits a new status read", async () => {
    const { sent, core } = setup();
    const chat = core.transport.request("chat.send", { text: "fixture" });
    const approve = core.transport.request("permission.reply", { id: "old", decision: "allow" });
    const settled = Promise.allSettled([chat, approve]);
    core.dispatch(JSON.stringify({ event: "sidecar.disconnected", data: {} }));
    expect(await settled).toEqual([
      { status: "rejected", reason: expect.objectContaining({ message: expect.stringMatching(/No request was automatically retried/) }) },
      { status: "rejected", reason: expect.objectContaining({ message: expect.stringMatching(/No request was automatically retried/) }) },
    ]);
    core.dispatch(JSON.stringify({ event: "sidecar.reconnected", data: {} }));
    core.dispatch(JSON.stringify({ id: sent[1].id, result: { ok: true } })); // late old success cannot resurrect a request
    expect(sent.map((req) => req.method)).toEqual(["chat.send", "permission.reply"]);
    const recovery = core.transport.request("chat.filePilot.recovery");
    core.dispatch(JSON.stringify({ id: sent[2].id, result: { enabled: true, blocked: true, attempts: [] } }));
    await expect(recovery).resolves.toMatchObject({ enabled: true, blocked: true });
  });
});

const deferred = () => {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const value = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { value, resolve, reject };
};

describe("LIVE-22 local async dispatch", () => {
  it("settles an asynchronously rejected native request promptly and suppresses a late reply error", async () => {
    vi.useFakeTimers();
    try {
      const pending = deferred();
      const send = vi.fn((_line: string) => pending.value);
      let receive!: (line: string) => void;
      vi.stubGlobal("window", { coatcard: { send, onLine: (fn: typeof receive) => { receive = fn; } } });
      const transport = createTransport();
      const event = vi.fn();
      transport.onEvent(event);
      const result = transport.request("voice.text", { text: "fixture" });
      const assertion = expect(result).rejects.toMatchObject({ code: "not_sent", message: expect.stringContaining("did not accept") });
      expect(vi.getTimerCount()).toBe(1);
      pending.reject(new Error("Error invoking remote method 'rpc_send': Error: Desktop service is not ready. Try again once it reconnects."));
      await assertion;
      expect(vi.getTimerCount()).toBe(0);
      const id = JSON.parse(send.mock.calls[0][0] as string).id;
      receive(JSON.stringify({ id, error: "late fixture failure" }));
      await vi.runAllTimersAsync();
      expect(event).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
  });

  it("marks unexpected native IPC rejection uncertain and never relays private exception text", async () => {
    const send = vi.fn(async () => { throw new Error("fixture private process details"); });
    vi.stubGlobal("window", { coatcard: { send, onLine: vi.fn() } });
    try {
      const error = await createTransport().request("voice.text").catch(value => value);
      expect(error).toMatchObject({ code: "delivery_unknown", message: expect.stringContaining("could not confirm") });
      expect(error.message).not.toContain("fixture private");
      expect(send).toHaveBeenCalledOnce();
    } finally { vi.unstubAllGlobals(); }
  });

  it("keeps a response that arrived first and does not turn a later transport failure into a second event", async () => {
    const pending = deferred();
    const sent: any[] = [];
    const core = createRpcCore(line => { sent.push(JSON.parse(line)); return pending.value; });
    const events = vi.fn();
    core.transport.onEvent(events);
    const result = core.transport.request("workspace.get");
    core.dispatch(JSON.stringify({ id: sent[0].id, result: { cwd: "/fixture" } }));
    pending.reject(new Error("ambiguous transport shutdown"));
    await expect(result).resolves.toEqual({ cwd: "/fixture" });
    expect(events).not.toHaveBeenCalled();
  });

  it("keeps a locally unserializable request unsent and preserves fire-and-forget error events", async () => {
    const sender = vi.fn(async () => { throw new Error("fixture failure"); });
    const core = createRpcCore(sender);
    const event = vi.fn();
    core.transport.onEvent(event);
    const circular: any = {}; circular.self = circular;
    await expect(core.transport.request("voice.text", circular)).rejects.toMatchObject({ code: "not_sent" });
    expect(sender).not.toHaveBeenCalled();
    core.transport.call("voice.stop");
    await vi.waitFor(() => expect(event).toHaveBeenCalledExactlyOnceWith("error", { message: expect.stringContaining("could not confirm") }));
    expect(sender).toHaveBeenCalledOnce();
  });

  it("settles a browser bridge HTTP refusal as uncertain without sending twice", async () => {
    const send = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubGlobal("window", {});
    vi.stubGlobal("fetch", send);
    vi.stubGlobal("EventSource", class {});
    try {
      await expect(createTransport().request("voice.text")).rejects.toMatchObject({ code: "delivery_unknown" });
      expect(send).toHaveBeenCalledOnce();
    } finally { vi.unstubAllGlobals(); }
  });
});
