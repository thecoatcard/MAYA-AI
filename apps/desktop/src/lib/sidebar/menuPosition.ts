/** Context menu placement: opens at the pointer, flips when it would leave the viewport, always clamped inside it. Pure. */
export interface Placement { left: number; top: number; flippedX: boolean; flippedY: boolean }
export function placeMenu(at: { x: number; y: number }, size: { w: number; h: number }, view: { w: number; h: number }, margin = 8): Placement {
  let left = at.x, top = at.y, flippedX = false, flippedY = false;
  if (left + size.w + margin > view.w) { left = at.x - size.w; flippedX = true; }
  if (top + size.h + margin > view.h) { top = at.y - size.h; flippedY = true; }
  const maxL = Math.max(margin, view.w - size.w - margin), maxT = Math.max(margin, view.h - size.h - margin);
  return { left: Math.round(Math.min(Math.max(left, margin), maxL)), top: Math.round(Math.min(Math.max(top, margin), maxT)), flippedX, flippedY };
}

/** Next enabled index when moving through menu items with wrap-around (`dir` 1 / -1). -1 when nothing is enabled. */
export function nextEnabled(disabled: readonly boolean[], from: number, dir: 1 | -1): number {
  const n = disabled.length;
  if (!n || disabled.every(Boolean)) return -1;
  let i = from;
  for (let k = 0; k < n; k++) { i = (i + dir + n) % n; if (!disabled[i]) return i; }
  return -1;
}
