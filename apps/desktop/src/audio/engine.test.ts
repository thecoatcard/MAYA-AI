import { afterEach, expect, it, vi } from "vitest";
import { AudioEngine } from "./engine.js";

afterEach(() => vi.unstubAllGlobals());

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
  await engine.enqueue("AAA=");
  expect(postMessage).toHaveBeenCalledOnce();
  engine.close();
});

function mockMicEnv(initialState: AudioContextState) {
  const track = { enabled: true, stop: vi.fn() };
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
  let state: AudioContextState = initialState;
  let onMessage: ((e: MessageEvent<Float32Array>) => void) | undefined;
  const resume = vi.fn(async () => { state = "running"; });
  const close = vi.fn(async () => { state = "closed"; });
  const ctx = vi.fn(function () {
    return {
      get state() { return state; },
      sampleRate: 16000,
      audioWorklet: { addModule: vi.fn(async () => {}) },
      createMediaStreamSource: () => ({ connect: vi.fn() }),
      createAnalyser: () => ({}),
      resume,
      close,
    };
  });
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => stream } });
  vi.stubGlobal("AudioContext", ctx);
  vi.stubGlobal("AudioWorkletNode", function () {
    const port: { onmessage?: (e: MessageEvent<Float32Array>) => void } = {};
    Object.defineProperty(port, "onmessage", {
      get: () => onMessage,
      set: (fn) => { onMessage = fn; },
    });
    return { port, connect() {} };
  });
  return {
    track,
    resume,
    close,
    get state() { return state; },
    setState(next: AudioContextState) { state = next; },
    emitAudio(samples: Float32Array) { onMessage?.({ data: samples } as MessageEvent<Float32Array>); },
  };
}

it("resumes a suspended AudioContext in startMic and keeps mic muted until setOpen(true)", async () => {
  const env = mockMicEnv("suspended");
  const onChunk = vi.fn();
  const engine = new AudioEngine();
  await engine.startMic(onChunk);

  expect(env.resume).toHaveBeenCalledOnce();
  expect(env.state).toBe("running");
  expect(env.track.enabled).toBe(false);
  expect(engine.muted).toBe(true);

  env.emitAudio(new Float32Array([0.1, 0.2]));
  expect(onChunk).not.toHaveBeenCalled();

  engine.setOpen(true);
  expect(env.track.enabled).toBe(true);
  expect(engine.muted).toBe(false);
  env.emitAudio(new Float32Array([0.1, 0.2]));
  expect(onChunk).toHaveBeenCalledOnce();
  engine.close();
});

it("resumes a suspended mic AudioContext immediately when setOpen(true) is called", async () => {
  const env = mockMicEnv("running");
  const engine = new AudioEngine();
  await engine.startMic(vi.fn());
  expect(env.resume).not.toHaveBeenCalled();

  env.setState("suspended");
  engine.setOpen(false);
  expect(env.resume).not.toHaveBeenCalled();

  engine.setOpen(true);
  expect(env.resume).toHaveBeenCalledOnce();
  await Promise.resolve();
  expect(env.state).toBe("running");
  engine.close();
});

it("cleans up stream and AudioContext if aborted while resuming in startMic", async () => {
  const track = { enabled: true, stop: vi.fn() };
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
  let finishResume!: () => void;
  const close = vi.fn(async () => {});
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => stream } });
  vi.stubGlobal("AudioContext", vi.fn(function () {
    return {
      state: "suspended",
      sampleRate: 16000,
      audioWorklet: { addModule: vi.fn(async () => {}) },
      resume: vi.fn(() => new Promise<void>((resolve) => { finishResume = resolve; })),
      close,
    };
  }));

  const engine = new AudioEngine();
  const closed = new AbortController();
  const starting = engine.startMic(vi.fn(), closed.signal);
  await vi.waitFor(() => expect(finishResume).toBeTypeOf("function"));
  closed.abort();
  finishResume();

  await expect(starting).rejects.toMatchObject({ name: "AbortError" });
  expect(track.stop).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});
