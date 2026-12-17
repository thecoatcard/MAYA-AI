import { useCallback, useEffect, useRef, useState, type KeyboardEvent as RKeyboardEvent, type ReactNode } from "react";
import { placeMenu } from "../lib/sidebar/menuPosition.js";
import { tabbablesIn, useIsoLayoutEffect } from "../ui/hooks/index.js";
import { MenuItem, MenuSeparator as UiMenuSeparator } from "../ui/Overlay.js";
import { Portal } from "../ui/Portal.js";
import { lastModality, pickFocus, useExclusiveOverlay, useMenuKeys } from "./Popover.js";

/**
 * Reusable context menu: the Stage 2 `ui-menu` surface and `MenuItem`, opened at the pointer (or the focused row for the menu key).
 * Clamps / flips inside the viewport, focus moves in after the entrance frame (first item for keyboard opens, the menu for pointer opens),
 * Escape restores focus; Tab moves from the opener in the requested direction, an outside press / window blur / resize / scroll behind it closes, opening another menu closes it.
 *
 *   const menu = useContextMenu();
 *   <li onContextMenu={(e) => menu.openFromEvent(e, [{ id: "open", label: "Open", onSelect }, { separator: true, id: "s" }, ...])}>
 *   {menu.element}
 */
export interface MenuAction { id: string; label: string; icon?: ReactNode; shortcut?: string; danger?: boolean; disabled?: boolean; onSelect: () => void; separator?: false }
export interface MenuSeparator { id: string; separator: true }
export type MenuEntry = MenuAction | MenuSeparator;
export interface ContextMenuState { x: number; y: number; items: MenuEntry[]; returnFocus: HTMLElement | null; keyboard: boolean }

/** "Ctrl+Shift+N" -> ["Ctrl", "Shift", "N"] (one Kbd per key). A bare word such as "current" stays one key. */
export const shortcutKeys = (s: string): string[] => s.split("+").map((k) => k.trim()).filter(Boolean);

export function ContextMenu({ state, onClose, label = "Context menu" }: { state: ContextMenuState | null; onClose: () => void; label?: string }) {
  return state ? <Body state={state} onClose={onClose} label={label} /> : null;
}

/** The menu is portalled, so the browser's next DOM element is not necessarily next to the trigger. */
export function contextMenuTabTarget(opener: HTMLElement, root: HTMLElement, candidates: readonly HTMLElement[], backwards: boolean) {
  const nearby = candidates.filter((item) => !root.contains(item));
  const index = nearby.indexOf(opener);
  if (index >= 0) return nearby[index + (backwards ? -1 : 1)];
  const order = backwards ? [...nearby].reverse() : nearby;
  return order.find((item) => !!(opener.compareDocumentPosition(item) & (backwards ? 2 : 4)));
}

