// A missing native identity must never fall back to legacy web credentials.
export const LIVE_UNAVAILABLE = "Enable AiMagic Live in Settings or sign in again. Text Chat is still available.";
export async function unavailableDesktopLive(): Promise<never> {
  throw new Error(LIVE_UNAVAILABLE);
}
export const LIVE_DRAINING = "AiMagic Live is restarting. Wait a moment, then start Voice again.";
export function voiceDisconnectNotice(kind: unknown, code?: unknown) {
  if (code === "draining") return LIVE_DRAINING;
  if (code === "backpressure") return "Live Voice could not keep up with the connection. Check your network and start Voice again.";
  if (kind === "auth" || kind === "models_auth") return "Live Voice sign-in expired. Sign in again in Settings > Connections.";
  if (kind === "models_quota") return "Live Voice reached your AiMagic limit. Check your quota in Settings > Connections.";
  if (kind === "network") return "Live Voice lost its connection. Check your internet and start Voice again.";
  return "Live Voice disconnected. Start Voice again to reconnect.";
}
export function liveStartNotice(error: unknown, connected: boolean): string {
  if (connected) {
    const name = typeof error === "object" && error ? (error as { name?: unknown }).name : undefined;
    if (name === "NotAllowedError" || name === "SecurityError")
      return "Microphone permission was denied. Allow microphone access in system settings and start Voice again.";
    if (name === "NotFoundError" || name === "OverconstrainedError")
      return "No supported microphone was found. Connect or select an input in system settings and start Voice again.";
    if (name === "NotReadableError")
      return "The microphone could not be opened. Close other apps using it or reconnect the device, then start Voice again.";
    if (name === "TimeoutError")
      return "The microphone took too long to start. Reconnect it and try again.";
    return "Couldn't start microphone audio processing. Start Voice again.";
  }
  return error instanceof Error && (error.message === LIVE_UNAVAILABLE || error.message === LIVE_DRAINING)
    ? error.message
    : "Couldn’t connect to AiMagic Live. Try again later.";
}
