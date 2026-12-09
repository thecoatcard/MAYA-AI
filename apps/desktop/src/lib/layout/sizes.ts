/** Pure size math for zones and sashes (no DOM). All sizes are CSS px. */
import { EDITOR_MIN_W, ZONE_LIMITS, editorMinHeight, type ZoneId } from "./schema.js";

export type Limit = number | `${number}%`;
export const SNAP_RATIO = 0.5; // dragging below 50% of min collapses

export const clamp = (n: number, lo: number, hi: number) => Math.min(Math.max(n, lo), Math.max(lo, hi));

/** "70%" of `container`, or a plain px number. */
export function resolveLimit(l: Limit, container: number): number {
  if (typeof l === "number") return l;
  const p = parseFloat(l);
  return Number.isFinite(p) ? Math.round((p / 100) * container) : 0;
}

/** Clamp to [min,max] (limits may be percentages of `container`). The result never drops below the resolved min. */
export function clampSize(raw: number, min: Limit, max: Limit, container = 0): number {
  const lo = resolveLimit(min, container), hi = resolveLimit(max, container);
  return Math.round(clamp(Number.isFinite(raw) ? raw : lo, lo, hi));
}

/** Drag result: collapse when the pointer went below `snap` x min, otherwise a clamped size. */
export function snapSize(raw: number, min: Limit, max: Limit, container = 0, snap = SNAP_RATIO): { size: number; collapsed: boolean } {
  const lo = resolveLimit(min, container);
  if (raw < lo * snap) return { size: 0, collapsed: true };
  return { size: clampSize(raw, min, max, container), collapsed: false };
}

export interface HFit { sideBar: number; rightPanel: number; rightAutoHidden: boolean }
/**
 * Effective widths for the horizontal zones. Stored sizes are never touched: when the window is too small the right panel
 * shrinks first (then auto-hides), then the side bar, so the editor keeps `editorMin`. `container` excludes the activity bar.
 */
export function fitHorizontal(container: number, side: { visible: boolean; size: number }, right: { visible: boolean; size: number }, editorMin = EDITOR_MIN_W): HFit {
  const sl = ZONE_LIMITS.sideBar, rl = ZONE_LIMITS.rightPanel;
  let s = side.visible ? clampSize(side.size, sl.min, sl.max, container) : 0;
  let r = right.visible ? clampSize(right.size, rl.min, rl.max, container) : 0;
  let rightAutoHidden = false;
  let over = s + r + editorMin - container;
  if (over > 0 && r > 0) { const cut = Math.min(over, r - rl.min); r -= cut; over -= cut; }
  if (over > 0 && r > 0) { over -= r; r = 0; rightAutoHidden = true; }
  if (over > 0 && s > 0) s = Math.max(Math.min(s, sl.min), s - over);
  return { sideBar: s, rightPanel: r, rightAutoHidden };
}

/** Effective bottom panel height inside a column of `container` px (the editor keeps `editorMin`). */
export function fitVertical(container: number, bottom: { visible: boolean; size: number }, editorMin = editorMinHeight(container)): number {
  if (!bottom.visible) return 0;
  const bl = ZONE_LIMITS.bottomPanel;
  const room = Math.max(0, container - editorMin);
  const lo = Math.min(resolveLimit(bl.min, container), room);
  return Math.round(Math.min(clampSize(bottom.size, lo, bl.max, container), room));
}

/** Where visibility + stored size end up after a drag finished at `raw`. Collapsing keeps the last size so a later show restores it. */
export function commitDrag(raw: number, id: ZoneId, container: number, prev: { size: number }, max?: Limit): { visible: boolean; size: number } {
  const l = ZONE_LIMITS[id];
  const r = snapSize(raw, l.min, max ?? l.max, container);
  return r.collapsed ? { visible: false, size: prev.size } : { visible: true, size: r.size };
}
