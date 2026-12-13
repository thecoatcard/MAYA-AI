import { afterEach, describe, expect, it, vi } from "vitest";
import { emitLevel, hasLevelListeners } from "../audio/levels.js";
import { observesPlayback, trackComposerPlayback, voiceComposerState, type VoiceComposerSource } from "./voiceComposerState.js";

const active: VoiceComposerSource = { voiceOn: true, live: true, micActive: true, muted: false, status: "listening" };
const view = (override: Partial<VoiceComposerSource>, playback = false) => voiceComposerState({ ...active, ...override }, playback);

afterEach(() => vi.useRealTimers());

describe("composer voice labels", () => {
  it.each([
    ["connecting", { status: "connecting", live: false }],
    ["reconnecting", { status: "reconnecting fixture -> fallback" }],
    ["off", { status: "idle", voiceOn: false, live: false, micActive: false }],
    ["disconnected", { status: "disconnected", voiceOn: false, live: false, micActive: false }],
    ["unavailable", { status: "unavailable", voiceOn: false, live: false, micActive: false }],
    ["listening", {}],
    ["ready", { micActive: false }],
    ["muted", { micActive: false, muted: true }],
    ["listening", { micActive: true, muted: true }], // Existing push-to-talk gate temporarily opens the mic.
  ] as const)("shows %s from the observed session and mic gate", (state, input) => {
    expect(view(input, true).state).toBe(state);
  });

  it("keeps connecting and fallback status independent of provider or model names", () => {
    expect(view({ status: "connecting", live: false }).label).toBe("Connecting to Live Voice…");
    expect(view({ status: "reconnecting main -> fallback" }).label).toBe("Reconnecting to Live Voice…");
  });

  it("does not confuse stale speaking events, mic activity, or missing playback with assistant speech", () => {
    expect(observesPlayback({ ...active, status: "speaking" })).toBe(true);
    expect(view({ status: "speaking" }).state).toBe("listening");
    expect(view({ status: "speaking", micActive: false }).state).toBe("ready");
    expect(view({}, true).state).toBe("listening");
    expect(view({ status: "speaking", voiceOn: false, live: false }, true).state).toBe("off");
    const playback = view({ status: "speaking", micActive: false, muted: true }, true);
    expect(playback).toEqual({ state: "speaking", label: "Assistant speaking · Mic muted" });
  });
});

describe("existing playback-level observation", () => {
  it("uses playback only, coalesces samples during pauses and returns to idle without an end event", () => {
    vi.useFakeTimers();
    const seen = vi.fn();
    const stop = trackComposerPlayback(seen);
    try {
      emitLevel("mic", 1); emitLevel("play", Number.NaN); emitLevel("play", 0.01);
      expect(seen).not.toHaveBeenCalled();
      emitLevel("play", 0.3);
      expect(seen.mock.calls).toEqual([[true]]);
      vi.advanceTimersByTime(250);
      emitLevel("play", 0.2);
      vi.advanceTimersByTime(299);
      expect(seen.mock.calls).toEqual([[true]]);
      vi.advanceTimersByTime(1);
      expect(seen.mock.calls).toEqual([[true], [false]]);
    } finally { stop(); }
  });

  it("withdraws the existing audio-level subscription and releases stale timers on close", () => {
    vi.useFakeTimers();
    const seen = vi.fn();
    const stop = trackComposerPlayback(seen);
    expect(hasLevelListeners()).toBe(true);
    emitLevel("play", 0.5);
    stop();
    emitLevel("play", 1);
    vi.advanceTimersByTime(2000);
    expect(hasLevelListeners()).toBe(false);
    expect(seen.mock.calls).toEqual([[true]]);
  });
});
