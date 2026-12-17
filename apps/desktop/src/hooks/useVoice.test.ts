import { afterEach, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  i: 0, slots: [] as any[], active: "chat", modal: false, prepare: vi.fn(),
  audio: null as any,
}));
vi.mock("react", () => ({
  useRef: (value: unknown) => (harness.slots[harness.i++] ??= { current: value }),
  useState: (value: unknown) => {
    const index = harness.i++;
    if (!(index in harness.slots)) harness.slots[index] = value;
    return [harness.slots[index], (next: any) => { harness.slots[index] = typeof next === "function" ? next(harness.slots[index]) : next; }];
  },
  useMemo: (fn: () => unknown) => (harness.slots[harness.i++] ??= fn()),
  useCallback: (fn: unknown) => fn,
  useEffect: (fn: () => unknown) => { const index = harness.i++; if (!(index in harness.slots)) harness.slots[index] = fn(); },
}));
vi.mock("../audio/engine.js", () => ({ AudioEngine: class {
  muted = true;
  hasPlayback = false;
  drainingPlayback = false;
  onPlaybackDrained?: () => void;
  onPlaybackFailure?: (error: unknown) => void;
  preparePlayback = vi.fn(async () => true);
  constructor() { harness.audio = this; }
  setOpen = async () => {};
  chunk?: (frame: string) => void;
  startMic = async (chunk: (frame: string) => void) => { this.chunk = chunk; };
  enqueue = async () => { this.hasPlayback = true; return true; };
  flush = () => { this.hasPlayback = false; };
  drainPlayback = vi.fn(() => { this.drainingPlayback = true; });
  close = vi.fn(() => { this.drainingPlayback = false; this.flush(); });
}}));
vi.mock("../lib/auth.js", () => ({ getAuthApi: () => ({ livePrepare: harness.prepare, liveCancel: async () => {} }) }));
vi.mock("../lib/layout/store.js", () => ({ layoutStore: { getState: () => ({ activityBar: { active: harness.active } }), setActive: (value: string) => {harness.active=value;} } }));
vi.mock("../lib/workbench/notify.js", () => ({ notify: { push: vi.fn() } }));
import { livePlaybackNotice, useVoice } from "./useVoice.js";
import { notify } from "../lib/workbench/notify.js";
import { intents } from "../lib/sidebar/intents.js";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function fixture() {
  harness.slots = [];
  harness.active = "chat";
  harness.modal = false;
  harness.prepare.mockReset();
  vi.mocked(notify.push).mockClear();
  const handlers = new Map<string, (e: any) => void>();
  vi.stubGlobal("window", { addEventListener: (name: string, fn: (e: any) => void) => handlers.set(name, fn) });
  vi.stubGlobal("document", { querySelector: () => harness.modal ? {} : null });
  let event!: (name: string, payload?: unknown) => void;
  const tp = { request: vi.fn(async (_method?: string, _payload?: unknown, _deadline?: number) => ({ ok: true } as { ok: boolean; state?: string; code?: string; failure?: string })), call: vi.fn(), onEvent: (fn: typeof event) => { event = fn; } };
  const render = () => { harness.i = 0; return useVoice(tp as any, () => {}); };
  const key = (target: unknown = null) => {
    const preventDefault = vi.fn();
    handlers.get("keydown")!({ code: "KeyM", target, preventDefault });
    return preventDefault;
  };
  const space = (name: "keydown" | "keyup") => handlers.get(name)!({ code: "Space", target: null, preventDefault: vi.fn() });
  return { tp, render, key, space, event: (name: string, payload?: unknown) => event(name, payload) };
}

it("V11 starts a fresh attempt while canceled startup is pending and ignores its late result", async () => {
  const f = fixture();
  let late!: (response: unknown) => void;
  harness.prepare.mockImplementationOnce(() => new Promise(resolve => { late = resolve; })).mockResolvedValueOnce({ ok: true });
  const first = f.render().toggleVoice();
  await Promise.resolve();
  f.render().stopSession();
  await f.render().toggleVoice();
  expect(f.render().live).toBe(true);
  late({ ok: true });
  await first;
  expect(f.tp.request).toHaveBeenCalledTimes(1);
  expect(f.render().live).toBe(true);
});

