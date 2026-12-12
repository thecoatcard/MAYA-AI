import { afterEach, describe, expect, it, vi } from "vitest";
import { AudioEngine } from "../audio/engine.js";
import { createRpcCore, type Transport } from "../transport.js";
import { startVoiceAttempt } from "./useVoice.js";

afterEach(() => vi.unstubAllGlobals());

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeRpc() {
  const sent: { id: number; method: string; params?: unknown }[] = [];
  const rpc = createRpcCore((line) => sent.push(JSON.parse(line)));
  const respond = async (method: string, payload: { result?: unknown; error?: string }) => {
    const req = sent.find((m) => m.method === method);
    if (!req) throw new Error(`Missing request ${method}`);
    rpc.dispatch(JSON.stringify({ id: req.id, ...payload }));
    await Promise.resolve();
  };
  return { tp: rpc.transport, sent, respond };
}

describe("startVoiceAttempt", () => {
  it("starts audio.startMic in parallel with voice.start while keeping audio muted until ready", async () => {
    const { tp, sent, respond } = makeRpc();
    const micReady = deferred<void>();
    const engine = new AudioEngine();
    const startMic = vi.spyOn(engine, "startMic").mockImplementation(async () => micReady.promise);
    const stopMic = vi.spyOn(engine, "stopMic");
    const controller = new AbortController();
    const onUnavailable = vi.fn();

    const attempt = startVoiceAttempt({ tp, audio: engine, controller, onUnavailable });

    // Both voice.start and startMic must be kicked off immediately in parallel.
    expect(sent.map((m) => m.method)).toEqual(["voice.start"]);
    expect(startMic).toHaveBeenCalledOnce();
    expect(startMic.mock.calls[0]?.[1]).toBe(controller.signal);
    expect(engine.muted).toBe(true);

    micReady.resolve();
    await Promise.resolve();
    await respond("voice.start", { result: { ok: true } });

    await expect(attempt).resolves.toBe(true);
    expect(onUnavailable).not.toHaveBeenCalled();
    expect(stopMic).not.toHaveBeenCalled();
  });

  it("aborts and reports mic permission error immediately if startMic fails while voice.start is pending", async () => {
    const { tp, sent } = makeRpc();
    const audio = {
      startMic: vi.fn(async () => { throw new DOMException("Permission denied", "NotAllowedError"); }),
      stopMic: vi.fn(),
    };
    const controller = new AbortController();
    const onUnavailable = vi.fn();

    // voice.start never resolves, yet startVoiceAttempt must fail fast with mic error and stop backend.
    const ok = await startVoiceAttempt({ tp, audio, controller, onUnavailable });

    expect(ok).toBe(false);
    expect(controller.signal.aborted).toBe(true);
    expect(audio.stopMic).toHaveBeenCalledOnce();
    expect(sent.map((m) => m.method)).toEqual(["voice.start", "voice.stop"]);
    expect(onUnavailable).toHaveBeenCalledWith(
      "Couldn’t start your microphone. Check microphone permissions and try again.",
    );
  });

  it("cleans up pending getUserMedia and reports backend error when voice.start fails", async () => {
    const { tp, sent, respond } = makeRpc();
    const track = { enabled: true, stop: vi.fn() };
    const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
    const gum = deferred<typeof stream>();
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: () => gum.promise } });
    const ctxSpy = vi.fn();
    vi.stubGlobal("AudioContext", ctxSpy);

    const engine = new AudioEngine();
    const stopMic = vi.spyOn(engine, "stopMic");
    const controller = new AbortController();
    const onUnavailable = vi.fn();

    const attempt = startVoiceAttempt({ tp, audio: engine, controller, onUnavailable });
    await respond("voice.start", { error: "Gemini key missing" });

    await expect(attempt).resolves.toBe(false);
    expect(controller.signal.aborted).toBe(true);
    expect(stopMic).toHaveBeenCalledOnce();
    expect(sent.map((m) => m.method)).toEqual(["voice.start", "voice.stop"]);
    expect(onUnavailable).toHaveBeenCalledWith(
      "Couldn’t connect to Gemini Live. Check Settings → Plugin Marketplace and try again.",
    );

    // Late permission resolution must release the microphone and never open an AudioContext.
    gum.resolve(stream);
    await Promise.resolve();
    await Promise.resolve();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(ctxSpy).not.toHaveBeenCalled();
  });

  it("stops mic and reports backend error when voice.start returns ok:false after startMic succeeded", async () => {
    const { tp, sent, respond } = makeRpc();
    const audio = { startMic: vi.fn(async () => {}), stopMic: vi.fn() };
    const controller = new AbortController();
    const onUnavailable = vi.fn();

    const attempt = startVoiceAttempt({ tp, audio, controller, onUnavailable });
    await respond("voice.start", { result: { ok: false } });

    await expect(attempt).resolves.toBe(false);
    expect(controller.signal.aborted).toBe(true);
    expect(audio.stopMic).toHaveBeenCalledOnce();
    expect(sent.map((m) => m.method)).toEqual(["voice.start", "voice.stop"]);
    expect(onUnavailable).toHaveBeenCalledWith(
      "Couldn’t connect to Gemini Live. Check Settings → Plugin Marketplace and try again.",
    );
  });

  it("resolves false immediately on external abort without calling onUnavailable", async () => {
    const { tp } = makeRpc();
    const audio = { startMic: vi.fn(async () => {}), stopMic: vi.fn() };
    const controller = new AbortController();
    const onUnavailable = vi.fn();

    const attempt = startVoiceAttempt({ tp, audio, controller, onUnavailable });
    controller.abort();

    await expect(attempt).resolves.toBe(false);
    expect(audio.stopMic).toHaveBeenCalledOnce();
    expect(onUnavailable).not.toHaveBeenCalled();
  });

  it("skips startMic when transport is mock", async () => {
    const { tp, respond } = makeRpc();
    const mockTp: Transport = { ...tp, mock: true };
    const audio = { startMic: vi.fn(async () => {}), stopMic: vi.fn() };
    const controller = new AbortController();
    const onUnavailable = vi.fn();

    const attempt = startVoiceAttempt({ tp: mockTp, audio, controller, onUnavailable });
    await respond("voice.start", { result: { ok: true } });

    await expect(attempt).resolves.toBe(true);
    expect(audio.startMic).not.toHaveBeenCalled();
    expect(onUnavailable).not.toHaveBeenCalled();
  });
});
