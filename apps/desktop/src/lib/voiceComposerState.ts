import { subscribeLevels } from "../audio/levels.js";

export interface VoiceComposerSource {
  voiceOn: boolean;
  live: boolean;
  micActive: boolean;
  muted: boolean;
  status: string;
}

export const observesPlayback = (voice: VoiceComposerSource) => voice.voiceOn && voice.live && voice.status === "speaking";

/** The hook's "speaking" signal is a received packet, not proof audio is still playing. */
export function voiceComposerState(voice: VoiceComposerSource, observedPlayback: boolean) {
  if (voice.status.startsWith("reconnecting") && voice.voiceOn) return { state: "reconnecting", label: "Reconnecting to Live Voice…" } as const;
  if (voice.status === "connecting" || (voice.voiceOn && !voice.live)) return { state: "connecting", label: "Connecting to Live Voice…" } as const;
  if (!voice.voiceOn || !voice.live) {
    if (voice.status === "unavailable") return { state: "unavailable", label: "Voice unavailable" } as const;
    if (voice.status === "disconnected") return { state: "disconnected", label: "Voice disconnected" } as const;
    return { state: "off", label: "Voice off" } as const;
  }
  if (observesPlayback(voice) && observedPlayback) return {
    state: "speaking", label: voice.muted && !voice.micActive ? "Assistant speaking · Mic muted" : "Assistant speaking",
  } as const;
  if (voice.micActive) return { state: "listening", label: "Voice listening" } as const;
  if (voice.muted) return { state: "muted", label: "Mic muted" } as const;
  return { state: "ready", label: "Voice ready" } as const;
}

/** Observe existing playback levels, not microphone levels or model audio content. */
export function trackComposerPlayback(onChange: (active: boolean) => void) {
  const holdMs = 300;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let lastAudible = 0;
  const expire = () => {
    const remaining = holdMs - (Date.now() - lastAudible);
    if (remaining > 0) timeout = setTimeout(expire, remaining);
    else { timeout = undefined; onChange(false); }
  };
  const unsubscribe = subscribeLevels((source, level) => {
    if (source !== "play" || !Number.isFinite(level) || level < 0.08) return;
    lastAudible = Date.now();
    if (timeout !== undefined) return;
    timeout = setTimeout(expire, holdMs);
    onChange(true);
  });
  return () => { unsubscribe(); if (timeout !== undefined) clearTimeout(timeout); };
}
