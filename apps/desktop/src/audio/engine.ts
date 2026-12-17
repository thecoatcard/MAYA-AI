import { emitLevel } from "./levels.js";
import { rmsToLevel } from "../lib/motionPref.js";
import { base64ToBytes, bytesToBase64, bytesToInt16, floatToInt16, int16ToBytes, int16ToFloat, resample } from "./pcm.js";

type Playback = { ctx: AudioContext; node: AudioWorkletNode; rate: number; owner: AbortController; resumed?: Promise<void> };
export const PLAYBACK_RATE = 24_000;
const PLAYBACK_SECONDS = 5;
export const MAX_PLAYBACK_SAMPLES = PLAYBACK_RATE * PLAYBACK_SECONDS;
export const PLAYBACK_DRAIN_TIMEOUT_MS = PLAYBACK_SECONDS * 1_000;
const MIC_RESUME_TIMEOUT_MS = 3_000;
export const MIC_PERMISSION_TIMEOUT_MS = 15_000;
const MIC_TAIL_TIMEOUT_MS = 150;
export type MicTailReceipt = "not-requested" | "confirmed" | "incomplete" | "cancelled";
const PLAYBACK_START_TIMEOUT_MS = 3_000;

export type PlaybackFailure = "invalid-audio" | "backlog" | "output-blocked" | "playback-unavailable";
export class PlaybackError extends Error {
  constructor(readonly code: PlaybackFailure, message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "PlaybackError";
  }
}

function waitForOutput<T>(work: Promise<T>, signal: AbortSignal, code: PlaybackFailure): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timeout); signal.removeEventListener("abort", cancelled); };
    const cancelled = () => { cleanup(); reject(signal.reason); };
    const timeout = setTimeout(() => { cleanup(); reject(new PlaybackError(code, "Live playback startup timed out")); }, PLAYBACK_START_TIMEOUT_MS);
    signal.addEventListener("abort", cancelled, { once: true });
    void work.then((value) => { cleanup(); resolve(value); }, (error) => {
      cleanup();
      reject(new PlaybackError(code, "Live playback startup failed", error));
    });
  });
}

function requestMic(scope: AbortSignal): Promise<MediaStream> {
  if (scope.aborted) return Promise.reject(scope.reason);
  let work: Promise<MediaStream>;
  try {
    work = navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  } catch (error) { return Promise.reject(error); }
  return new Promise((resolve, reject) => {
    let expired = false;
    const cleanup = () => { clearTimeout(timeout); scope.removeEventListener("abort", cancelled); };
    const abandon = (error: unknown) => { expired = true; cleanup(); reject(error); };
    const cancelled = () => abandon(scope.reason);
    const timeout = setTimeout(() => abandon(Object.assign(new Error("Microphone permission was not answered in time"), { name: "MicPermissionTimeoutError" })), MIC_PERMISSION_TIMEOUT_MS);
    scope.addEventListener("abort", cancelled, { once: true });
    if (scope.aborted) cancelled();
    void work.then(stream => {
      cleanup();
      if (expired) {
        for (const track of stream.getAudioTracks()) track.enabled = false;
        for (const track of stream.getTracks()) track.stop();
      } else resolve(stream);
    }, error => { cleanup(); reject(error); });
  });
}

function closeOutput(ctx?: AudioContext) {
  try { void ctx?.close().catch(() => {}); } catch { /* closed or unusable context */ }
}

/** Mic capture (-> 16kHz int16 base64 chunks) and 24kHz playback with barge-in flush. */
export class AudioEngine {
  private mic?: { ctx: AudioContext; stream: MediaStream; node: AudioWorkletNode };
  private play?: Playback;
  private playStarting?: Promise<Playback | undefined>;
  private playEpoch = 0;
  private queuedPlayback = 0;
  private pendingPlayback = 0;
  private playOwner?: AbortController;
  private drainTimer?: ReturnType<typeof setTimeout>;
  get drainingPlayback() { return this.drainTimer !== undefined; }
  onPlaybackDrained?: () => void;
  onPlaybackFailure?: (error: PlaybackError) => void;
  get hasPlayback() { return this.queuedPlayback > 0; }
  private micOwner?: AbortController;
  private gateEpoch = 0;
  private tail?: { epoch: number; promise: Promise<MicTailReceipt>; finish(receipt: MicTailReceipt): void };
  muted = true;
  private analysers: { mic?: AnalyserNode; play?: AnalyserNode } = {};
  private buf?: Float32Array<ArrayBuffer>;
  private raf = 0;

