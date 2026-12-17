// 25 packets/s leaves room for jitter and controls under the 50 fps Live cap.
class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(Math.round(sampleRate * 0.04));
    this.n = 0;
    this.epoch = null;
    this.port.onmessage = ({ data }) => {
      if (data.type === "open") {
        this.n = 0;
        this.epoch = data.epoch;
      } else if (this.epoch === data.epoch) {
        if (data.type === "flush") this.port.postMessage({ epoch: this.epoch, pcm: this.buf.slice(0, this.n), final: true });
        this.n = 0;
        this.epoch = null;
      }
    };
  }
  process(inputs) {
    const ch = inputs[0]?.[0];
    if (!ch || this.epoch === null) return true;
    for (let i = 0; i < ch.length; i++) {
      this.buf[this.n++] = ch[i];
      if (this.n === this.buf.length) { this.port.postMessage({ epoch: this.epoch, pcm: this.buf.slice() }); this.n = 0; }
    }
    return true;
  }
}
registerProcessor("capture", Capture);
