import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { computePosition, type Align, type Side } from "../position.js";
import { FOCUSABLE, createScrollLockCounter, isTabbable, rovingIndex, rovingTabStop, trapTarget, typeaheadBuffer, typeaheadMatch, type Orientation, type TypeaheadState } from "./logic.js";

export * from "./logic.js";

/** useLayoutEffect that does not warn during server rendering (tests render with react-dom/server). */
export const useIsoLayoutEffect = typeof document === "undefined" ? useEffect : useLayoutEffect;

/** Controlled or uncontrolled value in one hook. */
export function useControllable<T>(value: T | undefined, defaultValue: T, onChange?: (v: T) => void): [T, (v: T) => void] {
  const [inner, setInner] = useState(defaultValue);
  const controlled = value !== undefined;
  const set = useCallback((v: T) => { if (!controlled) setInner(v); onChange?.(v); }, [controlled, onChange]);
  return [controlled ? value : inner, set];
}

/** Current Motion setting from `data-motion` on <html> ("full" | "reduced" | "off"), live. Server and unknown = full. */
export type MotionMode = "full" | "reduced" | "off";
const readMotion = (): MotionMode => { const v = typeof document === "undefined" ? "" : document.documentElement.dataset.motion; return v === "reduced" || v === "off" ? v : "full"; };
function subscribeMotion(cb: () => void) {
  if (typeof MutationObserver === "undefined") return () => {};
  const mo = new MutationObserver(cb);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-motion"] });
  return () => mo.disconnect();
}
export const useMotionMode = (): MotionMode => useSyncExternalStore(subscribeMotion, readMotion, () => "full");

/** Visible, enabled, tabbable descendants in DOM order (aria-disabled controls stay focusable on purpose). */
export function tabbablesIn(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => isTabbable({
    tabIndex: el.tabIndex, disabled: (el as HTMLButtonElement).disabled, hidden: el.hidden, inert: !!el.closest("[inert]"),
    visible: !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length),
  }));
}

export interface FocusTrapOptions { /** focus this on activation; default first tabbable (or the container) */ initialFocus?: RefObject<HTMLElement | null>; returnFocus?: boolean }
/** Trap Tab inside `ref` while `active`, move focus in on activation and return it to the previously focused element on deactivation. */
export function useFocusTrap(ref: RefObject<HTMLElement | null>, active: boolean, opts: FocusTrapOptions = {}) {
  const { initialFocus, returnFocus = true } = opts;
  useEffect(() => {
    const root = ref.current;
    if (!active || !root) return;
    const prev = document.activeElement as HTMLElement | null;
    const target = initialFocus?.current ?? tabbablesIn(root)[0] ?? root;
    if (!root.hasAttribute("tabindex")) root.tabIndex = -1;
    target.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const list = tabbablesIn(root);
      const t = trapTarget(list.length, list.indexOf(document.activeElement as HTMLElement), e.shiftKey);
      if (t === null) return;
      e.preventDefault();
      (t === -1 ? root : list[t]!).focus();
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      if (returnFocus && prev && prev.isConnected) prev.focus({ preventScroll: true });
    };
    // initialFocus is a ref object: identity is stable
  }, [active, ref, initialFocus, returnFocus]);
}

export interface RovingOptions { orientation?: Orientation; loop?: boolean; /** selector of the items inside the container */ selector: string }
/** Roving tabindex keyboard handler for a container of items. Returns an onKeyDown for the container; items keep tabindex via `rovingTabStop`. */
export function useRovingKeys(opts: RovingOptions) {
  const { orientation, loop, selector } = opts;
  return useCallback((e: ReactKeyboardEvent<HTMLElement>) => {
    const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(selector));
    const current = items.indexOf(document.activeElement as HTMLElement);
    const disabled = items.map((el) => el.getAttribute("aria-disabled") === "true" || (el as HTMLButtonElement).disabled);
    const next = rovingIndex({ count: items.length, current, key: e.key, orientation, loop, disabled, rtl: getComputedStyle(e.currentTarget).direction === "rtl" });
    if (next === null) return;
    e.preventDefault();
    items[next]!.focus();
  }, [orientation, loop, selector]);
}
export { rovingTabStop };

