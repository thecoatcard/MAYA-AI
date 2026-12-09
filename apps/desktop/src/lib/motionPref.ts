/** Motion preference: pure helpers with no GSAP dependency (unit-testable, safe to import anywhere). */
export type MotionPref = "full" | "reduced" | "off";
export const MOTION_KEY = "coatcard.motion";
export const MOTION_OPTIONS: { id: MotionPref; label: string }[] = [
  { id: "full", label: "Full" }, { id: "reduced", label: "Reduced" }, { id: "off", label: "Off" },
];

export const isMotionPref = (v: unknown): v is MotionPref => v === "full" || v === "reduced" || v === "off";

/** A stored explicit choice wins; otherwise follow the OS `prefers-reduced-motion` setting. */
export function resolveMotionPref(stored: unknown, osReduce: boolean): MotionPref {
  if (isMotionPref(stored)) return stored;
  return osReduce ? "reduced" : "full";
}

/** Reduced and Off both mean "no travelling motion": Reduced allows a short fade, Off is instant. */
export const isReduced = (p: MotionPref) => p !== "full";

/** Duration for a tween under the given preference (Off collapses to 0, Reduced to a short fade). */
export function scaleDuration(base: number, p: MotionPref): number {
  return p === "full" ? base : p === "reduced" ? Math.min(base, 0.15) : 0;
}

export const COUNT_FORMATS = ["int", "decimal1", "duration", "compact"] as const;
export type CountFormat = (typeof COUNT_FORMATS)[number];

/** Format a (possibly mid-tween) number for display. Always rounds so the ticker never shows long fractions. */
export function formatCount(v: number, fmt: CountFormat = "int"): string {
  if (!Number.isFinite(v)) return "0";
  switch (fmt) {
    case "decimal1": return v.toFixed(1);
    case "duration": {
      const s = Math.max(0, Math.round(v));
      return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
    }
    case "compact": {
      const n = Math.round(v);
      return Math.abs(n) >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n);
    }
    default: return String(Math.round(v));
  }
}

/** Gentle level smoothing for audio-driven visuals: fast attack, slow release, clamped to 0..1. */
export function smoothLevel(prev: number, next: number, attack = 0.6, release = 0.12): number {
  const n = Math.min(1, Math.max(0, Number.isFinite(next) ? next : 0));
  return prev + (n - prev) * (n > prev ? attack : release);
}

/** Map a raw RMS (about 0..0.5 for speech) to a perceptual 0..1 level. */
export const rmsToLevel = (rms: number) => Math.min(1, Math.sqrt(Math.max(0, rms)) * 1.6);
