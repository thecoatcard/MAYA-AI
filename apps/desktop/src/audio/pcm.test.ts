import { describe, it, expect } from "vitest";
import { floatToInt16, int16ToFloat, resample, bytesToBase64, base64ToBytes, int16ToBytes, bytesToInt16 } from "./pcm.js";

describe("pcm", () => {
  it("float<->int16 clamps and roundtrips", () => {
    const i = floatToInt16(new Float32Array([0, 1, -1, 2, -2, 0.5]));
    expect(Array.from(i)).toEqual([0, 32767, -32768, 32767, -32768, 16384]);
    const f = int16ToFloat(i);
    expect(f[1]).toBe(1);
    expect(f[2]).toBe(-1);
  });
  it("resample length and DC preservation", () => {
    const down = resample(new Float32Array(480).fill(0.5), 48000, 16000);
    expect(down.length).toBe(160);
    expect(down.every((v) => Math.abs(v - 0.5) < 1e-6)).toBe(true);
    const up = resample(new Float32Array([0, 1]), 8000, 16000);
    expect(up.length).toBe(4);
    expect(up[1]).toBeCloseTo(0.5);
    expect(resample(new Float32Array([1, 2]), 16000, 16000)).toEqual(new Float32Array([1, 2]));
  });
  it("base64 and byte conversions roundtrip", () => {
    const b = new Uint8Array(70000).map((_, i) => i % 256);
    expect(base64ToBytes(bytesToBase64(b))).toEqual(b);
    const s = new Int16Array([0, -1, 32767, -32768, 258]);
    expect(bytesToInt16(int16ToBytes(s))).toEqual(s);
  });
  it("V35 weights fractional sample boundaries at 44.1 kHz", () => {
    const input = new Float32Array(441);
    input[2] = 1; // Its interval overlaps both output windows at 2.75625 input samples/output.
    const output = resample(input, 44100, 16000);
    expect(output.length).toBe(160);
    expect(output[0]).toBeCloseTo(0.75625 / 2.75625, 6);
    expect(output[1]).toBeCloseTo(0.24375 / 2.75625, 6);
    expect(output.slice(2).every(value => value === 0)).toBe(true);
  });
});
