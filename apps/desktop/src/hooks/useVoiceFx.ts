import type { RefObject } from "react";
import { subscribeLevels } from "../audio/levels.js";
import { gsap, prefersReducedMotion, smoothLevel, useGSAP } from "../lib/motion.js";
import { useMotionPref } from "./useMotion.js";

/**
 * Drives voice visuals straight from the audio level bus with gsap.quickTo (no React re-renders):
 *   [data-vfx=orb]    scale follows the level      [data-vfx=glow]   opacity/scale follow the level
 *   [data-vfx=bar]    scaleY follows level * a per-bar phase        [data-vfx=ripple]  rings while the assistant speaks
 */
export function useVoiceFx(root: RefObject<HTMLElement | null>, enabled: boolean) {
  const pref = useMotionPref();
  useGSAP(() => {
    const el = root.current;
    if (!el || !enabled) return;
    const all = (s: string) => Array.from(el.querySelectorAll<HTMLElement>(`[data-vfx=${s}]`));
    const orbs = all("orb"), glows = all("glow"), bars = all("bar"), ripples = all("ripple");
    if (prefersReducedMotion()) {
      // Reduced/Off: no continuous motion. Bars rest at a mid height so the voice state is still legible.
      gsap.set(bars, { scaleY: 2 });
      return;
    }
    // quickTo cannot reset the `scale` shorthand, so uniform scale is a scaleX/scaleY pair.
    const uniform = (e: HTMLElement, d: number, ease?: string) => { const x = gsap.quickTo(e, "scaleX", { duration: d, ease }), y = gsap.quickTo(e, "scaleY", { duration: d, ease }); return (v: number) => { x(v); y(v); }; };
    const orbTo = orbs.map((o) => uniform(o, 0.14, "power2.out"));
    const glowO = glows.map((g) => gsap.quickTo(g, "opacity", { duration: 0.18 }));
    const glowS = glows.map((g) => uniform(g, 0.18));
    const barTo = bars.map((b) => gsap.quickTo(b, "scaleY", { duration: 0.09, ease: "power1.out" }));
    gsap.set(glows, { opacity: 0 });
    gsap.set(bars, { scaleY: 1 });

    const rip = ripples.length
      ? gsap.timeline({ paused: true, repeat: -1 }).fromTo(ripples, { scale: 1, opacity: 0.5 }, { scale: 1.9, opacity: 0, duration: 1.5, stagger: 0.5, ease: "power1.out" })
      : null;
    if (ripples.length) gsap.set(ripples, { opacity: 0 });

    let mic = 0, play = 0, speaking = false, quietSince = 0;
    const apply = () => {
      const level = Math.max(mic, play);
      orbTo.forEach((f) => f(1 + level * 0.22));
      glowO.forEach((f) => f(level * 0.9));
      glowS.forEach((f) => f(1 + level * 0.5));
      const t = performance.now() * 0.009;
      barTo.forEach((f, i) => f(1 + level * (0.45 + 0.55 * Math.abs(Math.sin(i * 1.7 + t))) * 3.2));
      if (rip) {
        const now = performance.now();
        if (play > 0.1) { quietSince = 0; if (!speaking) { speaking = true; rip.play(); } }
        else if (speaking) {
          quietSince ||= now;
          if (now - quietSince > 500) { speaking = false; rip.pause(); gsap.to(ripples, { opacity: 0, duration: 0.2, overwrite: true }); }
        }
      }
    };
    const off = subscribeLevels((src, l) => {
      if (src === "mic") mic = smoothLevel(mic, l); else play = smoothLevel(play, l);
      apply();
    });
    return () => { off(); rip?.kill(); };
  }, { scope: root, dependencies: [enabled, pref], revertOnUpdate: true });
}
