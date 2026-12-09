import { describe, expect, it } from "vitest";
import { micOpen } from "./gate.js";

const base = { talking: true, userMuted: false, handsFree: true, pttHeld: false };
describe("micOpen", () => {
  it("sends only while talking", () => {
    expect(micOpen(base)).toBe(true);
    expect(micOpen({ ...base, talking: false })).toBe(false);
  });
  it("mute blocks audio in hands-free mode, even while Space is held", () => {
    expect(micOpen({ ...base, userMuted: true })).toBe(false);
    expect(micOpen({ ...base, userMuted: true, pttHeld: true })).toBe(false);
  });
  it("Space temporarily un-mutes in push-to-talk mode only", () => {
    const ptt = { ...base, handsFree: false, userMuted: true };
    expect(micOpen(ptt)).toBe(false);
    expect(micOpen({ ...ptt, pttHeld: true })).toBe(true);
  });
});
