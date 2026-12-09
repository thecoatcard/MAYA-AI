import { cloneElement, createContext, forwardRef, useCallback, useContext, useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type KeyboardEvent, type MouseEvent, type ReactElement, type ReactNode, type Ref } from "react";
import { CheckIcon } from "../components/Icons.js";
import { cx, mergeRefs } from "./cx.js";
import { tabbablesIn, useAnchoredPosition, useControllable, useDismiss, useTypeahead } from "./hooks/index.js";
import { KbdCombo } from "./Kbd.js";
import { Portal } from "./Portal.js";
import type { Align, Side } from "./position.js";
import { rovingIndex } from "./hooks/logic.js";

/* ------------------------------------------------------------------ shared overlay controller */

type OpenedBy = "keyboard" | "pointer";
interface Overlay { open: boolean; setOpen: (o: boolean, returnFocus?: boolean) => void; trigger: React.RefObject<HTMLElement | null>; content: React.RefObject<HTMLDivElement | null>; openedBy: React.RefObject<OpenedBy>; id: string }

function useOverlay(controlled: boolean | undefined, defaultOpen: boolean | undefined, onOpenChange: ((o: boolean) => void) | undefined, side: Side, align: Align, matchWidth?: boolean): Overlay {
  const [open, setRaw] = useControllable<boolean>(controlled, !!defaultOpen, onOpenChange);
  const trigger = useRef<HTMLElement | null>(null);
  const content = useRef<HTMLDivElement | null>(null);
  const openedBy = useRef<OpenedBy>("pointer");
  const id = useId();
  const setOpen = useCallback((o: boolean, returnFocus = false) => {
    setRaw(o);
    if (!o && returnFocus) queueMicrotask(() => trigger.current?.focus({ preventScroll: true }));
  }, [setRaw]);
  useAnchoredPosition(trigger, content, open, { side, align, offset: 4, matchWidth });
  useDismiss(open, [content, trigger], (reason) => setOpen(false, reason === "escape"));
  return { open, setOpen, trigger, content, openedBy, id };
}

/** Clone the trigger element with ref, aria and open handlers. */
function bindTrigger(el: ReactElement<Record<string, unknown>>, o: Overlay, haspopup: "menu" | "dialog", extra?: (e: KeyboardEvent) => void) {
  const p = el.props as { onClick?: (e: MouseEvent) => void; onKeyDown?: (e: KeyboardEvent) => void; ref?: Ref<HTMLElement> };
  return cloneElement(el, {
    ref: mergeRefs(o.trigger, p.ref),
    "aria-haspopup": haspopup,
    "aria-expanded": o.open,
    "aria-controls": o.open ? o.id : undefined,
    "data-open": o.open ? "" : undefined,
    onClick: (e: MouseEvent) => { p.onClick?.(e); if (e.defaultPrevented) return; o.openedBy.current = e.detail === 0 ? "keyboard" : "pointer"; o.setOpen(!o.open); },
    onKeyDown: (e: KeyboardEvent) => { p.onKeyDown?.(e); if (!e.defaultPrevented) extra?.(e); },
  });
}

/* ------------------------------------------------------------------ Popover */

export interface PopoverProps {
  /** the trigger element (a Button or IconButton): receives ref, aria-expanded, aria-haspopup, aria-controls */
  trigger: ReactElement<Record<string, unknown>>;
  /** accessible name of the dialog */
  label: string;
  children: ReactNode | ((api: { close: () => void }) => ReactNode);
  open?: boolean; defaultOpen?: boolean; onOpenChange?: (open: boolean) => void;
  side?: Side; align?: Align;
  className?: string;
}
/**
 * Anchored non-menu content (mode picker, status details). `role=dialog`, flips and clamps inside the window, focus moves in on open,
 * Escape returns focus to the trigger, an outside press closes it. Traps nothing: Tab moves on and closes nothing by itself.
 */
export function Popover({ trigger, label, children, open, defaultOpen, onOpenChange, side = "bottom", align = "start", className }: PopoverProps) {
  const o = useOverlay(open, defaultOpen, onOpenChange, side, align);
  useEffect(() => {
    if (!o.open) return;
    const raf = requestAnimationFrame(() => { const c = o.content.current; if (c) (tabbablesIn(c)[0] ?? c).focus({ preventScroll: true }); });
    return () => cancelAnimationFrame(raf);
  }, [o.open, o.content]);
  return (
    <>
      {bindTrigger(trigger, o, "dialog")}
      {o.open && (
        <Portal>
          <div ref={o.content} id={o.id} role="dialog" aria-label={label} tabIndex={-1} className={cx("ui-popover", className)} style={{ boxShadow: "var(--shadow-2)" }}
            onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); o.setOpen(false, true); } }}>
            {typeof children === "function" ? children({ close: () => o.setOpen(false, true) }) : children}
          </div>
        </Portal>
      )}
    </>
  );
}

/* ------------------------------------------------------------------ Menu */

const MenuContext = createContext<{ close: (returnFocus?: boolean) => void } | null>(null);
const ITEM = '[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"]';

