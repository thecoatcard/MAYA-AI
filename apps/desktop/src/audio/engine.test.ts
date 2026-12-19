import { afterEach, expect, it, vi } from "vitest";
import { AudioEngine, MAX_PLAYBACK_SAMPLES, MIC_PERMISSION_TIMEOUT_MS, PLAYBACK_DRAIN_TIMEOUT_MS } from "./engine.js";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { voiceDisconnectNotice } from "../../shared/liveAvailability.js";
import { resample } from "./pcm.js";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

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

it("LIVE-13 bounds an unanswered permission prompt and disposes its late stream", async () => {
  vi.useFakeTimers();
  const f = fakeCapture();
  let grant!: (stream: unknown) => void;
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: () => new Promise(resolve => { grant = resolve; }) } });
  const pending = new AudioEngine().startMic(vi.fn());
  const rejection = expect(pending).rejects.toMatchObject({ name: "MicPermissionTimeoutError" });
  await vi.advanceTimersByTimeAsync(MIC_PERMISSION_TIMEOUT_MS);
  await rejection;
  grant({ getAudioTracks: () => [f.track], getTracks: () => [f.track] });
  await Promise.resolve();
  expect(f.track.enabled).toBe(false);
  expect(f.track.stop).toHaveBeenCalledOnce();
  expect(f.ctx).not.toHaveBeenCalled();
});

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
  await expect(finish).resolves.toBe("confirmed");
  await engine.setOpen(true);
  f.port.onmessage?.({ data: { epoch, pcm: Float32Array.of(0.75) } });
  expect(send).toHaveBeenCalledOnce();
  engine.close();
});

it("LIVE-11 reports an unconfirmed microphone tail and drops its late packet", async () => {
  const f = fakeCapture();
  const engine = new AudioEngine();
  const send = vi.fn();
  await engine.startMic(send);
  await engine.setOpen(true);
  const { epoch } = f.port.postMessage.mock.calls[0]![0] as { epoch: number };
  vi.useFakeTimers();
  const end = engine.setOpen(false, true);
  await vi.advanceTimersByTimeAsync(150);
  await expect(end).resolves.toBe("incomplete");
  f.port.onmessage?.({ data: { epoch, pcm: Float32Array.of(0.5), final: true } });
  expect(send).not.toHaveBeenCalled();
  await engine.setOpen(true);
  const cancelled = engine.setOpen(false, true);
  engine.stopMic();
  await expect(cancelled).resolves.toBe("cancelled");
});

