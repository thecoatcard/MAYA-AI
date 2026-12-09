/** Keyboard behaviour of a sash as a pure reducer (the Sash component only forwards key events). */
export const KEY_STEP = 16;
export const KEY_STEP_BIG = 64;

export interface SashKeyInput {
  key: string; shiftKey?: boolean;
  /** "vertical" = a vertical bar that resizes width (ARIA orientation) */
  orientation: "vertical" | "horizontal";
  size: number; min: number; max: number;
  /** +1 when the controlled pane is before the sash (growing = moving right/down), -1 when it is after */
  side: 1 | -1;
}
export type SashAction = { type: "resize"; size: number } | { type: "toggle" };

export function reduceSashKey(i: SashKeyInput): SashAction | null {
  const step = i.shiftKey ? KEY_STEP_BIG : KEY_STEP;
  const along: Record<string, number> = i.orientation === "vertical" ? { ArrowRight: 1, ArrowLeft: -1 } : { ArrowDown: 1, ArrowUp: -1 };
  const dir = along[i.key];
  if (dir !== undefined) {
    const next = Math.min(i.max, Math.max(i.min, i.size + dir * i.side * step));
    return next === i.size ? null : { type: "resize", size: next };
  }
  if (i.key === "Home") return i.size === i.min ? null : { type: "resize", size: i.min };
  if (i.key === "End") return i.size === i.max ? null : { type: "resize", size: i.max };
  if (i.key === "Enter") return { type: "toggle" };
  return null;
}
