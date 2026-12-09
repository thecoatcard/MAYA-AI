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
