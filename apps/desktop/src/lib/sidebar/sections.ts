/** Section tracking for the Settings side bar (and any long page): which section is "current" while the page scrolls. Pure. */

/** The first section (in page order) that is currently intersecting the viewport; keeps `prev` while nothing is visible. */
export function activeFromVisible(order: readonly string[], visible: ReadonlySet<string>, prev: string | null): string | null {
  for (const id of order) if (visible.has(id)) return id;
  return prev && order.includes(prev) ? prev : order[0] ?? null;
}

/** Scroll-offset variant: the last section whose top has reached `offset` px below the scroll container's top. */
export function activeFromOffsets(sections: readonly { id: string; top: number }[], offset = 24): string | null {
  let cur: string | null = sections[0]?.id ?? null;
  for (const s of sections) if (s.top <= offset) cur = s.id;
  return cur;
}
