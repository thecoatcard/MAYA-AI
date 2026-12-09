/** Simple fixed-row windowing for long side bar lists. Pure; the view only measures scrollTop / viewport height. */
export const WINDOW_THRESHOLD = 200;
export const shouldWindow = (count: number, threshold = WINDOW_THRESHOLD) => count > threshold;

export interface WindowSlice { start: number; end: number; padTop: number; padBottom: number; total: number }
export function computeWindow(o: { count: number; rowH: number; scrollTop: number; viewportH: number; overscan?: number }): WindowSlice {
  const { count, rowH } = o;
  const over = o.overscan ?? 8;
  if (count <= 0 || rowH <= 0) return { start: 0, end: 0, padTop: 0, padBottom: 0, total: 0 };
  const total = count * rowH;
  const top = Math.max(0, Math.min(o.scrollTop, Math.max(0, total - o.viewportH)));
  const first = Math.floor(top / rowH);
  const visible = Math.ceil(Math.max(0, o.viewportH) / rowH) + 1;
  const start = Math.max(0, first - over);
  const end = Math.min(count, first + visible + over);
  return { start, end, padTop: start * rowH, padBottom: (count - end) * rowH, total };
}

/** The scrollTop that reveals row `index` (unchanged when it is already fully visible). */
export function scrollToReveal(index: number, rowH: number, scrollTop: number, viewportH: number): number {
  const top = index * rowH, bottom = top + rowH;
  if (top < scrollTop) return top;
  if (bottom > scrollTop + viewportH) return bottom - viewportH;
  return scrollTop;
}

/** For a flat row list with group headers: the header index that governs `index` (nearest header at or above it), or -1. */
export function governingHeader(isHeader: readonly boolean[], index: number): number {
  for (let i = Math.min(index, isHeader.length - 1); i >= 0; i--) if (isHeader[i]) return i;
  return -1;
}