it.each([
  ["auth_expired", /fresh sign-in/, "Open AiMagic account"],
  ["not_enabled", /doesn't have Live Voice enabled/, "Open Live Voice setup"],
  ["quota", /usage limit has been reached/, "Open AiMagic account"],
  ["concurrent", /No Live Voice slot/, undefined],
  ["limit_unknown", /didn't say whether/, "Open AiMagic account"],
] as const)("LIVE-14 uses truthful startup guidance for %s without restarting", async (failure, copy, label) => {
  const f = fixture();
  harness.prepare.mockResolvedValue({ ok: true });
  f.tp.request.mockResolvedValueOnce({ ok: false, failure });
  await f.render().toggleVoice();
  expect(f.render().live).toBe(false);
  expect(f.tp.request).toHaveBeenCalledExactlyOnceWith("voice.start", {}, 45_000);
  const notice = vi.mocked(notify.push).mock.calls.at(-1)?.[0];
  expect(notice).toMatchObject({ key: "voice-start", text: expect.stringMatching(copy) });
  expect(notice?.action?.label).toBe(label);
});

it("LIVE-23 pauses only explicit restart after local stop and never assumes lease release", async () => {
  vi.useFakeTimers();
  const f = fixture();
  harness.prepare.mockResolvedValue({ ok: true });
  await f.render().toggleVoice();
  f.render().stopSession();
  await f.render().toggleVoice();
  expect(f.tp.request).toHaveBeenCalledTimes(1);
  expect(notify.push).toHaveBeenLastCalledWith(expect.objectContaining({ key: "voice-stop-settling", text: expect.stringContaining("Recording stopped here") }));
  await vi.advanceTimersByTimeAsync(2500);
  expect(f.tp.request).toHaveBeenCalledTimes(1);
  f.tp.request.mockResolvedValueOnce({ ok: false, failure: "concurrent" });
  await f.render().toggleVoice();
  expect(f.tp.request).toHaveBeenCalledTimes(2);
  expect(notify.push).toHaveBeenLastCalledWith(expect.objectContaining({ key: "voice-start", text: expect.stringContaining("hasn't confirmed release") }));
  expect(f.render().live).toBe(false);
});

it("V12 ignores mute outside a live, unobstructed Chat and on interactive controls", async () => {
  const f = fixture();
  harness.prepare.mockResolvedValue({ ok: true });
  f.render();
  expect(f.key()).not.toHaveBeenCalled();
  await f.render().toggleVoice();
  harness.modal = true;
  expect(f.key()).not.toHaveBeenCalled();
  harness.modal = false;
  harness.active = "settings";
  expect(f.key()).not.toHaveBeenCalled();
  harness.active = "chat";
  expect(f.key({ closest: () => ({}) })).not.toHaveBeenCalled();
  expect(f.key()).toHaveBeenCalledOnce();
  expect(f.render().muted).toBe(true);
});

it("LIVE-09 rejects missing mic receipt once, and never retries or forwards another frame", async () => {
  const f = fixture();
  harness.prepare.mockResolvedValue({ ok: true });
  await f.render().toggleVoice();
  f.tp.request.mockResolvedValueOnce({ ok: false });
  harness.audio.chunk("AAA=");
  await vi.waitFor(() => expect(f.render().status).toBe("unavailable"));
  expect(f.tp.request).toHaveBeenCalledWith("voice.audio", { pcmBase64: "AAA=" }, 1_500);
  expect(f.tp.call).toHaveBeenCalledExactlyOnceWith("voice.stop", { graceful: false });
  expect(notify.push).toHaveBeenLastCalledWith(expect.objectContaining({ key: "voice-mic-delivery" }));
  harness.audio.chunk("AAA=");
  expect(f.tp.request.mock.calls.filter(([method]) => method === "voice.audio")).toHaveLength(1);
});

it("LIVE-09 ignores a failed receipt after the owner stops, without stopping the replacement session", async () => {
  const f = fixture();
  harness.prepare.mockResolvedValue({ ok: true });
  await f.render().toggleVoice();
  let reject!: (error: Error) => void;
  f.tp.request.mockImplementationOnce(() => new Promise((_, no) => { reject = no; }));
  harness.audio.chunk("AAA=");
  vi.useFakeTimers();
  f.render().stopSession();
  await vi.advanceTimersByTimeAsync(2500);
  await f.render().toggleVoice();
  reject(new Error("fixture rejected"));
  await Promise.resolve(); await Promise.resolve();
  expect(f.render().live).toBe(true);
  expect(f.tp.call).toHaveBeenCalledExactlyOnceWith("voice.stop", { graceful: true });
});

it("LIVE-11 flags a missing PTT tail and sends one end without starting another turn mid-flush", async () => {
  const f = fixture();
  harness.prepare.mockResolvedValue({ ok: true });
  f.render();
  await f.render().pushToTalk(true);
  f.space("keydown");
  harness.audio.muted = false;
  let finish!: (receipt: "incomplete") => void;
  harness.audio.setOpen = vi.fn(async (open: boolean, flush?: boolean) => {
    harness.audio.muted = !open;
    if (flush) return new Promise(resolve => { finish = resolve; });
  });
  f.space("keyup");
  f.space("keydown");
  f.space("keyup");
  expect(f.tp.request.mock.calls.filter(([method]) => method === "voice.audioEnd")).toHaveLength(0);
  f.tp.request.mockResolvedValueOnce({ ok: true, state: "queued" });
  finish("incomplete");
  await vi.waitFor(() => expect(f.tp.request.mock.calls.filter(([method]) => method === "voice.audioEnd")).toHaveLength(1));
  expect(vi.mocked(notify.push)).toHaveBeenCalledWith(expect.objectContaining({ key: "voice-mic-tail", tone: "warn" }));
});

async function activePtt() {
  const f = fixture();
  harness.prepare.mockResolvedValue({ ok: true });
  f.render();
  await f.render().pushToTalk(true);
  f.space("keydown");
  harness.audio.muted = false;
  harness.audio.setOpen = vi.fn(async (open: boolean) => { harness.audio.muted = !open; });
  return f;
}

it.each(["no_audio", "queued"] as const)("LIVE-10 leaves the active connection healthy on %s", async state => {
  const f = await activePtt();
  f.tp.request.mockResolvedValueOnce({ ok: true, state });
  f.space("keyup");
  await vi.waitFor(() => expect(f.tp.request).toHaveBeenCalledWith("voice.audioEnd", {}, 1_500));
  expect(f.render().live).toBe(true);
  expect(f.tp.call).not.toHaveBeenCalled();
  expect(notify.push).not.toHaveBeenCalled();
});

it("LIVE-17 displays a neutral provider advisory without disconnecting or requiring a reconnect", async () => {
  const f = fixture();
  harness.prepare.mockResolvedValue({ ok: true });
  await f.render().toggleVoice();
  f.event("voice.providerGoingAway", { message: "fixture raw provider detail" });
  expect(notify.push).toHaveBeenCalledExactlyOnceWith({
    tone: "info", key: "voice-provider-going-away", text: "The voice provider is preparing to end this session. Finish this turn if you can.",
  });
  expect(f.render().live).toBe(true);
  expect(f.tp.call).not.toHaveBeenCalled();
});

it("LIVE-10 stops once when older/unsupported or uncertain receipt cannot finish the turn", async () => {
  const f = await activePtt();
  f.tp.request.mockResolvedValueOnce({ ok: true }); // old optimistic sidecar reply is not evidence
  f.space("keyup");
  await vi.waitFor(() => expect(f.render().live).toBe(false));
  expect(f.tp.call).toHaveBeenCalledExactlyOnceWith("voice.stop", { graceful: false });
  expect(notify.push).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: "voice-audio-end" }));
  expect(f.tp.request.mock.calls.filter(([method]) => method === "voice.audioEnd")).toHaveLength(1);
});

