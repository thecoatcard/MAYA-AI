import { useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { collapse, expand, fadeUp, getMotionPref, gsap, popIn, prefersReducedMotion, subscribeMotion, useGSAP, type MotionPref } from "../lib/motion.js";

export function useMotionPref(): MotionPref {
  return useSyncExternalStore(subscribeMotion, getMotionPref, () => "full");
}

type EnterKind = "fadeUp" | "popIn" | "userBubble" | "slideIn" | "spring";

/**
 * One-shot entrance for an element that mounts after the app has settled. Visuals only: the element is
 * interactive and in layout immediately. Idempotent under StrictMode (the context reverts, the second run replays).
 */
export function useEnter(ref: RefObject<HTMLElement | null>, kind: EnterKind, enabled = true) {
  useGSAP(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    if (kind === "userBubble") popIn(el, { x: 28, scale: 0.94, origin: "100% 100%", duration: 0.42 });
    else if (kind === "slideIn") fadeUp(el, { y: -10, duration: 0.35 });
    else if (kind === "spring") popIn(el, { scale: 0.95, duration: 0.5 });
    else if (kind === "popIn") popIn(el);
    else fadeUp(el, { y: 12, duration: 0.4 });
  }, { scope: ref, dependencies: [enabled] });
}

/** One brief highlight when a card needs input; the visible border and text remain without animation. */
export function useAttention(ref: RefObject<HTMLElement | null>, active: boolean) {
  const pref = useMotionPref();
  useGSAP(() => {
    const el = ref.current;
    if (!el || !active || prefersReducedMotion()) return;
    gsap.fromTo(el, { "--attn": 0 }, { "--attn": 1, duration: 0.24, ease: "sine.inOut", yoyo: true, repeat: 1, clearProps: "--attn" });
  }, { scope: ref, dependencies: [active, pref], revertOnUpdate: true });
}

/**
 * Presence for conditional UI: `mounted` stays true while the exit tween runs. Enter/exit are visual only.
 * Compares against the previous value (not "first run") so StrictMode double-invocation never replays an entrance.
 */
function usePresenceState(show: boolean) {
  const [seen, setSeen] = useState(show);
  const [exiting, setExiting] = useState(false);
  // Derived during render so the element is still mounted when the layout effect starts the exit tween.
  if (seen !== show) { setSeen(show); setExiting(!show && getMotionPref() !== "off" && !prefersReducedMotion()); }
  return { exiting, setExiting, mounted: show || exiting };
}

export function usePresence<T extends HTMLElement>(show: boolean) {
  const ref = useRef<T>(null);
  const { setExiting, mounted } = usePresenceState(show);
  const prev = useRef(show);
  useLayoutEffect(() => {
    if (prev.current === show) return;
    prev.current = show;
    const el = ref.current;
    if (!el) return;
    gsap.killTweensOf(el);
    if (show) { popIn(el, { scale: 0.9, y: 10 }); return; }
    gsap.to(el, { autoAlpha: 0, scale: 0.92, y: 8, duration: 0.2, ease: "power2.in", onComplete: () => setExiting(false) });
  }, [show, setExiting]);
  useLayoutEffect(() => () => { if (ref.current) gsap.killTweensOf(ref.current); }, []);
  return { ref, mounted };
}

/** Height collapse presence: children stay mounted until the collapse tween finishes. */
export function useCollapse<T extends HTMLElement>(open: boolean) {
  const ref = useRef<T>(null);
  const { setExiting, mounted } = usePresenceState(open);
  const prev = useRef(open);
  useLayoutEffect(() => {
    if (prev.current === open) return;
    prev.current = open;
    const el = ref.current;
    if (!el) return;
    gsap.killTweensOf(el);
    if (open) { expand(el); return; }
    collapse(el, () => setExiting(false));
  }, [open, setExiting]);
  useLayoutEffect(() => () => { if (ref.current) gsap.killTweensOf(ref.current); }, []);
  return { ref, mounted };
}
