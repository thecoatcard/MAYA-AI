import { afterEach, expect, it, vi } from "vitest";
import { AudioEngine, MAX_PLAYBACK_SAMPLES } from "./engine.js";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { voiceDisconnectNotice } from "../../shared/liveAvailability.js";
import { resample } from "./pcm.js";

afterEach(() => vi.unstubAllGlobals());

it.each([44100, 48000])("keeps a second of microphone audio below the Live frame cap at %i Hz", (sampleRate) => {
  const packets: Float32Array[] = [];
  class Processor {
    port = { onmessage: (_: { data: { type: string; epoch: number } }) => {}, postMessage: (chunk: { pcm: Float32Array }) => packets.push(chunk.pcm) };
  }
  type Capture = Processor & { process(inputs: Float32Array[][]): boolean };
  let capture!: Capture;
  runInNewContext(readFileSync(new URL("../../public/capture-worklet.js", import.meta.url), "utf8"), {
    sampleRate, AudioWorkletProcessor: Processor,
    registerProcessor(name: string, Worklet: new () => Capture) {
      expect(name).toBe("capture");
      capture = new Worklet();
    },
  });
  capture.port.onmessage({ data: { type: "open", epoch: 1 } });
  for (let i = 0; i < sampleRate; i += 128) {
    capture.process([[new Float32Array(Math.min(128, sampleRate - i)).fill(0.5)]]);
  }
  expect(packets).toHaveLength(25);
  expect(packets.reduce((n, chunk) => n + resample(chunk, sampleRate, 16000).length, 0)).toBe(16000);
});

it("ignores queued microphone packets from an earlier call", async () => {
  const node = { port: { postMessage: vi.fn(), onmessage: null as null | ((e: { data: { epoch: number; pcm: Float32Array } }) => void) } };
  const track = { enabled: true, stop: vi.fn() };
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => stream } });
  vi.stubGlobal("AudioContext", function () {
    return { state: "running", audioWorklet: { addModule: async () => {} }, sampleRate: 48000,
      createMediaStreamSource: () => ({ connect() {} }), createAnalyser: () => ({}), close: async () => {} };
  });
  vi.stubGlobal("AudioWorkletNode", function () { return node; });
  const engine = new AudioEngine();
  const send = vi.fn();
  await engine.startMic(send);
  engine.setOpen(true);
  const queued = node.port.onmessage!;
  queued({ data: { epoch: 1, pcm: new Float32Array(1920) } });
  engine.close();
  engine.setOpen(true);
  queued({ data: { epoch: 1, pcm: new Float32Array(1920) } });
  expect(send).toHaveBeenCalledOnce();
  expect(track.stop).toHaveBeenCalledOnce();
});

it("releases the microphone if permission resolves after voice was cancelled", async () => {
  const track = { enabled: true, stop: vi.fn() };
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
  const ctx = vi.fn();
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => stream } });
  vi.stubGlobal("AudioContext", ctx);
  const engine = new AudioEngine();
  const closed = new AbortController();
  const starting = engine.startMic(vi.fn(), closed.signal);
  closed.abort();
  await expect(starting).rejects.toMatchObject({ name: "AbortError" });
  expect(track.enabled).toBe(false);
  expect(track.stop).toHaveBeenCalledOnce();
  expect(ctx).not.toHaveBeenCalled();
});

it("starts one playback context for concurrent chunks and discards a flushed backlog", async () => {
  let load!: () => void;
  const worklet = new Promise<void>((resolve) => { load = resolve; });
  const postMessage = vi.fn();
  const ctx = vi.fn(function () {
    return { audioWorklet: { addModule: () => worklet }, destination: {}, state: "running",
      createAnalyser: () => ({}), close: async () => {} };
  });
  vi.stubGlobal("AudioContext", ctx);
  vi.stubGlobal("AudioWorkletNode", function () { return { port: { postMessage }, connect() {} }; });
  const engine = new AudioEngine();
  const one = engine.enqueue("AAA=");
  const two = engine.enqueue("AAA=");
  expect(ctx).toHaveBeenCalledOnce();
  engine.flush();
  load();
  await Promise.all([one, two]);
  expect(postMessage).not.toHaveBeenCalled();
  expect(await engine.enqueue("AAA=")).toBe(true);
  expect(postMessage).toHaveBeenCalledOnce();
  engine.close();
});