it("LIVE-10 close-first and later request rejection yield one notice and no replay", async () => {
  const f = await activePtt();
  let reject!: (error: Error) => void;
  f.tp.request.mockImplementationOnce(() => new Promise((_, no) => { reject = no; }));
  f.space("keyup");
  await vi.waitFor(() => expect(f.tp.request).toHaveBeenCalledWith("voice.audioEnd", {}, 1_500));
  f.event("voice.closed", { code: "upstream_failed" });
  expect(notify.push).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: "voice-audio-end" }));
  await f.render().toggleVoice();
  reject(new Error("late fixture transport loss"));
  await Promise.resolve(); await Promise.resolve();
  expect(f.render().live).toBe(true);
  expect(f.tp.call).not.toHaveBeenCalled();
  expect(notify.push).toHaveBeenCalledOnce();
});

it("LIVE-13 closes the connected gateway when microphone permission times out", async () => {
  const f = fixture();
  harness.prepare.mockResolvedValue({ ok: true });
  f.render();
  harness.audio.startMic = vi.fn().mockRejectedValue(Object.assign(new Error("deadline"), { name: "MicPermissionTimeoutError" }));
  await f.render().toggleVoice();
  expect(f.tp.request).toHaveBeenCalledWith("voice.start", {}, 45_000);
  expect(f.tp.call).toHaveBeenCalledWith("voice.stop", { graceful: false });
  expect(f.render().status).toBe("unavailable");
  expect(vi.mocked(notify.push)).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("stopped waiting for microphone permission") }));
});

