import { describe, expect, it, vi } from "vitest";
import { createRpcCore, isUnsupported, RpcError } from "./transport.js";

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
