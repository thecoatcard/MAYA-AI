import { readVoiceTransport, VOICE_PREFERENCE_UNAVAILABLE, VOICE_TRANSPORT_KEY, type VoiceTransport } from "../../shared/liveAvailability.js";

// This renderer preference contains only the transport enum. Credentials and
// enrollment remain in the Electron secure store, not in web storage.
export function getDeviceVoiceTransport(): VoiceTransport {
  if (typeof window === "undefined") return "direct"; // SSR never starts audio.
  try { return readVoiceTransport(window.localStorage); }
  catch { throw new Error(VOICE_PREFERENCE_UNAVAILABLE); }
}

export function setDeviceVoiceTransport(value: VoiceTransport): void {
  if (value !== "native" && value !== "direct") throw new Error(VOICE_PREFERENCE_UNAVAILABLE);
  try { window.localStorage.setItem(VOICE_TRANSPORT_KEY, value); }
  catch { throw new Error(VOICE_PREFERENCE_UNAVAILABLE); }
}
