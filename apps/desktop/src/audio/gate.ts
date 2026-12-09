/** Pure rule for whether captured microphone audio may leave the app. */
export interface GateState {
  /** Mic is open: hands-free voice is on, or push-to-talk is active. */
  talking: boolean;
  /** The owner pressed the mute button. */
  userMuted: boolean;
  /** Hands-free mode (voice pill on). In this mode only the mute button decides. */
  handsFree: boolean;
  /** Space is currently held (push-to-talk). */
  pttHeld: boolean;
}

/** True = forward mic audio (and enable the MediaStreamTrack). Holding Space un-mutes only outside hands-free mode. */
export function micOpen(s: GateState): boolean {
  if (!s.talking) return false;
  if (!s.userMuted) return true;
  return !s.handsFree && s.pttHeld;
}