/** Type-ahead for a list of labelled items: call `onKey(e.key)` and act on the returned index (or -1). */
export function useTypeahead(getLabels: () => { labels: string[]; disabled: boolean[]; current: number }) {
  const state = useRef<TypeaheadState>({ buffer: "", at: 0 });
  return useCallback((key: string): number => {
    state.current = typeaheadBuffer(state.current, key, Date.now());
    if (!state.current.buffer) return -1;
    const { labels, disabled, current } = getLabels();
    return typeaheadMatch(labels, disabled, current, state.current.buffer);
  }, [getLabels]);
}

/** Close on Escape and on a pointer press outside `refs` while `active`. */
export function useDismiss(active: boolean, refs: Array<RefObject<HTMLElement | null>>, onDismiss: (reason: "escape" | "outside") => void) {
  const cb = useRef(onDismiss); cb.current = onDismiss;
  const list = useRef(refs); list.current = refs;
  useEffect(() => {
    if (!active) return;
    const key = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented) { e.stopPropagation(); cb.current("escape"); } };
    const press = (e: PointerEvent) => { const t = e.target as Node | null; if (t && !list.current.some((r) => r.current?.contains(t))) cb.current("outside"); };
    document.addEventListener("keydown", key);
    document.addEventListener("pointerdown", press, true);
    return () => { document.removeEventListener("keydown", key); document.removeEventListener("pointerdown", press, true); };
  }, [active]);
}

const lock = createScrollLockCounter();
let savedOverflow = "";
/** Lock page scroll while `active` (reference counted so nested dialogs are safe). */
export function useScrollLock(active: boolean) {
  useEffect(() => {
    if (!active) return;
    if (lock.acquire()) { savedOverflow = document.body.style.overflow; document.body.style.overflow = "hidden"; }
    return () => { if (lock.release()) document.body.style.overflow = savedOverflow; };
  }, [active]);
}

/** Mark everything except `keep` (and its ancestors) inert while a modal is open. Restores the exact previous state. */
export function useInertOutside(active: boolean, keep: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const el = keep.current;
    if (!active || !el) return;
    const changed: HTMLElement[] = [];
    let node: HTMLElement | null = el;
    while (node && node !== document.body) {
      const parent: HTMLElement | null = node.parentElement;
      if (!parent) break;
      for (const sib of Array.from(parent.children)) if (sib !== node && sib instanceof HTMLElement && !sib.hasAttribute("inert") && sib.tagName !== "SCRIPT") { sib.setAttribute("inert", ""); changed.push(sib); }
      node = parent;
    }
    return () => { for (const s of changed) s.removeAttribute("inert"); };
  }, [active, keep]);
}

/** Position a fixed floating element next to an anchor; recomputes on scroll and resize. Returns nothing; writes left/top/maxHeight directly (no re-render). */
export function useAnchoredPosition(anchor: RefObject<HTMLElement | null>, floating: RefObject<HTMLElement | null>, active: boolean, opts: { side?: Side; align?: Align; offset?: number; matchWidth?: boolean }, deps: unknown[] = []) {
  const o = useRef(opts); o.current = opts;
  useIsoLayoutEffect(() => {
    const a = anchor.current, f = floating.current;
    if (!active || !a || !f) return;
    const run = () => {
      const r = a.getBoundingClientRect();
      if (o.current.matchWidth) f.style.minWidth = `${Math.round(r.width)}px`;
      f.style.maxHeight = "";
      const size = { width: f.offsetWidth, height: f.offsetHeight };
      const viewport = { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight };
      const res = computeFor(r, size, viewport, o.current);
      f.style.left = `${res.x}px`; f.style.top = `${res.y}px`;
      f.dataset.side = res.side;
      if (res.maxSize > 0 && size.height > res.maxSize + 1 && (res.side === "top" || res.side === "bottom")) { f.style.maxHeight = `${Math.floor(res.maxSize)}px`; }
    };
    run();
    window.addEventListener("resize", run);
    window.addEventListener("scroll", run, true);
    return () => { window.removeEventListener("resize", run); window.removeEventListener("scroll", run, true); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, anchor, floating, ...deps]);
}
function computeFor(r: DOMRect, size: { width: number; height: number }, viewport: { width: number; height: number }, o: { side?: Side; align?: Align; offset?: number }) {
  return computePosition({ anchor: { x: r.left, y: r.top, width: r.width, height: r.height }, floating: size, viewport, side: o.side, align: o.align, offset: o.offset });
}
