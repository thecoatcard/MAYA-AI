/** Tiny pub/sub for live audio levels (0..1). Consumers drive GSAP directly, so no React re-renders at 60 fps. */
export type LevelSource = "mic" | "play";
type Fn = (src: LevelSource, level: number) => void;
const subs = new Set<Fn>();

export const subscribeLevels = (fn: Fn) => { subs.add(fn); return () => { subs.delete(fn); }; };
export const emitLevel: Fn = (src, level) => { subs.forEach((f) => f(src, level)); };
export const hasLevelListeners = () => subs.size > 0;

/** Deterministic-ish simulated speech level (sine envelope + noise) used by mock mode. */
export function simulatedLevel(tSec: number, seed = 0): number {
  const env = 0.5 + 0.5 * Math.sin(tSec * 2.1 + seed);
  const syll = 0.5 + 0.5 * Math.sin(tSec * 9.3 + seed * 2);
  const noise = 0.5 + 0.5 * Math.sin(tSec * 31.7 + Math.sin(tSec * 13.1) * 4);
  return Math.min(1, Math.max(0, env * (0.35 + 0.45 * syll) + 0.12 * noise - 0.05));
}