  /** Level tap: an AnalyserNode on the mic stream and on playback, polled once per frame while either is live. */
  private tap(src: "mic" | "play", ctx: AudioContext, from: AudioNode) {
    const an = ctx.createAnalyser(); an.fftSize = 512; an.smoothingTimeConstant = 0.6;
    from.connect(an); this.analysers[src] = an;
    if (!this.raf && typeof requestAnimationFrame === "function") this.raf = requestAnimationFrame(this.pump);
  }
  private pump = () => {
    this.raf = 0;
    const live = (["mic", "play"] as const).filter((k) => this.analysers[k]);
    if (!live.length) return;
    for (const k of live) {
      const an = this.analysers[k]!;
      if (!this.buf || this.buf.length !== an.fftSize) this.buf = new Float32Array(an.fftSize);
      an.getFloatTimeDomainData(this.buf);
      let sum = 0; for (let i = 0; i < this.buf.length; i++) sum += this.buf[i]! * this.buf[i]!;
      // A muted mic must not animate the UI as if it were being heard.
      emitLevel(k, k === "mic" && this.muted ? 0 : rmsToLevel(Math.sqrt(sum / this.buf.length)));
    }
    this.raf = requestAnimationFrame(this.pump); // the browser pauses rAF while the window is hidden
  };

