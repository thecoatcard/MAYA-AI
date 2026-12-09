/** Overlay position math: pure functions (no DOM), unit tested. Used by Tooltip, Popover and Menu (docs/DESIGN_SYSTEM.md 9.9, 9.10). */
export type Side = "top" | "bottom" | "left" | "right";
export type Align = "start" | "center" | "end";
export interface Rect { x: number; y: number; width: number; height: number }
export interface Size { width: number; height: number }

export interface PositionInput {
  anchor: Rect;
  floating: Size;
  viewport: Size;
  /** preferred side, default bottom */
  side?: Side;
  /** alignment along the cross axis, default start */
  align?: Align;
  /** gap between anchor and floating box, default 4 */
  offset?: number;
  /** minimum distance kept from the viewport edge, default 8 */
  padding?: number;
  /** flip to the opposite side when the preferred side does not fit and the other has more room, default true */
  flip?: boolean;
}
export interface PositionResult {
  x: number; y: number;
  /** side actually used (after a flip) */
  side: Side;
  /** true when the box was moved to stay inside the viewport on the cross axis */
  clamped: boolean;
  /** room available on the used side, for a max-height / max-width on scrolling menus */
  maxSize: number;
}

export const OPPOSITE: Record<Side, Side> = { top: "bottom", bottom: "top", left: "right", right: "left" };
const isVertical = (s: Side) => s === "top" || s === "bottom";

/** Free space on a side of the anchor, inside the padded viewport (never negative). */
export function spaceOn(side: Side, anchor: Rect, viewport: Size, offset: number, padding: number): number {
  const raw = side === "top" ? anchor.y - padding - offset
    : side === "bottom" ? viewport.height - (anchor.y + anchor.height) - padding - offset
    : side === "left" ? anchor.x - padding - offset
    : viewport.width - (anchor.x + anchor.width) - padding - offset;
  return Math.max(0, raw);
}

export const clamp = (v: number, min: number, max: number) => (max < min ? min : Math.min(Math.max(v, min), max));

/** Position a floating box next to an anchor: preferred side, flip when it does not fit, clamp on the cross axis. Coordinates are viewport (position: fixed). */
export function computePosition(i: PositionInput): PositionResult {
  const offset = i.offset ?? 4, padding = i.padding ?? 8, align = i.align ?? "start", want = i.side ?? "bottom";
  const need = isVertical(want) ? i.floating.height : i.floating.width;
  let side = want;
  if (i.flip !== false) {
    const here = spaceOn(want, i.anchor, i.viewport, offset, padding);
    const there = spaceOn(OPPOSITE[want], i.anchor, i.viewport, offset, padding);
    if (here < need && there > here) side = OPPOSITE[want];
  }
  const a = i.anchor, f = i.floating;
  let x: number, y: number;
  if (isVertical(side)) {
    y = side === "bottom" ? a.y + a.height + offset : a.y - f.height - offset;
    x = align === "start" ? a.x : align === "end" ? a.x + a.width - f.width : a.x + a.width / 2 - f.width / 2;
  } else {
    x = side === "right" ? a.x + a.width + offset : a.x - f.width - offset;
    y = align === "start" ? a.y : align === "end" ? a.y + a.height - f.height : a.y + a.height / 2 - f.height / 2;
  }
  const cx = clamp(x, padding, i.viewport.width - f.width - padding);
  const cy = clamp(y, padding, i.viewport.height - f.height - padding);
  const clamped = cx !== x || cy !== y;
  return { x: Math.round(cx), y: Math.round(cy), side, clamped, maxSize: spaceOn(side, a, i.viewport, offset, padding) };
}

/** Rect of a DOM box in viewport coordinates (thin wrapper so callers stay one-liners). */
export const rectOf = (el: { getBoundingClientRect(): { left: number; top: number; width: number; height: number } }): Rect => {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
};