it.each(["completed", "session_limit"])("LIVE-19 drains only admitted audio on %s, then a new session cuts the old output", async (code) => {
  const f = fixture();
  harness.prepare.mockResolvedValue({ ok: true });
  await f.render().toggleVoice();
  const engine = harness.audio;
  const enqueue = engine.enqueue = vi.fn(async () => { engine.hasPlayback = true; return true; });
  f.event("voice.audio", { pcmBase64: "AAA=" });
  f.event("voice.closed", { code });
  expect(f.render().live).toBe(false);
  expect(engine.drainPlayback).toHaveBeenCalledOnce();
  expect(engine.close).not.toHaveBeenCalled();
  f.event("voice.audio", { pcmBase64: "AAA=" });
  expect(enqueue).toHaveBeenCalledOnce();
  await f.render().toggleVoice();
  expect(engine.close).toHaveBeenCalledOnce();
  expect(f.render().live).toBe(true);
});

it.each(["voice.interrupted", "sidecar.disconnected", "stop"])("LIVE-19 cuts already draining output immediately on %s", async (event) => {
  const f = fixture();
  harness.prepare.mockResolvedValue({ ok: true });
  await f.render().toggleVoice();
  const engine = harness.audio;
  f.event("voice.closed", { code: "completed" });
  if (event === "stop") f.render().stopSession(); else f.event(event);
  expect(engine.drainPlayback).toHaveBeenCalledOnce();
  expect(engine.close).toHaveBeenCalledOnce();
});

it.each([undefined, "revoked", "backpressure"])("LIVE-19 cuts output rather than draining on abrupt close %s", async (code) => {
  const f = fixture();
  harness.prepare.mockResolvedValue({ ok: true });
  await f.render().toggleVoice();
  const engine = harness.audio;
  f.event("voice.closed", { code });
  expect(engine.drainPlayback).not.toHaveBeenCalled();
  expect(engine.close).toHaveBeenCalledOnce();
  expect(f.render().live).toBe(false);
});

it("LIVE-16 clears only the matching role's interim caption on an empty final", async () => {
  const f = fixture();
  harness.prepare.mockResolvedValue({ ok: true });
  await f.render().toggleVoice();
  f.event("voice.caption", { role: "model", text: "Current model caption" });
  f.event("voice.caption", { role: "user", text: "" });
  expect(f.render().caption).toEqual({ role: "model", text: "Current model caption" });
  f.event("voice.caption", { role: "model", text: "" });
  expect(f.render().caption).toBeNull();
});

