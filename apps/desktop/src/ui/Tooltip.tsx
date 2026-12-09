import { cloneElement, useCallback, useEffect, useId, useRef, useState, type ReactElement, type ReactNode, type Ref } from "react";
import { cx, mergeRefs } from "./cx.js";
import { useAnchoredPosition } from "./hooks/index.js";
import { Kbd } from "./Kbd.js";
import { Portal } from "./Portal.js";
import { joinIds, parseCssTime, tooltipDelay } from "./state.js";
import type { Side } from "./position.js";

let lastClose = -Infinity; // shared: a tooltip opening right after another one closed has no delay
const hoverDelayMs = () => (typeof document === "undefined" ? 400 : parseCssTime(getComputedStyle(document.documentElement).getPropertyValue("--tooltip-delay"), 400));
const CLOSE_GRACE_MS = 100; // pointer may travel from trigger to tooltip (WCAG 1.4.13: hoverable)

export interface TooltipProps {
  /** tooltip text */
  label: ReactNode;
  /** optional shortcut keys, one string per key: ["Ctrl", "B"] */
  shortcut?: string[];
  side?: Side;
  /** the single trigger element; it receives ref, aria-describedby and hover/focus handlers */
  children: ReactElement<Record<string, unknown>>;
  /** do not show (for example when the label duplicates visible text) */
  disabled?: boolean;
}

/**
 * Description tooltip for icon controls. Opens on hover (delay token) and keyboard focus (150 ms), closes on leave, blur, Escape, scroll and
 * press, stays open while hovered. `role=tooltip` + `aria-describedby`. Never carries interactive content. Touch input never opens it.
 */
export function Tooltip({ label, shortcut, side = "top", children, disabled }: TooltipProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLElement | null>(null);
  const tip = useRef<HTMLDivElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clear = () => { if (timer.current) clearTimeout(timer.current); timer.current = undefined; };
  const show = useCallback((kind: "hover" | "focus") => {
    clear();
    const wait = tooltipDelay(kind, Date.now() - lastClose, hoverDelayMs());
    if (wait === 0) setOpen(true); else timer.current = setTimeout(() => setOpen(true), wait);
  }, []);
  const hide = useCallback((now = false) => {
    clear();
    const done = () => { setOpen((o) => { if (o) lastClose = Date.now(); return false; }); };
    if (now) done(); else timer.current = setTimeout(done, CLOSE_GRACE_MS);
  }, []);
  useEffect(() => clear, []);
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") hide(true); };
    const away = () => hide(true);
    document.addEventListener("keydown", key);
    window.addEventListener("scroll", away, true);
    document.addEventListener("pointerdown", away, true);
    return () => { document.removeEventListener("keydown", key); window.removeEventListener("scroll", away, true); document.removeEventListener("pointerdown", away, true); };
  }, [open, hide]);
  useAnchoredPosition(anchor, tip, open, { side, align: "center", offset: 6 }, [label]);

  if (disabled || !label) return children;
  const p = children.props as Record<string, unknown> & { onPointerEnter?: (e: React.PointerEvent) => void; onPointerLeave?: (e: React.PointerEvent) => void; onFocus?: (e: React.FocusEvent) => void; onBlur?: (e: React.FocusEvent) => void; ref?: Ref<HTMLElement> };
  const trigger = cloneElement(children, {
    ref: mergeRefs(anchor, p.ref),
    "aria-describedby": joinIds(p["aria-describedby"] as string | undefined, open && id),
    onPointerEnter: (e: React.PointerEvent) => { p.onPointerEnter?.(e); if (e.pointerType !== "touch") show("hover"); },
    onPointerLeave: (e: React.PointerEvent) => { p.onPointerLeave?.(e); hide(); },
    onFocus: (e: React.FocusEvent) => { p.onFocus?.(e); if ((e.target as HTMLElement).matches(":focus-visible")) show("focus"); },
    onBlur: (e: React.FocusEvent) => { p.onBlur?.(e); hide(true); },
  });
  return (
    <>
      {trigger}
      {open && (
        <Portal>
          <div ref={tip} id={id} role="tooltip" className={cx("ui-tooltip")} onPointerEnter={clear} onPointerLeave={() => hide()} style={{ boxShadow: "var(--shadow-2)" }}>
            <span>{label}</span>
            {shortcut && shortcut.length > 0 && <span className="ui-tooltip__keys">{shortcut.map((k) => <Kbd key={k}>{k}</Kbd>)}</span>}
          </div>
        </Portal>
      )}
    </>
  );
}
