/** Which status bar items to hide so the rest fit: lowest priority goes first. Pure, unit tested. */
export interface FitItem { id: string; width: number; /** higher = kept longer */ priority: number; /** original position, breaks ties (later items go first) */ index: number }

export function hiddenStatusItems(items: FitItem[], available: number, gap: number): Set<string> {
  const hidden = new Set<string>();
  const total = () => {
    const shown = items.filter((i) => !hidden.has(i.id));
    return shown.reduce((n, i) => n + i.width, 0) + Math.max(0, shown.length - 1) * gap;
  };
  const order = items.slice().sort((a, b) => a.priority - b.priority || b.index - a.index);
  for (const it of order) {
    if (total() <= available) break;
    if (items.length - hidden.size <= 1) break; // never hide the last one
    hidden.add(it.id);
  }
  return hidden;
}
