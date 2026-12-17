import { useEffect, useRef, type KeyboardEvent, type PointerEvent } from "react";
import { reduceSashKey } from "../lib/layout/sashKeys.js";

export interface SashProps {
  /** "vertical" = a vertical bar (resizes width), "horizontal" = a horizontal bar (resizes height) */
  orientation: "vertical" | "horizontal";
  /** +1: the controlled pane sits before the sash (growing = pointer moves right/down); -1: after it */
  side: 1 | -1;
  label: string;
  /** current pane size in px */
  value: number; min: number; max: number;
  /** read at pointerdown: the size the drag starts from */
  getSize: () => number;
  onDragStart?: () => void;
  /** raw (unclamped) pane size under the pointer; called at most once per animation frame */
  onDrag: (raw: number) => void;
  /** `cancelled` = Escape / lost capture without release; raw is the last pointer size */
  onDragEnd: (raw: number, cancelled: boolean) => void;
  /** keyboard resize (already clamped) */
  onResize: (size: number) => void;
  onToggle: () => void;
  onReset: () => void;
  disabled?: boolean;
}

/**
 * A draggable, keyboard-operable separator. Pointer events with pointer capture; the parent applies sizes (via CSS variables in rAF),
 * so dragging never goes through React state.
 */
export function Sash(p: SashProps) {
  const el = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; start: number; startSize: number; raw: number; raf: number } | null>(null);
  const pr = useRef(p); pr.current = p;
  const vertical = p.orientation === "vertical";
  const pos = (e: { clientX: number; clientY: number }) => (vertical ? e.clientX : e.clientY);

  const finish = (cancelled: boolean) => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    if (d.raf) cancelAnimationFrame(d.raf);
    el.current?.removeAttribute("data-active");
    document.body.classList.remove("wb-dragging", "wb-dragging-x", "wb-dragging-y");
    pr.current.onDragEnd(cancelled ? d.startSize : d.raw, cancelled);
  };
  useEffect(() => () => { if (drag.current) finish(true); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (p.disabled && drag.current) finish(true); }, [p.disabled]); // eslint-disable-line react-hooks/exhaustive-deps

  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || p.disabled) return;
    e.preventDefault();
    const startSize = p.getSize();
    drag.current = { id: e.pointerId, start: pos(e), startSize, raw: startSize, raf: 0 };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* synthetic events */ }
    el.current?.setAttribute("data-active", "true");
    document.body.classList.add("wb-dragging", vertical ? "wb-dragging-x" : "wb-dragging-y");
    p.onDragStart?.();
    el.current?.focus({ preventScroll: true });
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.id || p.disabled) return;
    d.raw = d.startSize + p.side * (pos(e) - d.start);
    if (!d.raf) d.raf = requestAnimationFrame(() => { d.raf = 0; if (drag.current === d && !pr.current.disabled) pr.current.onDrag(d.raw); });
  };
  const up = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.id) return;
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* already released */ }
    finish(!!p.disabled);
  };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" && drag.current) { e.preventDefault(); finish(true); return; }
    if (p.disabled) return;
    const a = reduceSashKey({ key: e.key, shiftKey: e.shiftKey, orientation: p.orientation, size: p.value, min: p.min, max: p.max, side: p.side });
    if (!a) return;
    e.preventDefault();
    if (a.type === "resize") p.onResize(a.size); else p.onToggle();
  };

  return (
    <div ref={el} className={`sash sash-${vertical ? "v" : "h"}`} role="separator" tabIndex={p.disabled ? -1 : 0} aria-label={p.label}
      aria-orientation={p.orientation} aria-valuenow={Math.round(p.value)} aria-valuemin={Math.round(p.min)} aria-valuemax={Math.round(p.max)}
      aria-disabled={p.disabled || undefined} data-sash="" title="Drag to resize. Double-click to reset."
      onPointerDown={down} onPointerMove={move} onPointerUp={up} onLostPointerCapture={() => finish(true)} onKeyDown={key}
      onDoubleClick={() => { if (!p.disabled) p.onReset(); }} />
  );
}
