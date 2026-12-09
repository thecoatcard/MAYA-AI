import { useEffect, useLayoutEffect, useRef, type KeyboardEvent } from "react";
import { Slot, useStatusItems, type StatusItem } from "../workbench/registry.js";
import { hiddenStatusItems } from "../lib/workbench/statusFit.js";

const FOCUSABLE = "button:not(:disabled), [role='button'], a[href]";

/** Footer. Items come from the workbench registry (`registerStatusItem`). Too narrow: the lowest priority items hide first. Roving tabindex across the visible controls. */
export function StatusBar({ mode }: { mode?: string }) {
  const left = useStatusItems("left"), right = useStatusItems("right");
  const row = useRef<HTMLDivElement>(null);
  const current = useRef<HTMLElement | null>(null);

  /** Hide what does not fit (measured with everything shown, before paint) and keep exactly one tab stop. */
  const settle = () => {
    const el = row.current;
    if (!el) return;
    const nodes = Array.from(el.querySelectorAll<HTMLElement>(":scope > .sb-item"));
    nodes.forEach((n) => n.removeAttribute("data-hidden"));
    const cs = getComputedStyle(el);
    const gap = parseFloat(cs.columnGap) || 0;
    const measured = nodes.map((n, index) => ({ id: n.dataset.sid ?? String(index), width: n.offsetWidth, priority: Number(n.dataset.prio ?? 50), index }));
    const empty = new Set(measured.filter((m) => m.width === 0).map((m) => m.id)); // items that render nothing take no space and no gap
    const items = measured.filter((m) => !empty.has(m.id));
    const hidden = hiddenStatusItems(items, el.clientWidth - gap, gap);
    nodes.forEach((n) => { const id = n.dataset.sid ?? ""; if (hidden.has(id) || empty.has(id)) n.setAttribute("data-hidden", ""); });
    // roving tabindex
    const ctl = Array.from(el.querySelectorAll<HTMLElement>(`.sb-item:not([data-hidden]) :is(${FOCUSABLE})`));
    const pick = current.current && ctl.includes(current.current) ? current.current : ctl[0];
    ctl.forEach((c) => c.setAttribute("tabindex", c === pick ? "0" : "-1"));
    current.current = pick ?? null;
  };

  useLayoutEffect(() => {
    const el = row.current;
    if (!el) return;
    settle();
    let raf = 0;
    const later = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(settle); };
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(later);
    ro?.observe(el);
    // item content changes (counts, labels, items appearing): childList / text only, so toggling `data-hidden` does not loop
    const mo = typeof MutationObserver === "undefined" ? null : new MutationObserver(later);
    mo?.observe(el, { childList: true, subtree: true, characterData: true });
    window.addEventListener("resize", later);
    return () => { cancelAnimationFrame(raf); ro?.disconnect(); mo?.disconnect(); window.removeEventListener("resize", later); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [left.length, right.length]);
  useEffect(() => { settle(); });

  const onFocus = (e: React.FocusEvent) => {
    const t = e.target as HTMLElement;
    if (!t.matches(FOCUSABLE)) return;
    current.current = t;
    row.current?.querySelectorAll<HTMLElement>(FOCUSABLE).forEach((c) => c.setAttribute("tabindex", c === t ? "0" : "-1"));
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
    const ctl = Array.from(row.current?.querySelectorAll<HTMLElement>(`.sb-item:not([data-hidden]) :is(${FOCUSABLE})`) ?? []);
    if (!ctl.length) return;
    const i = ctl.indexOf(document.activeElement as HTMLElement);
    const to = e.key === "Home" ? 0 : e.key === "End" ? ctl.length - 1 : (i + (e.key === "ArrowRight" ? 1 : -1) + ctl.length) % ctl.length;
    e.preventDefault();
    ctl[to]!.focus();
  };

  const wrap = (i: StatusItem) => <div key={i.id} className="sb-item" data-sid={i.id} data-prio={i.priority ?? 50}><Slot render={i.render} /></div>;
  return (
    <footer className="status-bar" data-pane="status-bar" data-mode={mode} tabIndex={-1}>
      <div ref={row} className="sb-row" role="toolbar" aria-label="Status bar" aria-orientation="horizontal" onKeyDown={onKey} onFocus={onFocus}>
        {left.map(wrap)}
        <span className="grow" aria-hidden="true" />
        {right.map(wrap)}
      </div>
    </footer>
  );
}
