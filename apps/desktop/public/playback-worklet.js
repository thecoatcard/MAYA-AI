class Playback extends AudioWorkletProcessor {
  constructor() {
    super(); this.q = []; this.off = 0; this.queued = 0;
    this.cap = (typeof sampleRate === "number" ? sampleRate : 24000) * 5;
    this.port.onmessage = ({ data }) => {
      if (data === "flush") { this.q = []; this.off = 0; this.queued = 0; return; }
      if (!(data?.pcm instanceof Float32Array) || !data.pcm.length) return;
      if (this.queued + data.pcm.length > this.cap) {
        this.port.postMessage({ epoch: data.epoch, id: data.id, samples: data.pcm.length, overflow: true });
        return;
      }
      this.q.push(data); this.queued += data.pcm.length;
    };
  }
  process(_i, outputs) {
    const out = outputs[0]?.[0];
    if (!out) return true;
    for (let i = 0; i < out.length; i++) {
      if (!this.q.length) { out[i] = 0; continue; }
      const c = this.q[0];
      out[i] = c.pcm[this.off++];
      if (this.off >= c.pcm.length) {
        this.queued -= c.pcm.length;
        this.q.shift(); this.off = 0;
        this.port.postMessage({ epoch: c.epoch, id: c.id, samples: c.pcm.length });
      }
    }
    return true;
  }
}
registerProcessor("playback", Playback);
