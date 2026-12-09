class Playback extends AudioWorkletProcessor {
  constructor() {
    super(); this.q = []; this.off = 0;
    this.port.onmessage = (e) => { if (e.data === "flush") { this.q = []; this.off = 0; } else this.q.push(e.data); };
  }
  process(_i, outputs) {
    const out = outputs[0][0];
    for (let i = 0; i < out.length; i++) {
      if (!this.q.length) { out[i] = 0; continue; }
      const c = this.q[0];
      out[i] = c[this.off++];
      if (this.off >= c.length) { this.q.shift(); this.off = 0; }
    }
    return true;
  }
}
registerProcessor("playback", Playback);
