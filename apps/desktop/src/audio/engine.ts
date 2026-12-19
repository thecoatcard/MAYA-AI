import { emitLevel } from "./levels.js";
import { rmsToLevel } from "../lib/motionPref.js";
import { base64ToBytes, bytesToBase64, bytesToInt16, floatToInt16, int16ToBytes, int16ToFloat, resample } from "./pcm.js";

type Playback = { ctx: AudioContext; node: AudioWorkletNode; rate: number; owner: AbortController; resumed?: Promise<void> };
export const PLAYBACK_RATE = 24_000;
// Keep bursts in a compact PCM16 FIFO, not in the real-time worklet. This
// budget covers ten minutes of wire PCM; small frames pay for queue overhead.
export const MAX_PLAYBACK_SAMPLES = PLAYBACK_RATE * 10 * 60;
const MAX_FRAME_BASE64_CHARS = 1024 * 1024;
const MIN_FRAME_RESERVATION = 64;
const WORKLET_WINDOW_SECONDS = 2;
const WORKLET_PACKET_SECONDS = 0.25;
export const PLAYBACK_DRAIN_TIMEOUT_MS = 5_000; // time without confirmed playback progress
type WaitingAudio = { bytes: Uint8Array; reservation: number; pcm?: Float32Array; offset: number };
type PostedAudio = { id: number; samples: number; release: number };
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
  private playbackBudget = 0;
  private waitingAudio: (WaitingAudio | undefined)[] = [];
  private waitingHead = 0;
  private postedAudio: PostedAudio[] = [];
  private packetId = 0;
  private playOwner?: AbortController;
  private drainTimer?: ReturnType<typeof setTimeout>;
  get drainingPlayback() { return this.drainTimer !== undefined; }
  onPlaybackDrained?: () => void;
  onPlaybackFailure?: (error: PlaybackError, duringDrain?: boolean) => void;
  get hasPlayback() { return this.playbackBudget > 0; }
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
          const sent = this.postedAudio[0];
          if (this.play?.node !== node || data?.epoch !== this.playEpoch ||
              !sent || data.id !== sent.id || data.samples !== sent.samples) return;
          if (data.overflow === true) {
            // Sender credit stays below the worklet's defensive cap. Treat a
            // violated contract as output failure, not as rendered samples.
            this.failPlayback(new PlaybackError("playback-unavailable", "Live playback rejected a packet"));
            return;
          }
          this.postedAudio.shift();
          this.queuedPlayback -= sent.samples;
          this.playbackBudget -= sent.release;
          try { this.feedPlayback(); }
          catch (error) {
            this.failPlayback(new PlaybackError("playback-unavailable", "Live playback lost its output", error));
            return;
          }
          if (!this.hasPlayback) {
            if (this.drainingPlayback) this.close();
            else this.onPlaybackDrained?.();
          } else if (this.drainingPlayback) this.armDrainWatchdog();
        };
        node.onprocessorerror = () => {
          if (this.play?.node !== node) return;
          this.failPlayback(new PlaybackError("playback-unavailable", "Live playback processor stopped"));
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

  // Send only a short window ahead. The worklet's rendered receipts replenish
  // credit; later frames never replace or jump ahead of earlier ones.
  private feedPlayback() {
    const p = this.play;
    if (!p || p.ctx.state === "closed") return;
    const limit = Math.floor(p.rate * WORKLET_WINDOW_SECONDS);
    const packetSize = Math.max(1, Math.floor(p.rate * WORKLET_PACKET_SECONDS));
    while (this.waitingHead < this.waitingAudio.length && this.queuedPlayback < limit) {
      const frame = this.waitingAudio[this.waitingHead]!;
      if (!frame.pcm) {
        const pcm = int16ToFloat(bytesToInt16(frame.bytes));
        frame.pcm = p.rate === PLAYBACK_RATE ? pcm : resample(pcm, PLAYBACK_RATE, p.rate);
        // At a device rate below 24 kHz, a one-sample packet could round to zero.
        if (!frame.pcm.length) frame.pcm = pcm.subarray(0, 1);
      }
      const end = Math.min(frame.pcm.length, frame.offset + packetSize, frame.offset + limit - this.queuedPlayback);
      const packet = frame.pcm.slice(frame.offset, end);
      const done = end === frame.pcm.length;
      const sent = { id: ++this.packetId, samples: packet.length, release: done ? frame.reservation : 0 };
      p.node.port.postMessage({ epoch: this.playEpoch, id: sent.id, pcm: packet }, [packet.buffer]);
      this.queuedPlayback += sent.samples;
      this.postedAudio.push(sent);
      frame.offset = end;
      if (done) this.waitingAudio[this.waitingHead++] = undefined;
    }
    if (this.waitingHead === this.waitingAudio.length || (this.waitingHead >= 64 && this.waitingHead * 2 >= this.waitingAudio.length)) {
      this.waitingAudio = this.waitingAudio.slice(this.waitingHead);
      this.waitingHead = 0;
    }
  }

  async enqueue(pcmBase64: unknown) {
    if (this.drainingPlayback) return false; // only frames already accepted at the close may play
    if (typeof pcmBase64 !== "string" || !pcmBase64.length || pcmBase64.length > MAX_FRAME_BASE64_CHARS)
      throw new PlaybackError("invalid-audio", "Live playback audio frame is invalid or oversized");
    let bytes: Uint8Array;
    try { bytes = base64ToBytes(pcmBase64); }
    catch (error) { throw new PlaybackError("invalid-audio", "Live playback audio is invalid", error); }
    if (!bytes.length || bytes.length % 2) throw new PlaybackError("invalid-audio", "Live playback audio is invalid");
    if (this.play?.ctx.state === "closed") this.retirePlayback();
    const epoch = this.playEpoch;
    const reservation = Math.max(MIN_FRAME_RESERVATION, bytes.length / 2);
    if (this.playbackBudget + reservation > MAX_PLAYBACK_SAMPLES)
      throw new PlaybackError("backlog", "Live playback storage limit reached");
    this.playbackBudget += reservation;
    this.waitingAudio.push({ bytes, reservation, offset: 0 });
    try {
      const p = await this.ensurePlayback();
      if (!p || epoch !== this.playEpoch) return false;
      this.feedPlayback();
      return true;
    } catch (error) {
      if (epoch === this.playEpoch) this.retirePlayback();
      if (error instanceof PlaybackError) throw error;
      throw new PlaybackError("playback-unavailable", "Live playback lost its output", error);
    }
  }

  /** Stop capture immediately. Drain accepted output as long as it progresses. */
  drainPlayback() {
    this.stopMic();
    if (this.drainingPlayback) return;
    if (!this.hasPlayback) { this.close(); return; }
    this.armDrainWatchdog();
  }

  private armDrainWatchdog() {
    clearTimeout(this.drainTimer);
    this.drainTimer = setTimeout(() => {
      this.failPlayback(new PlaybackError("playback-unavailable", "Live playback made no progress while finishing"));
    }, PLAYBACK_DRAIN_TIMEOUT_MS);
  }

  private failPlayback(error: PlaybackError) {
    const duringDrain = this.drainingPlayback;
    this.retirePlayback();
    this.onPlaybackFailure?.(error, duringDrain);
  }

  private clearPlaybackQueue() {
    this.playEpoch++;
    this.queuedPlayback = 0;
    this.playbackBudget = 0;
    this.waitingAudio = [];
    this.waitingHead = 0;
    this.postedAudio = [];
    this.packetId = 0;
  }

  flush() {
    if (this.drainingPlayback) { this.close(); return; }
    this.clearPlaybackQueue();
    try { this.play?.node.port.postMessage("flush"); } catch { this.retirePlayback(); }
  }
  private retirePlayback() {
    clearTimeout(this.drainTimer);
    this.drainTimer = undefined;
    const current = this.play;
    this.play = undefined;
    this.playStarting = undefined;
    this.playOwner?.abort(); this.playOwner = undefined;
    this.clearPlaybackQueue();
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
