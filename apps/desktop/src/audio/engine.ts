import { emitLevel } from "./levels.js";
import { rmsToLevel } from "../lib/motionPref.js";
import { base64ToBytes, bytesToBase64, bytesToInt16, floatToInt16, int16ToBytes, int16ToFloat, resample } from "./pcm.js";

type Playback = { ctx: AudioContext; node: AudioWorkletNode };

/** Mic capture (-> 16kHz int16 base64 chunks) and 24kHz playback with barge-in flush. */
export class AudioEngine {
  private mic?: { ctx: AudioContext; stream: MediaStream; node: AudioWorkletNode };
  private play?: Playback;
  private playStarting?: Promise<Playback | undefined>;
  private playEpoch = 0;
  private closeEpoch = 0;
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

  async startMic(onChunk: (pcmBase64: string) => void, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
    stream.getAudioTracks().forEach((track) => { track.enabled = false; });
    let context: AudioContext | undefined;
    try {
      signal?.throwIfAborted();
      const ctx = context = new AudioContext();
      await ctx.audioWorklet.addModule("/capture-worklet.js");
      signal?.throwIfAborted();
      if (ctx.state === "suspended") await ctx.resume();
      signal?.throwIfAborted();
      const node = new AudioWorkletNode(ctx, "capture");
      node.port.onmessage = (e: MessageEvent<Float32Array>) => {
        if (this.muted || signal?.aborted) return;
        onChunk(bytesToBase64(int16ToBytes(floatToInt16(resample(e.data, ctx.sampleRate, 16000)))));
      };
      const srcNode = ctx.createMediaStreamSource(stream);
      srcNode.connect(node);
      this.tap("mic", ctx, srcNode);
      this.mic = { ctx, stream, node };
      this.setOpen(!this.muted);
    } catch (error) {
      stream.getTracks().forEach((track) => track.stop());
      await context?.close().catch(() => {});
      throw error;
    }
  }
  /** Gate captured audio: stops forwarding chunks and disables the track so the OS mic indicator reflects it. */
  setOpen(open: boolean) {
    this.muted = !open;
    this.mic?.stream.getAudioTracks().forEach((t) => { t.enabled = open; });
    if (open && this.mic?.ctx.state === "suspended") void Promise.resolve(this.mic.ctx.resume()).catch(() => {});
  }
  stopMic() {
    this.mic?.stream.getTracks().forEach((t) => t.stop());
    void this.mic?.ctx.close().catch(() => {});
    this.mic = undefined; this.analysers.mic = undefined; emitLevel("mic", 0);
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
    const epoch = this.playEpoch;
    const p = await this.ensurePlayback();
    if (!p || epoch !== this.playEpoch) return;
    if (p.ctx.state === "suspended") await p.ctx.resume();
    if (epoch !== this.playEpoch) return;
    p.node.port.postMessage(int16ToFloat(bytesToInt16(base64ToBytes(pcmBase64))));
  }
  flush() { this.playEpoch++; this.play?.node.port.postMessage("flush"); }
  close() {
    this.flush(); this.closeEpoch++; this.playStarting = undefined;
    this.stopMic(); void this.play?.ctx.close().catch(() => {}); this.play = undefined;
    this.analysers.play = undefined; emitLevel("play", 0);
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
  }
}
