import { afterEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { resample } from "./pcm.js";
import { AudioEngine } from "./engine.js";

afterEach(() => vi.unstubAllGlobals());

it.each([44100, 48000])("keeps a second of microphone audio below the Live frame cap at %i Hz", (sampleRate) => {
  const packets: Float32Array[] = [];
  class Processor {
    port = { postMessage: (chunk: Float32Array) => packets.push(chunk) };
  }
  type Capture = { process(inputs: Float32Array[][]): boolean };
  let capture!: Capture;
  runInNewContext(readFileSync(new URL("../../public/capture-worklet.js", import.meta.url), "utf8"), {
    sampleRate, AudioWorkletProcessor: Processor,
    registerProcessor(name: string, Worklet: new () => Capture) {
      expect(name).toBe("capture");
      capture = new Worklet();
    },
  });
  for (let i = 0; i < sampleRate; i += 128) {
    capture.process([[new Float32Array(Math.min(128, sampleRate - i)).fill(0.5)]]);
  }
  expect(packets).toHaveLength(25);
  expect(packets.reduce((n, chunk) => n + resample(chunk, sampleRate, 16000).length, 0)).toBe(16000);
});

it("ignores queued microphone packets from an earlier call", async () => {
  const node = { port: { onmessage: null as null | ((e: { data: Float32Array }) => void) } };
  const track = { enabled: true, stop: vi.fn() };
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => stream } });
  vi.stubGlobal("AudioContext", function () {
    return { audioWorklet: { addModule: async () => {} }, sampleRate: 48000,
      createMediaStreamSource: () => ({ connect() {} }), createAnalyser: () => ({}), close: async () => {} };
  });
  vi.stubGlobal("AudioWorkletNode", function () { return node; });
  const engine = new AudioEngine();
  const send = vi.fn();
  await engine.startMic(send);
  engine.setOpen(true);
  const queued = node.port.onmessage!;
  queued({ data: new Float32Array(1920) });
  engine.close();
  engine.setOpen(true);
  queued({ data: new Float32Array(1920) });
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
  await engine.enqueue("AAA=");
  expect(postMessage).toHaveBeenCalledOnce();
  engine.close();
});
