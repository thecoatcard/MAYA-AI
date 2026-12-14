import { beforeEach, describe, expect, it, vi } from "vitest";
import { formatCount, isMotionPref, isReduced, resolveMotionPref, rmsToLevel, scaleDuration, smoothLevel } from "./motionPref.js";

// GSAP is mocked so lib/motion.ts can be imported without a DOM or the real library.
vi.mock("gsap", () => {
  const gsap = { registerPlugin: vi.fn(), defaults: vi.fn(), config: vi.fn(), globalTimeline: { paused: vi.fn(), getChildren: vi.fn(() => []) }, matchMedia: vi.fn(), set: vi.fn(), to: vi.fn(), from: vi.fn(), fromTo: vi.fn(), utils: { clamp: vi.fn() } };
  return { gsap, default: gsap };
});
vi.mock("@gsap/react", () => ({ useGSAP: vi.fn() }));

describe("motion preference resolution", () => {
  it("follows the OS when nothing is stored", () => {
    expect(resolveMotionPref(null, false)).toBe("full");
    expect(resolveMotionPref(undefined, true)).toBe("reduced");
  });
  it("an explicit stored choice wins over the OS", () => {
    expect(resolveMotionPref("full", true)).toBe("full");
    expect(resolveMotionPref("off", false)).toBe("off");
    expect(resolveMotionPref("reduced", false)).toBe("reduced");
  });
  it("ignores garbage in storage", () => {
    expect(resolveMotionPref("fast", true)).toBe("reduced");
    expect(isMotionPref("full")).toBe(true);
    expect(isMotionPref(1)).toBe(false);
  });
  it("reduced gate: only Full travels", () => {
    expect(isReduced("full")).toBe(false);
    expect(isReduced("reduced")).toBe(true);
    expect(isReduced("off")).toBe(true);
  });
  it("scales durations: Reduced caps to a short fade, Off is instant", () => {
    expect(scaleDuration(0.5, "full")).toBe(0.5);
    expect(scaleDuration(0.5, "reduced")).toBe(0.15);
    expect(scaleDuration(0.1, "reduced")).toBe(0.1);
    expect(scaleDuration(0.5, "off")).toBe(0);
  });
});

describe("formatCount", () => {
  it("rounds integers and guards non-finite values", () => {
    expect(formatCount(3.6)).toBe("4");
    expect(formatCount(NaN)).toBe("0");
    expect(formatCount(Infinity, "decimal1")).toBe("0");
  });
  it("formats decimals, durations and compact numbers", () => {
    expect(formatCount(4.25, "decimal1")).toBe("4.3");
    expect(formatCount(9, "duration")).toBe("9s");
    expect(formatCount(75, "duration")).toBe("1m 15s");
    expect(formatCount(-5, "duration")).toBe("0s");
    expect(formatCount(950, "compact")).toBe("950");
    expect(formatCount(1500, "compact")).toBe("1.5k");
    expect(formatCount(24000, "compact")).toBe("24k");
  });
});

describe("audio level helpers", () => {
  it("smooths with fast attack and slow release, clamped", () => {
    expect(smoothLevel(0, 1)).toBeCloseTo(0.6);
    expect(smoothLevel(1, 0)).toBeCloseTo(0.88);
    expect(smoothLevel(0.5, 5)).toBeLessThanOrEqual(1);
    expect(smoothLevel(0.5, NaN)).toBeLessThan(0.5);
  });
  it("maps rms to 0..1", () => {
    expect(rmsToLevel(0)).toBe(0);
    expect(rmsToLevel(10)).toBe(1);
    expect(rmsToLevel(0.05)).toBeGreaterThan(0.3);
  });
});

describe("lib/motion (gsap mocked)", () => {
  beforeEach(() => { vi.resetModules(); });
  it("configures defaults once and reports the gate from the stored preference", async () => {
    const m = await import("./motion.js");
    const { gsap } = await import("gsap");
    expect(gsap.defaults).toHaveBeenCalledWith({ ease: "power3.out", duration: 0.35 });
    expect(m.getMotionPref()).toBe("full");
    expect(m.prefersReducedMotion()).toBe(false);
    m.setMotionPref("reduced", false);
    expect(m.prefersReducedMotion()).toBe(true);
    expect(m.motionDuration(0.5)).toBe(0.15);
    m.setMotionPref("off", false);
    expect(m.motionDuration(0.5)).toBe(0);
  });
  it("helpers do not tween when motion is off, and still finish state callbacks", async () => {
    const m = await import("./motion.js");
    const { gsap } = await import("gsap");
    m.setMotionPref("off", false);
    const done = vi.fn();
    m.collapse({} as HTMLElement, done);
    expect(done).toHaveBeenCalledTimes(1);
    expect(gsap.to).not.toHaveBeenCalled();
    expect(m.fadeUp({} as never)).toBeUndefined();
    const el = { textContent: "" } as HTMLElement;
    m.countUp(el, 42);
    expect(el.textContent).toBe("42");
  });
  it("settles finite transitions, stops loops and does not play intentionally paused visuals", async () => {
    const m = await import("./motion.js");
    const { gsap } = await import("gsap");
    const finite = { repeat: () => 0, paused: () => false, totalProgress: vi.fn() };
    const loop = { repeat: () => -1, revert: vi.fn() };
    const paused = { repeat: () => 0, paused: () => true, totalProgress: vi.fn() };
    vi.mocked(gsap.globalTimeline.getChildren).mockReturnValueOnce([finite, loop, paused] as never);
    m.setMotionPref("off", false);
    expect(finite.totalProgress).toHaveBeenCalledWith(1);
    expect(loop.revert).toHaveBeenCalledTimes(1);
    expect(paused.totalProgress).not.toHaveBeenCalled();
  });
  it("persists an explicit choice even when it matches the current OS-derived mode", async () => {
    const storage = { getItem: vi.fn(() => null), setItem: vi.fn() };
    vi.stubGlobal("localStorage", storage);
    try {
      const m = await import("./motion.js");
      expect(m.getMotionPref()).toBe("full");
      m.setMotionPref("full");
      expect(storage.setItem).toHaveBeenCalledWith("coatcard.motion", "full");
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("notifies subscribers when the preference changes", async () => {
    const m = await import("./motion.js");
    const fn = vi.fn();
    const off = m.subscribeMotion(fn);
    m.setMotionPref("reduced", false);
    m.setMotionPref("reduced", false); // no change, no notification
    expect(fn).toHaveBeenCalledTimes(1);
    off(); m.setMotionPref("full", false);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
