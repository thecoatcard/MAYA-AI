import { emitLevel } from "./levels.js";
import { rmsToLevel } from "../lib/motionPref.js";
import { base64ToBytes, bytesToBase64, bytesToInt16, floatToInt16, int16ToBytes, int16ToFloat, resample } from "./pcm.js";

type Playback = { ctx: AudioContext; node: AudioWorkletNode };
export const MAX_PLAYBACK_SAMPLES = 24_000 * 5;
const MIC_RESUME_TIMEOUT_MS = 3_000;

/** Mic capture (-> 16kHz int16 base64 chunks) and 24kHz playback with barge-in flush. */
export class AudioEngine {
  private mic?: { ctx: AudioContext; stream: MediaStream; node: AudioWorkletNode };
  private play?: Playback;
  private playStarting?: Promise<Playback | undefined>;
  private playEpoch = 0;
  private queuedPlayback = 0;
  onPlaybackDrained?: () => void;
  get hasPlayback() { return this.queuedPlayback > 0; }
  private closeEpoch = 0;
  private micOwner?: AbortController;
  private gateEpoch = 0;
  private tail?: { epoch: number; finish(): void };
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
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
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
        this.tail?.finish();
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
        if (data.final) this.tail?.finish();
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
  setOpen(open: boolean, flushTail = false): Promise<void> {
    if (open === !this.muted) return Promise.resolve();
    this.muted = !open;
    this.mic?.stream.getAudioTracks().forEach((t) => { t.enabled = open; });
    const port = this.mic?.node.port;
    if (open) {
      this.tail?.finish();
      port?.postMessage({ type: "open", epoch: ++this.gateEpoch });
    } else if (flushTail && port) {
      return new Promise(resolve => {
        const finish = () => { clearTimeout(timer); this.tail = undefined; resolve(); };
        const timer = setTimeout(finish, 150);
        this.tail = { epoch: this.gateEpoch, finish };
        port.postMessage({ type: "flush", epoch: this.gateEpoch });
      });
    } else port?.postMessage({ type: "discard", epoch: this.gateEpoch });
    return Promise.resolve();
  }
  stopMic() {
    this.muted = true;
    this.tail?.finish();
    this.micOwner?.abort();
  }
  private async ensurePlayback() {
    if (this.play) return this.play;
    if (this.playStarting) return this.playStarting;
    const epoch = this.closeEpoch;
    const start = async () => {
      const ctx = new AudioContext({ sampleRate: 24000 });
      try {
        await ctx.audioWorklet.addModule("/playback-worklet.js");
        if (epoch !== this.closeEpoch) { await ctx.close(); return; }
        const node = new AudioWorkletNode(ctx, "playback");
        node.port.onmessage = ({ data }) => {
          if (this.play?.node !== node || data.epoch !== this.playEpoch || !Number.isSafeInteger(data.samples) ||
              data.samples < 1 || data.samples > this.queuedPlayback) return;
          this.queuedPlayback -= data.samples;
          if (!this.hasPlayback) this.onPlaybackDrained?.();
        };
        node.connect(ctx.destination);
        this.tap("play", ctx, node);
        return (this.play = { ctx, node });
      } catch (error) {
        await ctx.close().catch(() => {});
        throw error;
      }
    };
    const pending = this.playStarting = start();
    try { return await pending; }
    finally { if (this.playStarting === pending) this.playStarting = undefined; }
  }
  async enqueue(pcmBase64: string) {
    if (typeof pcmBase64 !== "string" || pcmBase64.length > Math.ceil(MAX_PLAYBACK_SAMPLES * 2 / 3) * 4)
      throw new Error("Playback backlog is full");
    const epoch = this.playEpoch;
    const p = await this.ensurePlayback();
    if (!p || epoch !== this.playEpoch) return false;
    if (p.ctx.state === "suspended") await p.ctx.resume();
    if (epoch !== this.playEpoch) return false;
    if (p.ctx.state !== "running") throw new Error("Playback could not start");
    const bytes = base64ToBytes(pcmBase64);
    if (!bytes.length || bytes.length % 2) throw new Error("Invalid playback audio");
    const samples = bytes.length / 2;
    if (samples + this.queuedPlayback > MAX_PLAYBACK_SAMPLES) throw new Error("Playback backlog is full");
    p.node.port.postMessage({ epoch, pcm: int16ToFloat(bytesToInt16(bytes)) });
    this.queuedPlayback += samples;
    return true;
  }
  flush() { this.playEpoch++; this.queuedPlayback = 0; this.play?.node.port.postMessage("flush"); }
  close() {
    this.flush(); this.closeEpoch++; this.playStarting = undefined;
    this.stopMic(); void this.play?.ctx.close().catch(() => {}); this.play = undefined;
    this.analysers.play = undefined; emitLevel("play", 0);
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
  }
}
