// The public backend has no production Coatcard Live enrollment yet.
export const LIVE_UNAVAILABLE = "AiMagic Live isn’t available in this build. Text Chat is still available.";
export async function unavailableDesktopLive(): Promise<never> {
  throw new Error(LIVE_UNAVAILABLE);
}
export function liveStartNotice(error: unknown, connected: boolean): string {
  if (connected) return "Couldn’t start your microphone. Check microphone permissions and try again.";
  return error instanceof Error && error.message === LIVE_UNAVAILABLE
    ? LIVE_UNAVAILABLE
    : "Couldn’t connect to AiMagic Live. Try again later.";
}
