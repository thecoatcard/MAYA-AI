import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";

/**
 * Keeps a view mounted while it is not the active editor: drafts, popup state and React state survive. The pane is `display: none`
 * (so it costs no layout / paint and its CSS animations stop), `inert` and `aria-hidden` (no focus, no screen reader access).
 * `display: none` throws scroll offsets away in Chromium, so scroll positions of everything scrollable inside are recorded while
 * active and restored on show; the last focused element gets focus back.
 */
export function KeepMounted({ active, className, children }: { active: boolean; className?: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const scrolls = useRef(new Map<Element, number>());
  const lastFocus = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const el = box.current; if (!el) return;
    const onScroll = (e: Event) => { if (activeRef.current && e.target instanceof Element) scrolls.current.set(e.target, (e.target as Element).scrollTop); };
    const onFocus = (e: FocusEvent) => { if (activeRef.current && e.target instanceof HTMLElement) lastFocus.current = e.target; };
    el.addEventListener("scroll", onScroll, true);
    el.addEventListener("focusin", onFocus);
    return () => { el.removeEventListener("scroll", onScroll, true); el.removeEventListener("focusin", onFocus); };
  }, []);

  const was = useRef(active);
  useLayoutEffect(() => {
    if (active && !was.current) {
      for (const [el, top] of scrolls.current) {
        if (!el.isConnected) { scrolls.current.delete(el); continue; }
        if (el.scrollTop !== top) el.scrollTop = top;
      }
      const f = lastFocus.current;
      if (f?.isConnected) requestAnimationFrame(() => { if (activeRef.current && f.isConnected) f.focus({ preventScroll: true }); });
    }
    was.current = active;
  }, [active]);

  return <div ref={box} className={className} hidden={!active} inert={!active} aria-hidden={!active} data-keep-mounted={active ? "active" : "hidden"}>{children}</div>;
}
