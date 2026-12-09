/** F6 pane cycling (pure). `order` = all panes in tab order, `visible` = those currently shown. */
export function nextPane<T extends string>(order: readonly T[], visible: ReadonlySet<T> | readonly T[], current: T | null, dir: 1 | -1): T | null {
  const vis = new Set<T>(visible);
  const list = order.filter((p) => vis.has(p));
  if (!list.length) return null;
  const at = current ? list.indexOf(current) : -1;
  if (at < 0) return dir === 1 ? list[0]! : list[list.length - 1]!;
  return list[(at + dir + list.length) % list.length]!;
}
