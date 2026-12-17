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
  onPlaybackDrained?: () => void;
  onPlaybackFailure?: (error: unknown) => void;
  preparePlayback = vi.fn(async () => true);
  constructor() { harness.audio = this; }
  setOpen = async () => {};
  startMic = async () => {};
  enqueue = async () => { this.hasPlayback = true; return true; };
  flush = () => { this.hasPlayback = false; };
  close = () => this.flush();
}}));
vi.mock("../lib/auth.js", () => ({ getAuthApi: () => ({ livePrepare: harness.prepare, liveCancel: async () => {} }) }));
vi.mock("../lib/layout/store.js", () => ({ layoutStore: { getState: () => ({ activityBar: { active: harness.active } }), setActive: (value: string) => {harness.active=value;} } }));
vi.mock("../lib/workbench/notify.js", () => ({ notify: { push: vi.fn() } }));
import { livePlaybackNotice, useVoice } from "./useVoice.js";
import { notify } from "../lib/workbench/notify.js";
import { intents } from "../lib/sidebar/intents.js";

afterEach(() => vi.unstubAllGlobals());

function fixture() {
  harness.slots = [];
  harness.active = "chat";
  harness.modal = false;
  harness.prepare.mockReset();
  const handlers = new Map<string, (e: any) => void>();
  vi.stubGlobal("window", { addEventListener: (name: string, fn: (e: any) => void) => handlers.set(name, fn) });
  vi.stubGlobal("document", { querySelector: () => harness.modal ? {} : null });
  let event!: (name: string, payload?: unknown) => void;
  const tp = { request: vi.fn(async () => ({ ok: true })), call: vi.fn(), onEvent: (fn: typeof event) => { event = fn; } };
  const render = () => { harness.i = 0; return useVoice(tp as any, () => {}); };
  const key = (target: unknown = null) => {
    const preventDefault = vi.fn();
    handlers.get("keydown")!({ code: "KeyM", target, preventDefault });
    return preventDefault;
  };
  return { tp, render, key, event: (name: string, payload?: unknown) => event(name, payload) };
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
