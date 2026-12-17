// A missing native identity must never fall back to legacy web credentials.
export const LIVE_UNAVAILABLE = "Enable AiMagic Live in Settings or sign in again. Text Chat is still available.";
export async function unavailableDesktopLive(): Promise<never> {
  throw new Error(LIVE_UNAVAILABLE);
}
export const LIVE_DRAINING = "AiMagic Live is restarting. Wait a moment, then start Voice again.";
const endNotices = {
  draining: LIVE_DRAINING,
  backpressure: "Live Voice could not keep up with the connection. Check your network and start Voice again.",
  completed: "Live Voice completed.",
  session_limit: "Live Voice reached this session's limit. Start Voice again to continue.",
  limit_unconfirmed: "Live Voice reached a limit and disconnected before confirming completion. Start Voice again if you want to continue.",
  auth_expired: "Live Voice sign-in expired. Sign in again in Settings > Connections.",
  revoked: "Live Voice access was revoked for this device. Check Live Voice setup before starting again.",
  forbidden: "This device could not access the Live Voice session. Check Live Voice setup before starting again.",
  idle: "Live Voice ended after being idle. Start Voice again when you're ready.",
  rate_limited: "Live Voice could not send audio at the allowed rate. Wait a moment before starting Voice again.",
  upstream_failed: "The Live Voice service stopped responding. Text Chat is still available.",
  unavailable: "Live Voice is temporarily unavailable. Text Chat is still available.",
  slow_consumer: "Live Voice output backed up and the turn was cut short. Start Voice again if you want to continue.",
  invalid_frame: "Live Voice could not read part of the conversation. Start Voice again, or use Text Chat.",
  frame_too_large: "A Live Voice message exceeded the connection limit. Start Voice again, or use Text Chat.",
} as const;
export type LiveCloseCause = keyof typeof endNotices;

export function voiceDisconnectNotice(kind: unknown, code?: unknown) {
  if (typeof code === "string" && Object.hasOwn(endNotices, code)) return endNotices[code as LiveCloseCause];
  if (kind === "auth" || kind === "models_auth") return "Live Voice sign-in expired. Sign in again in Settings > Connections.";
  if (kind === "models_quota") return "Live Voice reached your AiMagic limit. Check your quota in Settings > Connections.";
  if (kind === "network") return "Live Voice lost its connection. Check your internet and start Voice again.";
  return "Live Voice disconnected. Start Voice again to reconnect.";
}
export function liveAuthorizationNotice(expiresAt: unknown, graceMs: unknown, now = Date.now()): string {
  const expiry = typeof expiresAt === "string" ? Date.parse(expiresAt) : NaN;
  const advice = "Finish this turn and start Voice again when you’re ready.";
  if (!Number.isFinite(expiry) || Math.abs(expiry - now) > 24 * 60 * 60 * 1000) return "Live Voice authorization is nearing expiry. " + advice;
  const seconds = Math.ceil((expiry - now) / 1000);
  const timing = seconds > 0
    ? `Live Voice authorization expires in about ${seconds} ${seconds === 1 ? "second" : "seconds"}.`
    : "Live Voice authorization has expired.";
  const grace = typeof graceMs === "number" && Number.isSafeInteger(graceMs) && graceMs >= 1000 && graceMs <= 300_000 && expiry + graceMs > now
    ? ` The connection can briefly stay open for up to ${Math.floor(graceMs / 1000)} seconds after expiry, but it can end sooner.` : "";
  return timing + grace + " " + advice;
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