it("V08 does not admit a playback chunk if the audio context fails to resume", async () => {
  const postMessage = vi.fn();
  vi.stubGlobal("AudioContext", function () {
    return { audioWorklet: { addModule: async () => {} }, destination: {}, state: "suspended",
      createAnalyser: () => ({}), close: async () => {}, resume: async () => { throw new Error("fixture output unavailable"); } };
  });
  vi.stubGlobal("AudioWorkletNode", function () { return { port: { postMessage }, connect() {} }; });
  const engine = new AudioEngine();
  await expect(engine.enqueue("AAA=")).rejects.toMatchObject({ code: "output-blocked", cause: expect.objectContaining({ message: "fixture output unavailable" }) });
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

it("bounds worklet credit and ignores duplicate or stale playback receipts", async () => {
  const output = fakeDrainOutput();
  const engine = new AudioEngine();
  const drained = engine.onPlaybackDrained = vi.fn();
  const frame = Buffer.alloc(24_000 * 2).toString("base64");
  try {
    for (let i = 0; i < 3; i++) await engine.enqueue(frame);
    const allPosted = () => output.postMessage.mock.calls.reduce((count, [p]) => count + p.pcm.length, 0);
    expect(allPosted()).toBe(2 * 24_000);
    const first = output.postMessage.mock.calls[0][0];
    output.port.onmessage?.({ data: { epoch: first.epoch - 1, id: first.id, samples: first.pcm.length } });
    expect(allPosted()).toBe(2 * 24_000);
    for (let i = 0; i < 12; i++) {
      const p = output.postMessage.mock.calls[i][0];
      const receipt = { epoch: p.epoch, id: p.id, samples: p.pcm.length };
      output.port.onmessage?.({ data: receipt });
      const posted = allPosted();
      output.port.onmessage?.({ data: receipt });
      expect(allPosted()).toBe(posted);
    }
    expect(allPosted()).toBe(3 * 24_000);
    expect(drained).toHaveBeenCalledOnce();
    expect(engine.hasPlayback).toBe(false);
  } finally { engine.close(); }
});

function fakeDrainOutput(module: Promise<void> = Promise.resolve()) {
  const close = vi.fn(async () => {});
  const postMessage = vi.fn();
  const port: { postMessage: typeof postMessage; onmessage?: ((e: any) => void) | null } = { postMessage };
  vi.stubGlobal("AudioContext", function () {
    return { audioWorklet: { addModule: () => module }, destination: {}, state: "running",
      createAnalyser: () => ({}), close };
  });
  vi.stubGlobal("AudioWorkletNode", function () { return { port, connect() {} }; });
  return { close, port, postMessage };
}

it("LIVE-19 drains only accepted pending and queued audio and stops capture immediately", async () => {
  const engine = new AudioEngine();
  const mic = fakeCapture();
  await engine.startMic(vi.fn());
  let release!: () => void;
  const output = fakeDrainOutput(new Promise(resolve => { release = resolve; }));
  const pending = engine.enqueue("AAA=");
  engine.drainPlayback();
  expect(mic.track.stop).toHaveBeenCalledOnce();
  expect(engine.drainingPlayback).toBe(true);
  await expect(engine.enqueue("AAA=")).resolves.toBe(false);
  release();
  await expect(pending).resolves.toBe(true);
  expect(output.close).not.toHaveBeenCalled();
  const packet = output.postMessage.mock.calls[0][0];
  output.port.onmessage?.({ data: { epoch: packet.epoch, id: packet.id, samples: 1 } });
  expect(output.postMessage).toHaveBeenCalledOnce();
  expect(output.close).toHaveBeenCalledOnce();
  expect(engine.drainingPlayback).toBe(false);
});

it("LIVE-19 caps an unacknowledged playback drain and never repeats frames", async () => {
  vi.useFakeTimers();
  const output = fakeDrainOutput();
  const engine = new AudioEngine();
  await engine.enqueue("AAA=");
  engine.drainPlayback();
  await vi.advanceTimersByTimeAsync(PLAYBACK_DRAIN_TIMEOUT_MS - 1);
  engine.drainPlayback(); // duplicate close must not extend the cap
  expect(output.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(output.close).toHaveBeenCalledOnce();
  expect(output.postMessage).toHaveBeenCalledOnce();
  expect(engine.hasPlayback).toBe(false);
});

it("does not open an output for an invalid Live PCM packet", async () => {
  const ctx = vi.fn();
  vi.stubGlobal("AudioContext", ctx);
  const engine = new AudioEngine();
  for (const packet of [undefined, "", "?", "AA=="]) {
    await expect(engine.enqueue(packet)).rejects.toMatchObject({ code: "invalid-audio" });
  }
  expect(ctx).not.toHaveBeenCalled();
});

it("starts output resume before any asynchronous module work and shares it with received audio", async () => {
  const phases: string[] = [];
  const close = vi.fn(async () => {});
  const device = { state: "suspended", sampleRate: 24000, destination: {}, close, createAnalyser: () => ({}),
    resume: async () => { phases.push("resume"); device.state = "running"; },
    audioWorklet: { addModule: async () => { phases.push("module"); } } };
  const ctx = vi.fn(() => { phases.push("context"); return device; });
  const postMessage = vi.fn();
  vi.stubGlobal("AudioContext", ctx);
  vi.stubGlobal("AudioWorkletNode", function () { return { port: { postMessage }, connect() {} }; });
  const engine = new AudioEngine();
  const prepared = engine.preparePlayback();
  expect(phases).toEqual(["context", "resume"]);
  const first = engine.enqueue("AAA=");
  await expect(prepared).resolves.toBe(true);
  await expect(first).resolves.toBe(true);
  expect(ctx).toHaveBeenCalledOnce();
  expect(phases).toEqual(["context", "resume", "module"]);
  expect(postMessage).toHaveBeenCalledOnce();
  engine.close();
});

it("times out a hung playback resume, closes it and permits fresh local output", async () => {
  vi.useFakeTimers();
  const close = vi.fn(async () => {});
  const postMessage = vi.fn();
  const stalled = { state: "suspended", resume: () => new Promise(() => {}), close, audioWorklet: { addModule: async () => {} } };
  const fresh = { state: "running", destination: {}, close, createAnalyser: () => ({}), audioWorklet: { addModule: async () => {} } };
  const ctx = vi.fn().mockImplementationOnce(() => stalled).mockImplementationOnce(() => fresh);
  vi.stubGlobal("AudioContext", ctx);
  vi.stubGlobal("AudioWorkletNode", function () { return { port: { postMessage }, connect() {} }; });
  const engine = new AudioEngine();
  try {
    const expected = expect(engine.preparePlayback()).rejects.toMatchObject({ code: "output-blocked" });
    await vi.advanceTimersByTimeAsync(3000);
    await expected;
    expect(close).toHaveBeenCalledOnce();
    expect(postMessage).not.toHaveBeenCalled();
    await expect(engine.preparePlayback()).resolves.toBe(true);
    await expect(engine.enqueue("AAA=")).resolves.toBe(true);
    expect(ctx).toHaveBeenCalledTimes(2);
  } finally { engine.close(); vi.useRealTimers(); }
});

it("bounds a hung worklet and caps incoming data while output startup is pending", async () => {
  vi.useFakeTimers();
  const close = vi.fn(async () => {});
  vi.stubGlobal("AudioContext", function () { return { state: "running", close, audioWorklet: { addModule: () => new Promise(() => {}) } }; });
  const worklet = vi.fn();
  vi.stubGlobal("AudioWorkletNode", worklet);
  const engine = new AudioEngine();
  try {
    const samplesPerFrame = 360_000;
    const frame = Buffer.alloc(samplesPerFrame * 2).toString("base64");
    const pending = Array.from({ length: MAX_PLAYBACK_SAMPLES / samplesPerFrame }, () =>
      expect(engine.enqueue(frame)).rejects.toMatchObject({ code: "playback-unavailable" }));
    await expect(engine.enqueue("AAA=")).rejects.toMatchObject({ code: "backlog" });
    await vi.advanceTimersByTimeAsync(3000);
    await Promise.all(pending);
    expect(close).toHaveBeenCalledOnce();
    expect(worklet).not.toHaveBeenCalled();
    expect(engine.hasPlayback).toBe(false);
  } finally { engine.close(); vi.useRealTimers(); }
});

it("closes cancelled worklet startup and retires a failed processor before a fresh context", async () => {
  const close = vi.fn(async () => {});
  let release!: () => void;
  const stalled = new Promise<void>(resolve => { release = resolve; });
  const fresh = { state: "running", destination: {}, close, createAnalyser: () => ({}), audioWorklet: { addModule: async () => {} } };
  const ctx = vi.fn().mockImplementationOnce(() => ({ ...fresh, audioWorklet: { addModule: () => stalled } })).mockImplementation(() => fresh);
  const first = { port: { postMessage: vi.fn(), onmessage: null as any }, connect() {}, onprocessorerror: null as (() => void) | null };
  const next = { port: { postMessage: vi.fn(), onmessage: null as any }, connect() {}, onprocessorerror: null as (() => void) | null };
  vi.stubGlobal("AudioContext", ctx);
  vi.stubGlobal("AudioWorkletNode", vi.fn().mockImplementationOnce(() => first).mockImplementationOnce(() => next));
  const engine = new AudioEngine();
  const pending = engine.preparePlayback();
  await Promise.resolve();
  engine.close();
  await expect(pending).resolves.toBe(false);
  await expect(engine.preparePlayback()).resolves.toBe(true);
  release();
  expect(close).toHaveBeenCalledOnce();
  const failures = engine.onPlaybackFailure = vi.fn();
  await expect(engine.enqueue("AAA=")).resolves.toBe(true);
  first.onprocessorerror?.();
  expect(failures).toHaveBeenCalledWith(expect.objectContaining({ code: "playback-unavailable" }), false);
  expect(first.port.onmessage).toBeNull();
  expect(engine.hasPlayback).toBe(false);
  await expect(engine.enqueue("AAA=")).resolves.toBe(true);
  expect(next.port.postMessage).toHaveBeenCalledOnce();
  engine.close();
});

it("only falls back from unsupported fixed rate and resamples 24 kHz wire PCM to the actual output rate", async () => {
  const ctx = vi.fn().mockImplementationOnce(() => { throw new DOMException("fixed rate", "NotSupportedError"); }).mockImplementationOnce(() => ({
    state: "running", sampleRate: 48000, destination: {}, close: async () => {}, createAnalyser: () => ({}), audioWorklet: { addModule: async () => {} },
  }));
  const postMessage = vi.fn();
  vi.stubGlobal("AudioContext", ctx);
  vi.stubGlobal("AudioWorkletNode", function () { return { port: { postMessage }, connect() {} }; });
  const engine = new AudioEngine();
  const pcm = Buffer.alloc(24000 * 2);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(8192, i);
  await expect(engine.enqueue(pcm.toString("base64"))).resolves.toBe(true);
  expect(ctx.mock.calls).toEqual([[{ sampleRate: 24000 }], []]);
  const packets = postMessage.mock.calls.map(([p]) => p.pcm as Float32Array);
  expect(packets.reduce((n, pcm) => n + pcm.length, 0)).toBe(48000);
  expect(packets[0][500]).toBeCloseTo(0.25, 3);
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
  const capacity = 5 * 24_000;
  w.port.onmessage({ data: { epoch: 1, id: 1, pcm: new Float32Array(capacity).fill(0.5) } });
  w.port.onmessage({ data: { epoch: 1, id: 2, pcm: Float32Array.of(0.9) } });
  const first = new Float32Array(1);
  w.process([], [[first]]);
  expect(first[0]).toBe(0.5);
  expect(messages).toEqual([{ epoch: 1, id: 2, samples: 1, overflow: true }]);
  w.process([], [[new Float32Array(capacity - 1)]]);
  expect(messages.at(-1)).toEqual({ epoch: 1, id: 1, samples: capacity });
});

it("plays a complete burst beyond five seconds and keeps draining after a normal close", async () => {
  vi.useFakeTimers();
  try {
    const engine = new AudioEngine();
    const f = fakeDrainOutput();
    const received = Array.from({ length: 8 }, (_, i) => {
      const frame = Buffer.alloc(24_000 * 2);
      for (let j = 0; j < frame.length; j += 2) frame.writeInt16LE(1024 * (i + 1), j);
      return frame.toString("base64");
    });
    expect(await Promise.all(received.map(frame => engine.enqueue(frame)))).toEqual(received.map(() => true));
    engine.drainPlayback();
    let packet = 0, played = 0;
    while (engine.drainingPlayback && packet < 100) {
      const data = f.postMessage.mock.calls[packet++]?.[0];
      expect(data).toBeDefined();
      const want = (Math.floor(played / 24_000) + 1) * 1024 / 32767;
      expect(data.pcm[0]).toBeCloseTo(want, 6);
      expect(data.pcm[data.pcm.length - 1]).toBeCloseTo(want, 6);
      played += data.pcm.length;
      await vi.advanceTimersByTimeAsync(data.pcm.length / 24);
      f.port.onmessage?.({ data: { epoch: data.epoch, id: data.id, samples: data.pcm.length } });
    }
    expect(played).toBe(8 * 24_000);
    expect(f.close).toHaveBeenCalledOnce();
    expect(engine.hasPlayback).toBe(false);
  } finally { vi.useRealTimers(); }
});


it.each([24_000, 48_000])("renders every sample in order through the actual playback worklet at %i Hz", async (sampleRate) => {
  const messages: { epoch: number; id: number; samples: number; overflow?: boolean }[] = [];
  let Worklet: any;
  runInNewContext(readFileSync(new URL("../../public/playback-worklet.js", import.meta.url), "utf8"), {
    Float32Array, sampleRate, AudioWorkletProcessor: class { port = { postMessage: (receipt: typeof messages[number]) => messages.push(receipt) }; },
    registerProcessor: (_: string, type: unknown) => { Worklet = type; },
  });
  const worklet = new Worklet();
  const close = vi.fn(async () => {});
  const port = { onmessage: null as null | ((event: { data: typeof messages[number] }) => void),
    postMessage: (data: unknown) => worklet.port.onmessage({ data }) };
  vi.stubGlobal("AudioContext", function () {
    return { state: "running", sampleRate, close, destination: {}, createAnalyser: () => ({}), audioWorklet: { addModule: async () => {} } };
  });
  vi.stubGlobal("AudioWorkletNode", function () { return { port, connect() {} }; });
  const engine = new AudioEngine();
  const failures = engine.onPlaybackFailure = vi.fn();
  const frames = Array.from({ length: 12 }, (_, i) => {
    const data = Buffer.alloc(12_000 * 2);
    for (let j = 0; j < data.length; j += 2) data.writeInt16LE((i + 1) * 1024, j);
    return data.toString("base64");
  });
  try {
    await Promise.all(frames.map(frame => engine.enqueue(frame)));
    engine.drainPlayback();
    let mismatch = -1, count = 0;
    const length = 6 * sampleRate;
    for (; count < length;) {
      const out = new Float32Array(Math.min(128, length - count));
      worklet.process([], [[out]]);
      for (const sample of out) {
        const expected = (Math.floor(count / (sampleRate / 2)) + 1) * 1024 / 32767;
        if (mismatch === -1 && Math.abs(sample - expected) > 1e-6) mismatch = count;
        count++;
      }
      for (const receipt of messages.splice(0)) port.onmessage?.({ data: receipt });
    }
    expect(mismatch).toBe(-1);
    expect(failures).not.toHaveBeenCalled();
    expect(engine.hasPlayback).toBe(false);
    expect(close).toHaveBeenCalledOnce();
  } finally { engine.close(); }
});

it("interrupts both playback queues and ignores earlier worklet receipts", async () => {
  const output = fakeDrainOutput();
  const engine = new AudioEngine();
  const frame = Buffer.alloc(24_000 * 2).toString("base64");
  try {
    await Promise.all([engine.enqueue(frame), engine.enqueue(frame), engine.enqueue(frame)]);
    const first = output.postMessage.mock.calls[0][0];
    engine.flush();
    expect(engine.hasPlayback).toBe(false);
    expect(output.postMessage).toHaveBeenLastCalledWith("flush");
    expect(await engine.enqueue("AAA=")).toBe(true);
    output.port.onmessage?.({ data: { epoch: first.epoch, id: first.id, samples: first.pcm.length } });
    expect(engine.hasPlayback).toBe(true);
    const next = output.postMessage.mock.lastCall![0];
    expect(next.pcm.length).toBe(1);
    output.port.onmessage?.({ data: { epoch: next.epoch, id: next.id, samples: next.pcm.length } });
    expect(engine.hasPlayback).toBe(false);
  } finally { engine.close(); }
});
