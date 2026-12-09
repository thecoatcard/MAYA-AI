import { useCallback, useEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import { cx } from "../ui/cx.js";
import { rovingIndex, tabbablesIn, typeaheadBuffer, typeaheadMatch, useDismiss, useAnchoredPosition, useIsoLayoutEffect, type TypeaheadState } from "../ui/hooks/index.js";
import { Portal } from "../ui/Portal.js";

/* ------------------------------------------------------------------ shared overlay helpers (Popover, ContextMenu, StatusPopover) */

/** How the last interaction happened: keyboard opens focus the first item, pointer opens focus the container (UI-009). */
export type Modality = "keyboard" | "pointer";
let modality: Modality = "pointer";
if (typeof document !== "undefined") {
  document.addEventListener("keydown", () => { modality = "keyboard"; }, true);
  document.addEventListener("pointerdown", () => { modality = "pointer"; }, true);
}
export const lastModality = (): Modality => modality;

/** Only one transient overlay (menu, popover) is open at a time: opening one closes the others. Pure registry, unit tested. */
export function createExclusive() {
  const open = new Map<symbol, () => void>();
  return {
    /** register `close` as the open overlay; closes every other one. Returns the unregister function. */
    claim(close: () => void): () => void {
      const id = Symbol("overlay");
      for (const [other, fn] of [...open]) if (other !== id) { open.delete(other); fn(); }
      open.set(id, close);
      return () => { open.delete(id); };
    },
    size: () => open.size,
  };
}
const exclusive = createExclusive();
export function useExclusiveOverlay(active: boolean, close: () => void) {
  const cb = useRef(close); cb.current = close;
  useEffect(() => (active ? exclusive.claim(() => cb.current()) : undefined), [active]);
}

export const MENU_ITEM = '[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"]';
export const menuItemsIn = (root: HTMLElement | null): HTMLElement[] => (root ? Array.from(root.querySelectorAll<HTMLElement>(MENU_ITEM)) : []);
const isDisabled = (el: HTMLElement) => el.getAttribute("aria-disabled") === "true" || (el as HTMLButtonElement).disabled === true;

/**
 * Which element gets focus when an overlay opens. Menus: first enabled item for a keyboard open, the container for a pointer open (so Escape works
 * without moving the pointer). Other content: an explicit `data-autofocus`, else the first tabbable, else the container.
 */
export function pickFocus(root: HTMLElement, kind: "menu" | "dialog", by: Modality): HTMLElement {
  if (root.contains(document.activeElement) && document.activeElement !== root) return document.activeElement as HTMLElement;
  if (kind === "menu") return (by === "keyboard" ? menuItemsIn(root).find((e) => !isDisabled(e)) : undefined) ?? root;
  return root.querySelector<HTMLElement>("[data-autofocus]") ?? tabbablesIn(root)[0] ?? root;
}

/** Keyboard handling of a role=menu container: arrows, Home/End, type-ahead. Returns true when the key was consumed. */
export function useMenuKeys() {
  const ta = useRef<TypeaheadState>({ buffer: "", at: 0 });
  return useCallback((e: KeyboardEvent<HTMLElement>): boolean => {
    const list = menuItemsIn(e.currentTarget);
    const disabled = list.map(isDisabled);
    const current = list.indexOf(document.activeElement as HTMLElement);
    const next = rovingIndex({ count: list.length, current, key: e.key, orientation: "vertical", loop: true, disabled });
    if (next !== null) { e.preventDefault(); list[next]?.focus({ preventScroll: true }); return true; }
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      ta.current = typeaheadBuffer(ta.current, e.key, Date.now());
      const hit = ta.current.buffer ? typeaheadMatch(list.map((x) => x.textContent ?? ""), disabled, current, ta.current.buffer) : -1;
      if (hit >= 0) { e.preventDefault(); list[hit]?.focus({ preventScroll: true }); return true; }
    }
    return false;
  }, []);
}

/* ------------------------------------------------------------------ Popover */

/**
 * Anchored dropdown (compat wrapper over the Stage 2 overlay hooks). The anchor is the parent element of this component.
 * Rendered in a portal at the document root with `position: fixed` (a zone with `overflow`/`contain` can never clip it), flips upward with the
 * `up` class, matches the anchor width with `wide`, stays inside the window and follows resize / scroll.
 * Behaviour (docs/DESIGN_SYSTEM.md 9.10): focus moves in after the entrance frame, Escape closes and returns focus to the trigger, an outside press
 * closes, opening another menu or popover closes this one. `role="menu"` also gets arrows, Home/End, type-ahead and Tab-to-close.
 */
export function Popover({ open, onClose, children, align = "left", className = "", role = "menu", label }: { open: boolean; onClose: () => void; children: ReactNode; align?: "left" | "right"; className?: string; role?: "menu" | "dialog"; label?: string }) {
  const marker = useRef<HTMLSpanElement>(null);
  const anchor = useRef<HTMLElement | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  const back = useRef<HTMLElement | null>(null);
  const up = /(^|\s)up(\s|$)/.test(className);
  const wide = /(^|\s)wide(\s|$)/.test(className);
  const menuKeys = useMenuKeys();

  useIsoLayoutEffect(() => { anchor.current = marker.current?.parentElement ?? null; });
  useIsoLayoutEffect(() => {
    if (!open) return;
    const a = document.activeElement as HTMLElement | null;
    back.current = a && a !== document.body ? a : anchor.current?.querySelector<HTMLElement>("button,[href],[tabindex]") ?? null;
  }, [open]);
  useAnchoredPosition(anchor, box, open, { side: up ? "top" : "bottom", align: align === "right" ? "end" : "start", offset: 6, matchWidth: wide }, [up, wide, align, className]);

  const restore = useCallback(() => { const t = back.current; if (t?.isConnected) t.focus({ preventScroll: true }); }, []);
  useDismiss(open, [box, anchor], (reason) => { onClose(); if (reason === "escape") queueMicrotask(restore); });
  useExclusiveOverlay(open, onClose);

  useEffect(() => {
    if (!open) return;
    const raf = requestAnimationFrame(() => { const el = box.current; if (el) pickFocus(el, role === "menu" ? "menu" : "dialog", lastModality()).focus({ preventScroll: true }); });
    return () => {
      cancelAnimationFrame(raf);
      // closed by an item click: the focused element is gone, put focus back on the trigger (never steal it from another control)
      requestAnimationFrame(() => { const a = document.activeElement; if (!a || a === document.body) restore(); });
    };
  }, [open, role, restore]);

  const onKeyDown = role === "menu"
    ? (e: KeyboardEvent<HTMLDivElement>) => {
      if (e.key === "Tab") { e.preventDefault(); onClose(); queueMicrotask(restore); return; }
      menuKeys(e);
    }
    : undefined;

  return (
    <>
      <span ref={marker} hidden />
      {open && (
        <Portal>
          <div ref={box} role={role} aria-label={label} tabIndex={-1} onKeyDown={onKeyDown} style={{ boxShadow: "var(--shadow-2)" }}
            className={cx(role === "menu" ? "ui-menu" : "ui-popover", "pop-compat", className)}>
            {children}
          </div>
        </Portal>
      )}
    </>
  );
}
