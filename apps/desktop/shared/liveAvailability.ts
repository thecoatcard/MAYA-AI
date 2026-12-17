// The public backend has no production Coatcard Live enrollment yet.
export const LIVE_UNAVAILABLE = "AiMagic Live isn’t available in this build. Text Chat is still available.";
export async function unavailableDesktopLive(): Promise<never> {
  throw new Error(LIVE_UNAVAILABLE);
}
export function voiceDisconnectNotice(kind: unknown) {
  if (kind === "auth" || kind === "models_auth") return "Live Voice sign-in expired. Sign in again in Settings > Connections.";
  if (kind === "models_quota") return "Live Voice reached your AiMagic limit. Check your quota in Settings > Connections.";
  if (kind === "network") return "Live Voice lost its connection. Check your internet and start Voice again.";
  return "Live Voice disconnected. Start Voice again to reconnect.";
}
export function liveStartNotice(error: unknown, connected: boolean): string {
  if (connected) return "Couldn’t start your microphone. Check microphone permissions and try again.";
  return error instanceof Error && error.message === LIVE_UNAVAILABLE
    ? LIVE_UNAVAILABLE
    : "Couldn’t connect to AiMagic Live. Try again later.";
}
