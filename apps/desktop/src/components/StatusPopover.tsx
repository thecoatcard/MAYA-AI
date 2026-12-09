import { useCallback, useEffect, useRef, type ReactNode, type RefObject } from "react";
import { cx } from "../ui/cx.js";
import { useAnchoredPosition, useDismiss } from "../ui/hooks/index.js";
import { Portal } from "../ui/Portal.js";
import { lastModality, pickFocus, useExclusiveOverlay } from "./Popover.js";

/**
 * A small popover anchored above a status bar button (portal, so the bar's overflow never clips it). `role=dialog`; focus moves in after the
 * entrance frame (first control, else the container), Escape closes and returns focus to the anchor, an outside press or a window resize closes,
 * and opening another menu or popover closes this one. API unchanged: { open, anchor, onClose, label, align, children }.
 */
export function StatusPopover({ open, anchor, onClose, label, align = "right", children }: { open: boolean; anchor: RefObject<HTMLElement | null>; onClose: () => void; label: string; align?: "left" | "right"; children: ReactNode }) {
  const box = useRef<HTMLDivElement | null>(null);
  const close = useRef(onClose); close.current = onClose; // callers pass inline arrows: keep the open effect keyed on `open` only
  const restore = useCallback(() => { const a = anchor.current; if (a?.isConnected) a.focus({ preventScroll: true }); }, [anchor]);
  useAnchoredPosition(anchor, box, open, { side: "top", align: align === "right" ? "end" : "start", offset: 6 }, [align]);
  useDismiss(open, [box, anchor], (reason) => { onClose(); if (reason === "escape") queueMicrotask(restore); });
  useExclusiveOverlay(open, onClose);
  useEffect(() => {
    if (!open) return;
    const raf = requestAnimationFrame(() => { const el = box.current; if (el) pickFocus(el, "dialog", lastModality()).focus({ preventScroll: true }); });
    const resize = () => close.current();
    window.addEventListener("resize", resize);
    return () => {
      cancelAnimationFrame(raf); window.removeEventListener("resize", resize);
      requestAnimationFrame(() => { const a = document.activeElement; if (!a || a === document.body) restore(); });
    };
  }, [open, restore]);
  if (!open) return null;
  return <Portal><div ref={box} role="dialog" aria-label={label} tabIndex={-1} className={cx("ui-popover", "ui-status-pop")} style={{ boxShadow: "var(--shadow-2)" }}>{children}</div></Portal>;
}
