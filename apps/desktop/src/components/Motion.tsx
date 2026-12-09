import { useLayoutEffect, useRef } from "react";
import { countUp, formatCount, gsap, prefersReducedMotion, useGSAP, type CountFormat } from "../lib/motion.js";

/**
 * Number ticker. Writes the final value before first paint and tweens the digits when the value changes.
 * The text lives in a plain span, so accessibility is unaffected.
 */
export function CountUp({ value, format = "int", from, className, initial = true }: { value: number; format?: CountFormat; from?: number; className?: string; /** tick up from `from` (default 0) when first mounted */ initial?: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  const shown = useRef<number | null>(null);
  useGSAP(() => {
    const el = ref.current;
    if (!el) return;
    const start = shown.current ?? (initial ? from ?? 0 : value);
    shown.current = value;
    if (start === value) { el.textContent = formatCount(value, format); return; }
    countUp(el, value, { from: start, format, duration: Math.min(1.1, 0.4 + Math.abs(value - start) * 0.03) });
  }, { dependencies: [value, format], scope: ref });
  // No React-managed children: GSAP owns the text node (set before paint by the layout-time effect above).
  return <span ref={ref} className={className} />;
}

/**
 * A pill/indicator that glides to the active child of its parent (`activeSelector`).
 * Render it as the first child of a `position: relative` container; it is decorative (aria-hidden).
 * `axis="x"` slides + resizes horizontally (segmented controls), `axis="y"` vertically (nav list).
 */
export function Glide({ activeSelector = ".on, .active", axis = "x", className = "glide" }: { activeSelector?: string; axis?: "x" | "y"; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const placed = useRef(false);
  // No dependency array on purpose: re-measure after every parent render (cheap, one element).
  useLayoutEffect(() => {
    const pill = ref.current, host = pill?.parentElement;
    if (!pill || !host) return;
    host.dataset.glide = "1"; // CSS drops the active item's own background once the pill is in charge
    const active = host.querySelector<HTMLElement>(activeSelector);
    if (!active) { gsap.set(pill, { autoAlpha: 0 }); return; }
    const to = axis === "x" ? { x: active.offsetLeft, width: active.offsetWidth } : { y: active.offsetTop, height: active.offsetHeight };
    if (!placed.current || prefersReducedMotion()) { gsap.set(pill, { ...to, autoAlpha: 1 }); placed.current = true; return; }
    gsap.to(pill, { ...to, autoAlpha: 1, duration: 0.38, ease: "power3.out", overwrite: "auto" });
  });
  useLayoutEffect(() => {
    // Keep aligned when the container resizes (sidebar collapse, window resize).
    const pill = ref.current, host = pill?.parentElement;
    if (!pill || !host || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      const a = host.querySelector<HTMLElement>(activeSelector);
      if (a) gsap.set(pill, axis === "x" ? { x: a.offsetLeft, width: a.offsetWidth } : { y: a.offsetTop, height: a.offsetHeight });
    });
    ro.observe(host);
    return () => { ro.disconnect(); if (pill) gsap.killTweensOf(pill); };
  }, [activeSelector, axis]);
  // Always carry the base `glide` class (position:absolute): a custom className must add to it, never replace it,
  // otherwise the pill sits in the flex flow and pushes every row down.
  return <span ref={ref} className={`glide ${className} glide-${axis}`.replace(/s+/g, " ")} aria-hidden="true" />;
}
