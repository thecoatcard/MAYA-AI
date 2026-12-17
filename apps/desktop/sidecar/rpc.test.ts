import { describe, it, expect, vi } from "vitest";
import { Rpc, parseLine, type Deps } from "./rpc.js";

function setup() {
  const events: any[] = [];
  const voice = { sendAudio: vi.fn(), sendText: vi.fn(), close: vi.fn() };
  let vh: any;
  const deps: Deps = {
    makeAgent: (h) => ({ send: async (t) => { h.onText("echo " + t); return t; } }),
    startVoice: async (h) => { vh = h; return voice; },
  };
  const rpc = new Rpc(deps, (event, data) => events.push({ event, data }));
  return { rpc, events, voice, vh: () => vh };
}

describe("Rpc", () => {
  it("chat.send streams text", async () => {
    const s = setup();
    expect(await s.rpc.handle({ id: 1, method: "chat.send", params: { text: "hi" } })).toEqual({ id: 1, result: { ok: true } });
    await new Promise((r) => setTimeout(r, 0));
    expect(s.events).toContainEqual({ event: "text", data: { text: "echo hi", turnId: expect.any(String) } });
  });
  it("voice lifecycle and audio base64", async () => {
    const s = setup();
    await s.rpc.handle({ id: 1, method: "voice.start" });
    const bad = await s.rpc.handle({ id: 3, method: "voice.audio", params: { pcmBase64: Buffer.from([1, 2, 3]).toString("base64") } });
    expect(bad.result).toEqual({ ok: false, code: "invalid_pcm" });
    expect(s.voice.sendAudio).not.toHaveBeenCalled();
    const good = await s.rpc.handle({ id: 4, method: "voice.audio", params: { pcmBase64: Buffer.from([1, 2]).toString("base64") } });
    expect(good.result).toEqual({ ok: true });
    expect(Array.from(s.voice.sendAudio.mock.calls[0][0])).toEqual([1, 2]);
    s.vh().events.onAudio(new Uint8Array([9]));
    s.vh().events.onInterrupted();
    expect(s.events.map((e) => e.event).filter((e) => e !== "activity")).toEqual(["voice.audio", "voice.interrupted"]);
    await s.rpc.handle({ method: "voice.stop" });
    expect(s.voice.close).toHaveBeenCalled();
  });
  it("permission requests wait for UI reply; unknown ids error", async () => {
    const s = setup();
    await s.rpc.handle({ method: "voice.start" });
    const p = s.vh().ask({ name: "send_email", risk: "external" }, { to: "x" });
    const req = s.events.find((e) => e.event === "permission.request").data;
    expect(req).toMatchObject({ tool: "send_email", risk: "external" });
    await s.rpc.handle({ method: "permission.reply", params: { id: req.id, decision: "allow" } });
    expect(await p).toBe("allow");
    expect((await s.rpc.handle({ id: 5, method: "permission.reply", params: { id: "nope" } })).error).toBeTruthy();
  });
  it("shutdown denies pending", async () => {
    const s = setup();
    await s.rpc.handle({ method: "voice.start" });
    const p = s.vh().ask({ name: "rm", risk: "destructive" }, {});
    s.rpc.shutdown();
    expect(await p).toBe("deny");
  });
  it("unknown method / parseLine", async () => {
    expect((await setup().rpc.handle({ id: 1, method: "x" })).error).toMatch(/unknown/);
    expect(parseLine("nope")).toBeNull();
    expect(parseLine('{"method":"a"}')).toEqual({ method: "a" });
  });
});