function fakeCapture(worklet = Promise.resolve()) {
  const track = Object.assign(new EventTarget(), { enabled: true, stop: vi.fn() });
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
  const close = vi.fn(async () => {});
  const ctx = vi.fn(function () { return { state: "running", sampleRate: 16000,
    audioWorklet: { addModule: () => worklet }, close, createAnalyser: () => ({}),
    createMediaStreamSource: () => ({ connect() {} }) }; });
  const postMessage = vi.fn();
  const port: { postMessage: typeof postMessage; onmessage?: ((e: any) => void) | null } = { postMessage };
  const node = { port, onprocessorerror: null as (() => void) | null };
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => stream } });
  vi.stubGlobal("AudioContext", ctx);
  vi.stubGlobal("AudioWorkletNode", function () { return node; });
  return { track, ctx, close, port, node };
}

it("V01 releases the locally acquired stream even if worklet startup never settles", async () => {
  const f = fakeCapture(new Promise(() => {}));
  const abort = new AbortController();
  const pending = new AudioEngine().startMic(vi.fn(), abort.signal);
  await vi.waitFor(() => expect(f.ctx).toHaveBeenCalledOnce());
  abort.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(f.track.stop).toHaveBeenCalledOnce();
  expect(f.close).toHaveBeenCalledOnce();
});

it.each(["ended", "processor"])("V03/V04 tears down and reports the current %s failure once", async type => {
  const f = fakeCapture();
  const engine = new AudioEngine();
  const failure = vi.fn();
  await engine.startMic(vi.fn(), undefined, failure);
  if (type === "ended") f.track.dispatchEvent(new Event("ended"));
  else f.node.onprocessorerror?.();
  engine.close();
  expect(failure).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(type === "ended" ? /disconnected/ : /processing stopped/));
  expect(f.track.stop).toHaveBeenCalledOnce();
  expect(f.port.onmessage).toBeNull();
});

it("V05/V06 flushes current worklet tail only on release, and discards canceled/old samples", () => {
  let Capture: any;
  const messages: any[] = [];
  runInNewContext(readFileSync(new URL("../../public/capture-worklet.js", import.meta.url), "utf8"), {
    sampleRate: 16000, AudioWorkletProcessor: class { port = { postMessage: (p: unknown) => messages.push(p) }; },
    registerProcessor: (_name: string, type: unknown) => { Capture = type; },
  });
  const w = new Capture();
  const command = (type: string, epoch: number) => w.port.onmessage({ data: { type, epoch } });
  command("open", 1);
  w.process([[Float32Array.of(0.1, 0.2)]]);
  command("discard", 1);
  command("open", 2);
  command("flush", 1);
  w.process([[Float32Array.of(0.5, 0.75)]]);
  command("flush", 2);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({ epoch: 2, final: true });
  expect(Array.from(messages[0].pcm)).toEqual([0.5, 0.75]);
});

it("V05/V06 forwards only the owned partial before resolving end, ignoring later old frames", async () => {
  const f = fakeCapture();
  const engine = new AudioEngine();
  const send = vi.fn();
  await engine.startMic(send);
  await engine.setOpen(true);
  const epoch = (f.port.postMessage.mock.calls[0][0] as any).epoch;
  const finish = engine.setOpen(false, true);
  f.port.onmessage?.({ data: { epoch, pcm: Float32Array.of(0.5), final: true } });
  await finish;
  await engine.setOpen(true);
  f.port.onmessage?.({ data: { epoch, pcm: Float32Array.of(0.75) } });
  expect(send).toHaveBeenCalledOnce();
  engine.close();
});

it("V08 does not admit a playback chunk if the audio context fails to resume", async () => {
  const postMessage = vi.fn();
  vi.stubGlobal("AudioContext", function () {
    return { audioWorklet: { addModule: async () => {} }, destination: {}, state: "suspended",
      createAnalyser: () => ({}), close: async () => {}, resume: async () => { throw new Error("fixture output unavailable"); } };
  });
  vi.stubGlobal("AudioWorkletNode", function () { return { port: { postMessage }, connect() {} }; });
  const engine = new AudioEngine();
  await expect(engine.enqueue("AAA=")).rejects.toThrow("fixture output unavailable");
  expect(postMessage).not.toHaveBeenCalled();
  engine.close();
});

