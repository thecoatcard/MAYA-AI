// A missing native identity must never fall back to legacy web credentials.
export type VoiceTransport = "direct" | "native";
export const VOICE_TRANSPORT_KEY = "coatcard.voice.transport";
export const VOICE_PREFERENCE_UNAVAILABLE = "The voice transport selection could not be read. Check Settings → Connections.";
export function voiceTransportFromPreference(value: string | null): VoiceTransport {
  if (value === null || value === "direct") return "direct";
  if (value === "native") return "native";
  throw new Error(VOICE_PREFERENCE_UNAVAILABLE);
}
export function readVoiceTransport(storage: Pick<Storage, "getItem">): VoiceTransport {
  try { return voiceTransportFromPreference(storage.getItem(VOICE_TRANSPORT_KEY)); }
  catch { throw new Error(VOICE_PREFERENCE_UNAVAILABLE); }
}
export async function withVoiceTransport<T>(transport: VoiceTransport, paths: Record<VoiceTransport, () => Promise<T>>): Promise<T> {
  // Choose once. Never route a failed Native connection to the user's direct key.
  return paths[transport]();
}
export const LIVE_UNAVAILABLE = "Enable AiMagic Live in Settings or sign in again. Text Chat is still available.";
export async function unavailableDesktopLive(): Promise<never> {
  throw new Error(LIVE_UNAVAILABLE);
}
export function liveStartNotice(error: unknown, connected: boolean): string {
  if (connected) return "Couldn’t start your microphone. Check microphone permissions and try again.";
  return error instanceof Error && error.message === LIVE_UNAVAILABLE
    ? LIVE_UNAVAILABLE
    : "Couldn’t connect to AiMagic Live. Try again later.";
}