  async startMic(onChunk: (pcmBase64: string) => void, signal?: AbortSignal, onFailure?: (message: string) => void) {
    this.stopMic();
    const owner = this.micOwner = new AbortController();
    const scope = signal ? AbortSignal.any([signal, owner.signal]) : owner.signal;
    const stream = await requestMic(scope);
    stream.getAudioTracks().forEach((track) => { track.enabled = false; });
    let context: AudioContext | undefined;
    let node: AudioWorkletNode | undefined;
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      scope.removeEventListener("abort", dispose);
      if (node) { node.port.onmessage = null; node.onprocessorerror = null; }
      stream.getTracks().forEach((track) => { track.removeEventListener?.("ended", ended); track.stop(); });
      void context?.close().catch(() => {});
      if (this.micOwner === owner) {
        this.micOwner = undefined;
        this.mic = undefined;
        this.analysers.mic = undefined;
        this.muted = true;
        this.tail?.finish("cancelled");
        emitLevel("mic", 0);
      }
    };
    const fail = (message: string) => { if (!disposed) { owner.abort(); onFailure?.(message); } };
    const ended = () => fail("Microphone disconnected. Reconnect it and start Voice again.");
    scope.addEventListener("abort", dispose, { once: true });
    let rejectCancelled: (reason?: unknown) => void;
    const cancelled = new Promise<never>((_, reject) => { rejectCancelled = reject; });
    const rejectAbort = () => rejectCancelled(scope.reason);
    scope.addEventListener("abort", rejectAbort, { once: true });
    try {
      scope.throwIfAborted();
      const tracks = stream.getAudioTracks();
      if (!tracks.length || tracks.every(track => track.readyState === "ended")) throw new Error("Microphone disconnected");
      for (const track of tracks) track.addEventListener?.("ended", ended, { once: true });
      const ctx = context = new AudioContext();
      await Promise.race([ctx.audioWorklet.addModule("/capture-worklet.js"), cancelled]);
      if (ctx.state === "suspended") {
        let deadline: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([ctx.resume(), cancelled, new Promise<never>((_, reject) => {
            deadline = setTimeout(() => reject(Object.assign(new Error("Microphone audio startup timed out"), { name: "TimeoutError" })), MIC_RESUME_TIMEOUT_MS);
          })]);
        } finally { clearTimeout(deadline); }
      }
      scope.throwIfAborted();
      if (ctx.state !== "running") throw new Error("Microphone audio could not start");
      const current = node = new AudioWorkletNode(ctx, "capture");
      current.onprocessorerror = () => fail("Microphone audio processing stopped. Start Voice again.");
      current.port.onmessage = ({ data }: MessageEvent<{ epoch: number; pcm: Float32Array; final?: boolean }>) => {
        if (this.mic?.node !== current || scope.aborted || data.epoch !== this.gateEpoch || (this.muted && this.tail?.epoch !== data.epoch)) return;
        if (data.pcm.length) onChunk(bytesToBase64(int16ToBytes(floatToInt16(resample(data.pcm, ctx.sampleRate, 16000)))));
        if (data.final && this.tail?.epoch === data.epoch) this.tail.finish("confirmed");
      };
      const srcNode = ctx.createMediaStreamSource(stream);
      srcNode.connect(current);
      this.tap("mic", ctx, srcNode);
      this.mic = { ctx, stream, node: current };
      if (!this.muted) { this.muted = true; this.setOpen(true); }
    } catch (error) {
      dispose();
      throw error;
    } finally {
      scope.removeEventListener("abort", rejectAbort);
    }
  }
  /** Gate captured audio: stops forwarding chunks and disables the track so the OS mic indicator reflects it. */
  setOpen(open: boolean, flushTail = false): Promise<MicTailReceipt> {
    if (open === !this.muted) return !open && flushTail && this.tail ? this.tail.promise : Promise.resolve("not-requested");
    this.muted = !open;
    this.mic?.stream.getAudioTracks().forEach((t) => { t.enabled = open; });
    const port = this.mic?.node.port;
    if (open) {
      this.tail?.finish("cancelled");
      port?.postMessage({ type: "open", epoch: ++this.gateEpoch });
    } else if (flushTail && port) {
      let resolve!: (receipt: MicTailReceipt) => void;
      const promise = new Promise<MicTailReceipt>(done => { resolve = done; });
      const finish = (receipt: MicTailReceipt) => {
        clearTimeout(timer);
        if (this.tail?.promise === promise) this.tail = undefined;
        resolve(receipt);
      };
      const timer = setTimeout(() => finish("incomplete"), MIC_TAIL_TIMEOUT_MS);
      this.tail = { epoch: this.gateEpoch, promise, finish };
      try { port.postMessage({ type: "flush", epoch: this.gateEpoch }); }
      catch { finish("incomplete"); }
      return promise;
    } else port?.postMessage({ type: "discard", epoch: this.gateEpoch });
    return Promise.resolve(flushTail ? "incomplete" : "not-requested");
  }
  stopMic() {
    this.muted = true;
    this.tail?.finish("cancelled");
    this.micOwner?.abort();
  }
  private resumeOutput(ctx: AudioContext, owner: AbortController): Promise<void> {
    if (ctx.state === "running") return Promise.resolve();
    if (ctx.state === "closed") return Promise.reject(new PlaybackError("playback-unavailable", "Live playback context is closed"));
    let resume: Promise<void>;
    try { resume = ctx.resume(); }
    catch (error) { return Promise.reject(new PlaybackError("output-blocked", "Live playback could not resume", error)); }
    return waitForOutput(resume, owner.signal, "output-blocked").then(() => {
      if (ctx.state !== "running") throw new PlaybackError("output-blocked", "Live playback is not running");
    });
  }

  private async ensurePlayback(): Promise<Playback | undefined> {
    if (this.play && this.play.ctx.state !== "closed") {
      const current = this.play;
      try {
        if (current.ctx.state !== "running") {
          current.resumed ??= this.resumeOutput(current.ctx, current.owner).finally(() => { current.resumed = undefined; });
          await current.resumed;
        }
        return current.owner.signal.aborted ? undefined : current;
      } catch (error) {
        if (current.owner.signal.aborted) return undefined;
        if (this.play === current) this.retirePlayback();
        throw error;
      }
    }
    if (this.play) this.retirePlayback();
    if (this.playStarting) return this.playStarting;
    const owner = this.playOwner = new AbortController();
    const start = async () => {
      let ctx: AudioContext | undefined;
      try {
        try { ctx = new AudioContext({ sampleRate: PLAYBACK_RATE }); }
        catch (error) {
          if (!(error instanceof Error) || error.name !== "NotSupportedError") throw error;
          ctx = new AudioContext(); // an output that rejects fixed 24 kHz supplies its own rate
        }
        const device = ctx;
        // Start resume before the first await, while the caller's explicit Voice gesture is still active.
        const resumed = this.resumeOutput(device, owner);
        const module = Promise.resolve().then(() => { owner.signal.throwIfAborted(); return device.audioWorklet.addModule("/playback-worklet.js"); });
        await Promise.all([resumed, waitForOutput(module, owner.signal, "playback-unavailable")]);
        owner.signal.throwIfAborted();
        const node = new AudioWorkletNode(device, "playback");
        const rate = Number.isFinite(device.sampleRate) && device.sampleRate > 0 ? device.sampleRate : PLAYBACK_RATE;
        node.port.onmessage = ({ data }) => {
          if (this.play?.node !== node || data?.epoch !== this.playEpoch || !Number.isSafeInteger(data?.samples) ||
              data.samples < 1 || data.samples > this.queuedPlayback) return;
          this.queuedPlayback -= data.samples;
          if (data.overflow === true) this.onPlaybackFailure?.(new PlaybackError("backlog", "Live playback backlog is full"));
          if (!this.hasPlayback) {
            if (this.drainingPlayback) this.finishDrainIfEmpty();
            else this.onPlaybackDrained?.();
          }
        };
        node.onprocessorerror = () => {
          if (this.play?.node !== node) return;
          this.retirePlayback();
          this.onPlaybackFailure?.(new PlaybackError("playback-unavailable", "Live playback processor stopped"));
        };
        node.connect(device.destination);
        this.tap("play", device, node);
        return (this.play = { ctx: device, node, owner, rate });
      } catch (error) {
        closeOutput(ctx);
        if (owner.signal.aborted) return undefined;
        owner.abort(); // also settle any sibling startup operation
        if (this.playOwner === owner) this.playOwner = undefined;
        if (error instanceof PlaybackError) throw error;
        throw new PlaybackError("playback-unavailable", "Live playback could not start", error);
      }
    };
    const pending = this.playStarting = start();
    try { return await pending; }
    finally { if (this.playStarting === pending) this.playStarting = undefined; }
  }

  /** Prime only local output; caller may invoke from an explicit Voice or Retry audio gesture. */
  async preparePlayback(): Promise<boolean> { return !!await this.ensurePlayback(); }

  async enqueue(pcmBase64: unknown) {
    if (this.drainingPlayback) return false; // only frames already accepted at the close may play
    if (typeof pcmBase64 !== "string" || !pcmBase64.length)
      throw new PlaybackError("invalid-audio", "Live playback audio is missing");
    if (pcmBase64.length > Math.ceil(MAX_PLAYBACK_SAMPLES * 2 / 3) * 4)
      throw new PlaybackError("backlog", "Live playback backlog is full");
    let bytes: Uint8Array;
    try { bytes = base64ToBytes(pcmBase64); }
    catch (error) { throw new PlaybackError("invalid-audio", "Live playback audio is invalid", error); }
    if (!bytes.length || bytes.length % 2) throw new PlaybackError("invalid-audio", "Live playback audio is invalid");
    const pending = bytes.length / 2;
    if (this.play?.ctx.state === "closed") this.retirePlayback();
    const epoch = this.playEpoch;
    if (this.pendingPlayback + pending > MAX_PLAYBACK_SAMPLES)
      throw new PlaybackError("backlog", "Live playback backlog is full");
    this.pendingPlayback += pending;
    try {
      const p = await this.ensurePlayback();
      if (!p || epoch !== this.playEpoch) return false;
      const source = int16ToFloat(bytesToInt16(bytes));
      const pcm = p.rate === PLAYBACK_RATE ? source : resample(source, PLAYBACK_RATE, p.rate);
      if (!pcm.length) throw new PlaybackError("invalid-audio", "Live playback audio is too short");
      if (pcm.length + this.queuedPlayback > p.rate * PLAYBACK_SECONDS)
        throw new PlaybackError("backlog", "Live playback backlog is full");
      this.queuedPlayback += pcm.length;
      try { p.node.port.postMessage({ epoch, pcm }); }
      catch (error) {
        this.retirePlayback();
        throw new PlaybackError("playback-unavailable", "Live playback lost its output", error);
      }
      return true;
    } finally {
      if (epoch === this.playEpoch) {
        this.pendingPlayback -= pending;
        this.finishDrainIfEmpty();
      }
    }
  }

  /** Stop capture immediately, but allow already accepted output one bounded drain. */
  drainPlayback() {
    this.stopMic();
    if (this.drainingPlayback) return;
    if (!this.pendingPlayback && !this.queuedPlayback) { this.close(); return; }
    this.drainTimer = setTimeout(() => this.close(), PLAYBACK_DRAIN_TIMEOUT_MS);
  }

  private finishDrainIfEmpty() {
    if (this.drainingPlayback && !this.pendingPlayback && !this.queuedPlayback) this.close();
  }

  flush() {
    if (this.drainingPlayback) { this.close(); return; }
    this.playEpoch++;
    this.queuedPlayback = 0;
    this.pendingPlayback = 0;
    try { this.play?.node.port.postMessage("flush"); } catch { this.retirePlayback(); }
  }
  private retirePlayback() {
    clearTimeout(this.drainTimer);
    this.drainTimer = undefined;
    const current = this.play;
    this.play = undefined;
    this.playStarting = undefined;
    this.playOwner?.abort(); this.playOwner = undefined;
    this.playEpoch++; this.queuedPlayback = 0; this.pendingPlayback = 0;
    if (current) {
      current.node.onprocessorerror = null;
      current.node.port.onmessage = null;
      try { current.node.disconnect?.(); } catch { /* context already closed */ }
      closeOutput(current.ctx);
    }
    this.analysers.play = undefined;
    emitLevel("play", 0);
    this.onPlaybackDrained?.();
  }
  close() {
    this.retirePlayback();
    this.stopMic();
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
  }
}