it("LIVE-06/LIVE-08 warn about the active lease and authorization without restarting Voice", async () => {
  const f = fixture();
  harness.prepare.mockResolvedValue({ ok: true });
  vi.useFakeTimers();
  await f.render().toggleVoice();
  vi.mocked(notify.push).mockClear();
  f.event("voice.sessionDeadline", { expiresAt: new Date(Date.now() + 40_000).toISOString() });
  await vi.advanceTimersByTimeAsync(9_000);
  expect(notify.push).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(notify.push).toHaveBeenCalledWith(expect.objectContaining({ key: "voice-session-deadline" }));
  f.event("voice.authExpiring", { expiresAt: new Date(Date.now() + 12_000).toISOString(), graceMs: 3000 });
  expect(notify.push).toHaveBeenCalledWith(expect.objectContaining({ key: "voice-auth-expiring",
    text: expect.stringMatching(/12 seconds.*up to 3 seconds.*can end sooner/) }));
  expect(f.tp.request).toHaveBeenCalledTimes(1);
  f.event("voice.sessionDeadline", { expiresAt: new Date(Date.now() + 40_000).toISOString() });
  f.render().stopSession();
  vi.mocked(notify.push).mockClear();
  await vi.advanceTimersByTimeAsync(40_000);
  expect(notify.push).not.toHaveBeenCalled();
});

it("V09 keeps Speaking through turnComplete until local playback drains", async () => {
  const f = fixture();
  harness.prepare.mockResolvedValue({ ok: true });
  await f.render().toggleVoice();
  f.event("voice.audio", { pcmBase64: "AAA=" });
  await Promise.resolve();
  expect(f.render().status).toBe("speaking");
  f.event("voice.turnComplete");
  expect(f.render().status).toBe("speaking");
  harness.audio.hasPlayback = false;
  harness.audio.onPlaybackDrained();
  expect(f.render().status).toBe("listening");
});

it("primes output before authorization awaits and retries only local output from the toast", async () => {
  const f = fixture();
  let ready!: (reply: unknown) => void;
  harness.prepare.mockImplementation(() => new Promise(resolve => { ready = resolve; }));
  const start = f.render().toggleVoice();
  expect(harness.audio.preparePlayback).toHaveBeenCalledOnce();
  expect(f.tp.request).not.toHaveBeenCalled();
  await Promise.resolve();
  ready({ ok: true });
  await start;
  harness.audio.enqueue = vi.fn().mockRejectedValue({ code: "output-blocked" });
  f.event("voice.audio", { pcmBase64: "AAA=" });
  await Promise.resolve(); await Promise.resolve();
  const options = vi.mocked(notify.push).mock.calls.at(-1)?.[0];
  expect(options).toMatchObject({ key: "voice-playback", action: { label: "Try audio again" } });
  options?.action?.run();
  expect(harness.audio.preparePlayback).toHaveBeenCalledTimes(2);
  expect(f.tp.request).toHaveBeenCalledTimes(1);
  expect(harness.audio.enqueue).toHaveBeenCalledOnce();
  f.render().stopSession();
  options?.action?.run();
  expect(harness.audio.preparePlayback).toHaveBeenCalledTimes(2);
});

it("distinguishes malformed Live audio and a backed-up output without blaming the output device", () => {
  expect(livePlaybackNotice({ code: "invalid-audio" })).toMatchObject({ text: expect.stringContaining("couldn’t be read"), retry: false });
  expect(livePlaybackNotice({ code: "backlog" })).toMatchObject({ text: expect.stringContaining("faster than it could play"), retry: false });
  expect(livePlaybackNotice({ code: "output-blocked" }).retry).toBe(true);
});

it("offers a Settings action after failed enrollment preflight without attempting capture or enrollment", async () => {
  const f = fixture();
  harness.prepare.mockResolvedValue({ok:false,reason:"not-enrolled",error:"Synthetic device setup required."});
  await f.render().toggleVoice();
  expect(f.tp.request).not.toHaveBeenCalled();
  expect(f.render().status).toBe("unavailable");
  expect(harness.active).toBe("chat");
  const options=vi.mocked(notify.push).mock.calls.at(-1)?.[0];
  expect(options).toMatchObject({text:"Synthetic device setup required.",action:{label:"Open Live Voice setup"}});
  options?.action?.run();
  expect(harness.active).toBe("settings");
  expect(intents.get().settingsSection).toBe("voice");
});