export interface MenuProps {
  trigger: ReactElement<Record<string, unknown>>;
  /** accessible name of the menu */
  label: string;
  children: ReactNode;
  open?: boolean; defaultOpen?: boolean; onOpenChange?: (open: boolean) => void;
  side?: Side; align?: Align;
  className?: string;
}
/**
 * Dropdown menu. Trigger: click, Enter, Space or ArrowDown opens (ArrowUp opens on the last item). Focus moves to the first item for keyboard
 * opens, to the menu for pointer opens. ArrowUp/Down, Home, End and type-ahead move; Enter/Space activate; Escape and Tab close and return focus.
 */
export function Menu({ trigger, label, children, open, defaultOpen, onOpenChange, side = "bottom", align = "start", className }: MenuProps) {
  const o = useOverlay(open, defaultOpen, onOpenChange, side, align);
  const items = useCallback(() => (o.content.current ? Array.from(o.content.current.querySelectorAll<HTMLElement>(ITEM)) : []), [o.content]);
  const [startAt, setStartAt] = useState<"first" | "last">("first");
  const getLabels = useCallback(() => {
    const list = items();
    return { labels: list.map((e) => e.textContent ?? ""), disabled: list.map((e) => e.getAttribute("aria-disabled") === "true"), current: list.indexOf(document.activeElement as HTMLElement) };
  }, [items]);
  const typeahead = useTypeahead(getLabels);

  useEffect(() => {
    if (!o.open) return;
    const raf = requestAnimationFrame(() => {
      const c = o.content.current; if (!c) return;
      if (o.openedBy.current === "pointer") { c.focus({ preventScroll: true }); return; }
      const list = items().filter((e) => e.getAttribute("aria-disabled") !== "true");
      (startAt === "last" ? list[list.length - 1] : list[0])?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [o.open, o.content, o.openedBy, items, startAt]);

  const onTriggerKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); o.openedBy.current = "keyboard"; setStartAt(e.key === "ArrowUp" ? "last" : "first"); o.setOpen(true); }
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); o.setOpen(false, true); return; }
    if (e.key === "Tab") { e.preventDefault(); o.setOpen(false, true); return; }
    const list = items();
    const { disabled, current } = getLabels();
    const next = rovingIndex({ count: list.length, current, key: e.key, orientation: "vertical", loop: true, disabled });
    if (next !== null) { e.preventDefault(); list[next]?.focus({ preventScroll: true }); return; }
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) { const hit = typeahead(e.key); if (hit >= 0) { e.preventDefault(); list[hit]?.focus({ preventScroll: true }); } }
  };
  return (
    <>
      {bindTrigger(trigger, o, "menu", onTriggerKey)}
      {o.open && (
        <Portal>
          <div ref={o.content} id={o.id} role="menu" aria-label={label} tabIndex={-1} className={cx("ui-menu", className)} style={{ boxShadow: "var(--shadow-2)" }} onKeyDown={onKey}>
            <MenuContext.Provider value={{ close: (r = true) => o.setOpen(false, r) }}>{children}</MenuContext.Provider>
          </div>
        </Portal>
      )}
    </>
  );
}

export interface MenuItemProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "role" | "onSelect" | "disabled"> {
  /** 14 px icon */
  icon?: ReactNode;
  /** shortcut keys, one string per key */
  shortcut?: string[];
  danger?: boolean;
  disabled?: boolean;
  /** "menuitem" (default), "menuitemcheckbox" or "menuitemradio"; the last two use `checked` */
  role?: "menuitem" | "menuitemcheckbox" | "menuitemradio";
  checked?: boolean;
  onSelect?: () => void;
  /** keep the menu open after selecting (checkbox items) */
  keepOpen?: boolean;
}
export const MenuItem = forwardRef<HTMLButtonElement, MenuItemProps>(function MenuItem({ icon, shortcut, danger, disabled, role = "menuitem", checked, onSelect, keepOpen, className, children, onClick, ...rest }, ref) {
  const ctx = useContext(MenuContext);
  const check = role !== "menuitem";
  return (
    <button ref={ref} type="button" {...rest} role={role} aria-checked={check ? !!checked : undefined} aria-disabled={disabled ? true : undefined} tabIndex={-1}
      className={cx("ui-menu__item", danger && "is-danger", disabled && "is-disabled", checked && "is-checked", className)}
      onPointerMove={(e) => { if (!disabled && document.activeElement !== e.currentTarget) e.currentTarget.focus({ preventScroll: true }); }}
      onClick={(e) => { onClick?.(e); if (disabled || e.defaultPrevented) return; onSelect?.(); if (!keepOpen) ctx?.close(true); }}>
      <span className="ui-menu__icon" aria-hidden="true">{check ? (checked ? <CheckIcon size={14} /> : null) : icon}</span>
      <span className="ui-menu__label">{children}</span>
      {shortcut && shortcut.length > 0 && <span className="ui-menu__keys"><KbdCombo keys={shortcut} /></span>}
    </button>
  );
});
export function MenuSeparator() { return <div role="separator" className="ui-menu__sep" />; }
export function MenuLabel({ children }: { children: ReactNode }) { return <div role="presentation" className="ui-menu__section">{children}</div>; }