it("V10 shows allowlisted recovery and never reflects arbitrary close text", () => {
  expect(voiceDisconnectNotice("models_auth")).toMatch(/Sign in again/);
  expect(voiceDisconnectNotice("models_quota")).toMatch(/quota/);
  expect(voiceDisconnectNotice("network")).toMatch(/Check your internet/);
  expect(voiceDisconnectNotice("untrusted fixture message")).not.toMatch(/fixture/);
});

it("V02 times out a hung microphone resume and permits a fresh take", async () => {
  vi.useFakeTimers();
  try {
    const f = fakeCapture();
    vi.stubGlobal("AudioContext", function () {
      return { audioWorklet: { addModule: async () => {} }, state: "suspended",
        resume: () => new Promise(() => {}), close: f.close };
    });
    const engine = new AudioEngine();
    const expected = expect(engine.startMic(vi.fn())).rejects.toMatchObject({ name: "TimeoutError" });
    await vi.advanceTimersByTimeAsync(3001);
    await expected;
    expect(f.track.stop).toHaveBeenCalledOnce();
    const next = fakeCapture();
    await engine.startMic(vi.fn());
    expect(next.ctx).toHaveBeenCalledOnce();
    engine.close();
  } finally { vi.useRealTimers(); }
});

it("V07/V09 bounds queued playback and resets only after current audio drains", async () => {
  const postMessage = vi.fn();
  const port: { postMessage: typeof postMessage; onmessage?: (e: any) => void } = { postMessage };
  vi.stubGlobal("AudioContext", function () {
    return { audioWorklet: { addModule: async () => {} }, destination: {}, state: "running",
      createAnalyser: () => ({}), close: async () => {} };
  });
  vi.stubGlobal("AudioWorkletNode", function () { return { port, connect() {} }; });
  const engine = new AudioEngine();
  const drained = engine.onPlaybackDrained = vi.fn();
  const frame = Buffer.alloc(MAX_PLAYBACK_SAMPLES * 2).toString("base64");
  await engine.enqueue(frame);
  const first = postMessage.mock.calls[0][0] as any;
  expect(engine.hasPlayback).toBe(true);
  await expect(engine.enqueue("AAA=")).rejects.toThrow("backlog");
  expect(postMessage).toHaveBeenCalledOnce();
  port.onmessage?.({ data: { epoch: first.epoch - 1, samples: MAX_PLAYBACK_SAMPLES } });
  expect(drained).not.toHaveBeenCalled();
  port.onmessage?.({ data: { epoch: first.epoch, samples: MAX_PLAYBACK_SAMPLES } });
  expect(drained).toHaveBeenCalledOnce();
  expect(engine.hasPlayback).toBe(false);
  await expect(engine.enqueue("AAA=")).resolves.toBe(true);
  engine.close();
});

it("V07 playback worklet bounds its own sample queue and acknowledges only consumed chunks", () => {
  let Playback: any;
  const messages: unknown[] = [];
  runInNewContext(readFileSync(new URL("../../public/playback-worklet.js", import.meta.url), "utf8"), {
    Float32Array, AudioWorkletProcessor: class { port = { postMessage: (p: unknown) => messages.push(p) }; },
    registerProcessor: (_name: string, type: unknown) => { Playback = type; },
  });
  const w = new Playback();
  w.port.onmessage({ data: { epoch: 1, pcm: new Float32Array(MAX_PLAYBACK_SAMPLES).fill(0.5) } });
  w.port.onmessage({ data: { epoch: 1, pcm: Float32Array.of(0.9) } });
  const first = new Float32Array(1);
  w.process([], [[first]]);
  expect(first[0]).toBe(0.5);
  expect(messages).toEqual([{ epoch: 1, samples: 1, overflow: true }]);
  w.process([], [[new Float32Array(MAX_PLAYBACK_SAMPLES - 1)]]);
  expect(messages.at(-1)).toEqual({ epoch: 1, samples: MAX_PLAYBACK_SAMPLES });
});