function Body({ state, onClose, label }: { state: ContextMenuState; onClose: () => void; label: string }) {
  const box = useRef<HTMLDivElement | null>(null);
  const menuKeys = useMenuKeys();
  const stateRef = useRef(state); stateRef.current = state;

  const close = useCallback((restore = true) => {
    const back = stateRef.current.returnFocus;
    onClose();
    if (restore && back) requestAnimationFrame(() => { const a = document.activeElement; if (back.isConnected && (!a || a === document.body || box.current?.contains(a))) back.focus({ preventScroll: true }); });
  }, [onClose]);
  useExclusiveOverlay(true, () => close(false));

  // Place before paint (flip / clamp inside the window), then focus after the entrance frame.
  useIsoLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.maxHeight = `${Math.max(120, window.innerHeight - 16)}px`;
    const p = placeMenu({ x: state.x, y: state.y }, { w: el.offsetWidth, h: el.offsetHeight }, { w: window.innerWidth, h: window.innerHeight });
    el.style.left = `${p.left}px`; el.style.top = `${p.top}px`;
    el.dataset.side = p.flippedY ? "top" : "bottom";
  }, [state]);
  useEffect(() => {
    const raf = requestAnimationFrame(() => { const el = box.current; if (el) pickFocus(el, "menu", state.keyboard ? "keyboard" : "pointer").focus({ preventScroll: true }); });
    return () => cancelAnimationFrame(raf);
  }, [state]);

  // Dismiss on outside press, window blur, resize and scrolling of anything behind the menu; Escape even when focus left the menu.
  useEffect(() => {
    const down = (e: Event) => { if (!box.current?.contains(e.target as Node)) close(false); };
    const away = () => close(false);
    const key = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented) close(true); };
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("contextmenu", down, true);
    document.addEventListener("scroll", down, true);
    document.addEventListener("keydown", key);
    window.addEventListener("blur", away); window.addEventListener("resize", away);
    return () => {
      document.removeEventListener("pointerdown", down, true); document.removeEventListener("contextmenu", down, true); document.removeEventListener("scroll", down, true);
      document.removeEventListener("keydown", key);
      window.removeEventListener("blur", away); window.removeEventListener("resize", away);
    };
  }, [close]);

  const onKey = (e: RKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(true); return; }
    if (e.key === "Tab") {
      const opener = stateRef.current.returnFocus;
      const menu = box.current;
      if (!opener?.isConnected || !menu) { close(false); return; }
      const next = contextMenuTabTarget(opener, menu, tabbablesIn(document.body), e.shiftKey);
      if (!next) {
        // At the real end of tab order, let the browser handle leaving the document.
        opener.focus({ preventScroll: true });
        close(false);
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      close(false);
      next.focus();
      return;
    }
    menuKeys(e);
  };

  return (
    <Portal>
      <div ref={box} className="ui-menu" role="menu" aria-label={label} tabIndex={-1} onKeyDown={onKey} onContextMenu={(e) => e.preventDefault()}
        style={{ left: state.x, top: state.y, boxShadow: "var(--shadow-2)" }}>
        {state.items.map((a) => a.separator
          ? <UiMenuSeparator key={a.id} />
          : (
            <MenuItem key={a.id} icon={a.icon} shortcut={a.shortcut ? shortcutKeys(a.shortcut) : undefined} danger={a.danger} disabled={a.disabled}
              onSelect={() => { close(true); a.onSelect(); }}>{a.label}</MenuItem>
          ))}
      </div>
    </Portal>
  );
}

/** State + helpers for a single context menu instance. `element` must be rendered once by the owner. */
export function useContextMenu(label?: string) {
  const [state, setState] = useState<ContextMenuState | null>(null);
  const close = useCallback(() => setState(null), []);
  const openAt = useCallback((x: number, y: number, items: MenuEntry[], keyboard = false) => {
    const a = document.activeElement;
    // a caller may pass keyboard=true for every open (status bar buttons); a pointer press still focuses the container, not an item
    setState({ x, y, items, keyboard: keyboard && lastModality() === "keyboard", returnFocus: a instanceof HTMLElement && a !== document.body ? a : null });
  }, []);
  /** Right click (or the keyboard menu key / Shift+F10, which also raise `contextmenu`). */
  const openFromEvent = useCallback((e: { clientX: number; clientY: number; preventDefault: () => void; stopPropagation?: () => void; currentTarget: EventTarget; nativeEvent?: MouseEvent }, items: MenuEntry[]) => {
    e.preventDefault(); e.stopPropagation?.();
    const kb = e.clientX === 0 && e.clientY === 0 && (e.nativeEvent?.detail ?? 0) === 0;
    if (kb && e.currentTarget instanceof HTMLElement) { const r = e.currentTarget.getBoundingClientRect(); openAt(r.left + 16, r.bottom - 4, items, true); }
    else openAt(e.clientX, e.clientY, items);
  }, [openAt]);
  return { state, open: state !== null, openAt, openFromEvent, close, element: <ContextMenu state={state} onClose={close} label={label} /> };
}
