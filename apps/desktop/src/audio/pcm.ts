/** Pure audio helpers (no DOM). */
export function floatToInt16(f: Float32Array): Int16Array {
  const o = new Int16Array(f.length);
  for (let i = 0; i < f.length; i++) {
    const s = Math.max(-1, Math.min(1, f[i]));
    o[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return o;
}
export function int16ToFloat(i: Int16Array): Float32Array {
  const o = new Float32Array(i.length);
  for (let n = 0; n < i.length; n++) o[n] = i[n] / (i[n] < 0 ? 0x8000 : 0x7fff);
  return o;
}
/** Linear-interpolation resample (box averaging when downsampling). */
export function resample(input: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return input.slice();
  const n = Math.floor((input.length * to) / from);
  const out = new Float32Array(n);
  const ratio = from / to;
  for (let i = 0; i < n; i++) {
    const pos = i * ratio;
    const a = Math.floor(pos);
    if (ratio > 1) {
      const end = Math.min(input.length, pos + ratio);
      let sum = 0;
      for (let k = a; k < Math.ceil(end); k++) {
        sum += input[k] * Math.max(0, Math.min(end, k + 1) - Math.max(pos, k));
      }
      out[i] = sum / (end - pos);
    } else {
      const b = Math.min(a + 1, input.length - 1);
      const t = pos - a;
      out[i] = input[a] * (1 - t) + input[b] * t;
    }
  }
  return out;
}
export function bytesToBase64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}
export function base64ToBytes(s: string): Uint8Array {
  const bin = atob(s);
  const o = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) o[i] = bin.charCodeAt(i);
  return o;
}
export function int16ToBytes(i: Int16Array): Uint8Array {
  const o = new Uint8Array(i.length * 2);
  const dv = new DataView(o.buffer);
  i.forEach((v, n) => dv.setInt16(n * 2, v, true));
  return o;
}
export function bytesToInt16(b: Uint8Array): Int16Array {
  const o = new Int16Array(Math.floor(b.length / 2));
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let n = 0; n < o.length; n++) o[n] = dv.getInt16(n * 2, true);
  return o;
}
