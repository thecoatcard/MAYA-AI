import { describe, it, expect, vi } from "vitest";
import { memorySessionStore } from "./sessions.js";
import { Rpc, parseLine, type Deps } from "./rpc.js";
import { LiveStartFailure } from "../shared/liveAvailability.js";

function setup(reply: (t: string) => Promise<string> = async (t) => t) {
  const events: any[] = [];
  const voice = { endAudio: vi.fn(), sendAudio: vi.fn(), sendText: vi.fn(), close: vi.fn() };
  let vh: any;
  const deps: Deps = {
    makeAgent: (h) => ({ send: async (t) => { const out = await reply(t); h.onText("echo " + out); return out; } }),
    startVoice: async (h) => { vh = h; return voice; },
  };
  const rpc = new Rpc(deps, (event, data) => events.push({ event, data }));
  return { rpc, events, voice, vh: () => vh };
}

describe("Rpc", () => {
  it("does not start desktop work from missing, ambiguous, stale, or assistant-only transcripts", async () => {
    const reply = vi.fn(async (text: string) => text);
    const s = setup(reply);
    await s.rpc.handle({ method: "voice.start" });
    const v = s.vh().events;
    const call = () => v.onChatRequest("Fetch ten Gmail messages, then search Outlook", new AbortController().signal);
    expect(await call()).toMatch(/repeat/);
    v.onText("Read Outlook inbox", "model");
    expect(await call()).toMatch(/repeat/);
    v.onText("mañana", "user");
    expect(await call()).toMatch(/repeat/);
    v.onTurnComplete();
    v.onText("Check email", "user");
    expect(await call()).toMatch(/Which connected app/);
    v.onTurnComplete();
    expect(await call()).toMatch(/repeat/);
    expect(reply).not.toHaveBeenCalled();
    expect(s.events.some(e => e.event === "permission.request")).toBe(false);
    await s.rpc.handle({ method: "voice.stop" });
  });

  it("binds typed-in-voice requests to their own text and blocks provider substitutions", async () => {
    let voice!: Parameters<Deps["startVoice"]>[0]["events"];
    const send = vi.fn<ReturnType<Deps["makeAgent"]>["send"]>(async (text, opts) => {
      const check = opts?.validateTool;
      expect(check?.("composio_execute", { tool: "OUTLOOK_LIST_MESSAGES" })).toMatch(/limited to gmail/);
      expect(check?.("composio_tool_schema", { tool: "OUTLOOK_LIST_MESSAGES" })).toMatch(/limited to gmail/);
      expect(check?.("composio_search", { query: "Outlook recent mail" })).toMatch(/named/);
      expect(check?.("composio_execute", { tool: "GMAIL_FETCH_EMAILS" })).toBeUndefined();
      return text;
    });
    const rpc = new Rpc({
      sessions: memorySessionStore(),
      makeAgent: () => ({ send }),
      composioStatus: async () => "connected",
      startVoice: async h => { voice = h.events; return { sendAudio() {}, sendText() {}, close() {} }; },
    }, () => {});
    await rpc.handle({ method: "voice.start" });
    await rpc.handle({ method: "voice.text", params: { text: "Read my Gmail inbox" } });
    expect(await voice.onChatRequest!("Read my Outlook inbox instead", new AbortController().signal)).toBe("Read my Gmail inbox");
    expect(send).toHaveBeenCalledOnce();
    await rpc.handle({ method: "voice.stop" });
  });

  it("keeps planning read-only and starts an existing checklist from the reported voice handoff", async () => {
    let voice!: Parameters<Deps["startVoice"]>[0]["events"];
    const todos = [{ content: "First item", status: "pending" }, { content: "Second item", status: "pending" }];
    const send = vi.fn<ReturnType<Deps["makeAgent"]>["send"]>(async (text, options) => {
      if (options?.finishChecklist) options.onChecklistComplete?.(2);
      return text;
    });
    const rpc = new Rpc({
      sessions: memorySessionStore(),
      makeAgent: () => ({ send, todos }),
      startVoice: async h => { voice = h.events; return { sendAudio() {}, sendText() {}, close() {} }; },
    }, () => {});
    await rpc.handle({ method: "voice.start" });
    voice.onText("Make a 10-step plan for updating this to-do application.", "user");
    expect(await voice.onChatRequest!("Implement it now", new AbortController().signal)).toContain("Planning only");
    expect(send.mock.calls[0]?.[1]?.finishChecklist).toBeUndefined();
    expect(send.mock.calls[0]?.[1]?.validateTool?.("edit_file", {})).toMatch(/plan only/);
    expect(send.mock.calls[0]?.[1]?.validateTool?.("read_file", {})).toBeUndefined();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    voice.onTurnComplete?.();
    voice.onText("Add that in proper task and start with one after another.", "user");
    expect(await voice.onChatRequest!("Do one step", new AbortController().signal)).toContain("I completed all 2 checklist steps");
    expect(send.mock.calls[1]?.[1]?.finishChecklist).toBe("resume");
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    voice.onTurnComplete?.();
    voice.onText("Start the plan, but stop after the first step.", "user");
    expect(await voice.onChatRequest!("Do every step", new AbortController().signal)).toContain("stop after");
    expect(send.mock.calls[2]?.[1]?.finishChecklist).toBeUndefined();
    await rpc.handle({ method: "voice.stop" });
  });

  it("chat.send streams text", async () => {
    const s = setup();
    expect(await s.rpc.handle({ id: 1, method: "chat.send", params: { text: "hi" } })).toEqual({ id: 1, result: { ok: true } });
    await new Promise((r) => setTimeout(r, 0));
    expect(s.events).toContainEqual({ event: "text", data: { text: "echo hi", turnId: expect.any(String) } });
  });
  it("runs Live requests on the same chat agent with thinking and normal approval controls", async () => {
    const events: any[] = [];
    let voice!: Parameters<Deps["startVoice"]>[0];
    const makeAgent = vi.fn((h: Parameters<Deps["makeAgent"]>[0]) => ({
      async send(text: string, opts?: { thinking?: boolean }) {
        if (text === "hello") return "hi";
        expect(opts?.thinking).toBe(true);
        const answer = await h.ask({ name: "composio_execute", risk: "external" }, { action: "read mail" });
        return answer === "allow" ? "Approved" : "Denied";
      },
    }));
    const rpc = new Rpc({
      composioStatus: async () => "connected",
      makeAgent,
      startVoice: async h => { voice = h; return { sendAudio() {}, sendText() {}, close() {} }; },
    }, (event, data) => events.push({ event, data }));
    await rpc.handle({ method: "chat.send", params: { text: "hello" } });
    await vi.waitFor(() => expect(events.some(e => e.event === "chat.done")).toBe(true));
    await rpc.handle({ method: "voice.start" });
    await rpc.handle({ method: "voice.thinking", params: { enabled: true } });
    const controller = new AbortController();
    voice.events.onText("Read my Gmail inbox", "user");
    const work = voice.events.onChatRequest!("Check mail", controller.signal);
    await vi.waitFor(() => expect(events.some(e => e.event === "permission.request")).toBe(true));
    const card = events.find(e => e.event === "permission.request");
    expect(makeAgent).toHaveBeenCalledOnce();
    expect(events.some(e => e.event === "voice.work")).toBe(true);
    await rpc.handle({ method: "permission.reply", params: { id: card.data.id, decision: "deny" } });
    expect(await work).toBe("Denied");
    await rpc.handle({ method: "voice.stop" });
    await expect(voice.events.onChatRequest!("late", controller.signal)).rejects.toThrow("cancelled");
  });

  it("delivers a Live tool reply before disk persistence but keeps chat.done behind the save", async () => {
    const sessions = memorySessionStore();
    let release!: () => void;
    const saving = new Promise<void>(resolve => { release = resolve; });
    sessions.save = vi.fn(() => saving).mockResolvedValueOnce(undefined);
    const events: string[] = [];
    let voice!: Parameters<Deps["startVoice"]>[0];
    const rpc = new Rpc({
      sessions,
      makeAgent: () => ({
        history: [{ role: "user", parts: [{ type: "text", text: "query" }] }],
        send: async () => "Result ready",
      }),
      startVoice: async h => { voice = h; return { sendAudio() {}, sendText() {}, close() {} }; },
    }, name => events.push(name));
    await rpc.handle({ method: "voice.start" });
    voice.events.onText("Create a short guide", "user");
    const reply = await voice.events.onChatRequest!("query", new AbortController().signal);
    expect(reply).toBe("Result ready");
    await vi.waitFor(() => expect(sessions.save).toHaveBeenCalledTimes(2));
    expect(events).not.toContain("chat.done");
    release();
    await vi.waitFor(() => expect(events).toContain("chat.done"));
    await rpc.handle({ method: "voice.stop" });
  });

  it("carries the original PDF brief through a failed Live handoff, without duplicate work", async () => {
    const s = setup(async text => {
      if (text.startsWith("Create a detailed Java PDF book")) throw Object.assign(new Error("Fixture malformed model response"), { code: "MALFORMED_RESPONSE" });
      return text;
    });
    await s.rpc.handle({ method: "voice.start" });
    const v = s.vh().events;
    const send = (text: string) => v.onChatRequest(text, new AbortController().signal);
    const brief = "Create a detailed Java PDF book with a table of contents, examples, and exercises.";
    v.onText(brief, "user");
    await expect(send("Write a Java booklet")).rejects.toMatchObject({ code: "MALFORMED_RESPONSE" });
    await vi.waitFor(() => expect(s.events.some(e => e.event === "chat.done")).toBe(true));
    expect(await send("Try a second write")).toContain("already handed off");
    v.onTurnComplete();
    v.onText("Yes.", "user");
    const resumed = await send("User agreed");
    expect(resumed).toContain(brief);
    expect(resumed).toContain("last successful chapter checkpoint");
    expect(resumed).toContain("do not repeat completed actions");
    await vi.waitFor(() => expect(s.events.filter(e => e.event === "chat.done")).toHaveLength(2));
    v.onTurnComplete();
    v.onText("What time is it?", "user");
    v.onTurnComplete();
    v.onText("Yes", "user");
    expect(await send("Yes")).toMatch(/repeat/);
    expect(s.events.filter(e => e.event === "chat.done")).toHaveLength(2);
    await s.rpc.handle({ method: "voice.stop" });
    await s.rpc.handle({ method: "voice.start" });
    const newVoice = s.vh().events;
    newVoice.onText("Yes", "user");
    expect(await newVoice.onChatRequest("Yes", new AbortController().signal)).toMatch(/repeat/);
    await s.rpc.handle({ method: "voice.stop" });
  });


  it("speaks task progress before the final result and applies a voice follow-up to the owned brief", async () => {
    let onVoice!: Parameters<Deps["startVoice"]>[0]["events"];
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const emitted: any[] = [];
    const sent: string[] = [];
    const speak = vi.fn(async () => ({ pcmBase64: "AAA=", sampleRate: 24_000 }));
    const rpc = new Rpc({
      sessions: memorySessionStore(),
      makeAgent: h => ({ async send(text) {
        sent.push(text);
        if (sent.length === 1) {
          h.onToolStart("create_pdf", { filename: "private.pdf" }, "draft");
          h.onToolEnd("create_pdf", {}, { ok: true, ms: 1 }, "draft");
          await pending;
        }
        return sent.length === 1 ? "Draft saved." : "Exercises added to the same guide.";
      } }),
      speakTaskProgress: speak,
      startVoice: async h => { onVoice = h.events; return { sendAudio() {}, sendText() {}, close() {} }; },
    }, (event, data) => emitted.push({ event, data }));
    await rpc.handle({ method: "voice.start" });
    const ask = (said: string, paraphrase: string) => {
      onVoice.onText(said, "user");
      return onVoice.onChatRequest!(paraphrase, new AbortController().signal);
    };
    const first = ask("Make a Java study guide with worked examples.", "Make a generic document.");
    await vi.waitFor(() => expect(emitted.some(e => e.event === "voice.audio" && e.data.source === "task-progress")).toBe(true));
    expect(sent[0]).toBe("Make a Java study guide with worked examples.");
    onVoice.onTurnComplete?.();
    expect(await ask("What's done?", "Show progress")).toMatch(/PDF step finished/);
    expect(sent).toHaveLength(1);
    onVoice.onTurnComplete?.();
    const followUp = ask("Add exercises.", "New guide.");
    expect(sent).toHaveLength(1);
    finish();
    expect(await first).toBe("Draft saved.");
    expect(await followUp).toBe("Exercises added to the same guide.");
    expect(sent[1]).toContain("Make a Java study guide with worked examples.");
    expect(sent[1]).toContain("Do not restart, repeat completed effects");
    expect(sent[1]).toContain("Add exercises.");
    onVoice.onTurnComplete?.();
    expect(await ask("What did you do?", "Final status")).toMatch(/previous request finished/);
    expect(sent).toHaveLength(2);
    await rpc.handle({ method: "voice.stop" });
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
    await s.rpc.handle({ method: "voice.audioEnd", params: {} });
    expect(s.voice.endAudio).toHaveBeenCalledOnce();
    s.vh().events.onTurnComplete();
    s.vh().events.onInterrupted();
    expect(s.events.map((e) => e.event).filter((e) => e !== "activity")).toEqual(["voice.audio", "voice.turnComplete", "voice.interrupted"]);
    await s.rpc.handle({ method: "voice.stop" });
    expect(s.voice.close).toHaveBeenCalled();
  });
  it("LIVE-10 returns a truthful end receipt, including unsupported older sessions", async () => {
    const s = setup();
    const end = () => s.rpc.handle({ method: "voice.audioEnd" }).then(reply => reply.result);
    expect(await end()).toEqual({ ok: false, code: "not_sent" });
    await s.rpc.handle({ method: "voice.start" });
    expect(await end()).toEqual({ ok: false, code: "unsupported" });
    s.voice.endAudio.mockReturnValueOnce({ ok: true, state: "no_audio" })
      .mockReturnValueOnce({ ok: true, state: "queued" })
      .mockReturnValueOnce({ ok: false, code: "delivery_unknown" });
    expect(await end()).toEqual({ ok: true, state: "no_audio" });
    expect(await end()).toEqual({ ok: true, state: "queued" });
    expect(await end()).toEqual({ ok: false, code: "delivery_unknown" });
    await s.rpc.handle({ method: "voice.stop" });
  });

  it("LIVE-01/02 scopes the drain advisory and chooses graceful stop only on explicit intent", async () => {
    const s = setup();
    const graceful = vi.fn();
    Object.assign(s.voice, { closeGracefully: graceful });
    await s.rpc.handle({ method: "voice.start" });
    s.vh().events.onDraining?.();
    expect(s.events.filter((event) => event.event === "voice.draining")).toHaveLength(1);
    await s.rpc.handle({ method: "voice.stop", params: { graceful: true } });
    expect(graceful).toHaveBeenCalledOnce();
    expect(s.voice.close).not.toHaveBeenCalled();
    s.vh().events.onDraining?.();
    expect(s.events.filter((event) => event.event === "voice.draining")).toHaveLength(1);
    await s.rpc.handle({ method: "voice.start" });
    await s.rpc.handle({ method: "voice.stop" });
    expect(s.voice.close).toHaveBeenCalledOnce();
  });

  it("LIVE-14 returns the safe typed admission failure without claiming there is a session", async () => {
    const rpc = new Rpc({
      makeAgent: () => ({ send: async () => "" }),
      startVoice: async () => { throw new LiveStartFailure("concurrent"); },
    }, () => {});
    expect((await rpc.handle({ method: "voice.start" })).result).toEqual({ ok: false, failure: "concurrent" });
    expect((await rpc.handle({ method: "voice.audioEnd" })).result).toEqual({ ok: false, code: "not_sent" });
  });

  it("does not resurrect a session closed before startup returns", async () => {
    const close = vi.fn();
    const events: string[] = [];
    const rpc = new Rpc({
      makeAgent: () => ({ send: async () => "" }),
      startVoice: async ({ events }) => {
        events.onClose("disconnected");
        events.onText("late transcript", "model");
        return { sendAudio() {}, sendText() {}, close };
      },
    }, (name) => events.push(name));
    const reply = await rpc.handle({ id: 1, method: "voice.start" });
    expect(reply.result).toEqual({ ok: false, stopped: true });
    expect(events).not.toContain("voice.transcript");
    expect(close).toHaveBeenCalledOnce();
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
