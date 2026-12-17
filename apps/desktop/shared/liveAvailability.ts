// A missing native identity must never fall back to legacy web credentials.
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
