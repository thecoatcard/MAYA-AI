/**
 * Single home for GSAP: defaults, motion preference, lazy plugins and small reusable helpers.
 * Rules: animate transforms/opacity only (height only for collapse), never block input, never leave
 * tweens running after unmount (always use inside `useGSAP`/`gsap.context`), and respect the motion preference.
 */
import { gsap } from "gsap";
import { useGSAP } from "@gsap/react";
import { COUNT_FORMATS, MOTION_KEY, formatCount, isMotionPref, isReduced, resolveMotionPref, scaleDuration, type CountFormat, type MotionPref } from "./motionPref.js";

export { gsap, useGSAP, formatCount };
export type { MotionPref, CountFormat };
export { MOTION_OPTIONS, resolveMotionPref, smoothLevel, rmsToLevel } from "./motionPref.js";

gsap.registerPlugin(useGSAP);
gsap.defaults({ ease: "power3.out", duration: 0.35 });
gsap.config({ nullTargetWarn: false });

const hasDom = typeof document !== "undefined" && typeof window !== "undefined";
const osReduce = () => hasDom && typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

function readStored(): unknown {
  try { return localStorage.getItem(MOTION_KEY); } catch { return null; }
}

const stored = readStored();
let explicitChoice = isMotionPref(stored);
let pref: MotionPref = resolveMotionPref(stored, osReduce());
const listeners = new Set<() => void>();

function apply() {
  if (hasDom) document.documentElement.dataset.motion = pref;
}
apply();

export const getMotionPref = () => pref;
export const subscribeMotion = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
/** True when travelling motion must be replaced by an instant state or a short fade. */
export const prefersReducedMotion = () => isReduced(pref);
export const motionDuration = (base: number) => scaleDuration(base, pref);

export function setMotionPref(p: MotionPref, persist = true) {
  if (!isMotionPref(p)) return;
  if (persist) {
    explicitChoice = true;
    try { localStorage.setItem(MOTION_KEY, p); } catch { /* storage unavailable */ }
  }
  if (p === pref) return;
  pref = p; apply();
  if (isReduced(pref)) {
    clearThemeFade();
    // Finish finite UI transitions with their cleanup callbacks; remove repeating decorations.
    for (const animation of gsap.globalTimeline.getChildren(false, true, true)) {
      if (animation.repeat() < 0) animation.revert();
      else if (!animation.paused()) animation.totalProgress(1);
    }
  }
  listeners.forEach((l) => l());
}

if (hasDom) {
  // Follow the OS setting until the user makes an explicit choice in Settings.
  if (typeof matchMedia === "function") {
    const mq = matchMedia("(prefers-reduced-motion: reduce)");
    mq.addEventListener?.("change", () => { if (!explicitChoice) setMotionPref(resolveMotionPref(null, mq.matches), false); });
  }
  // Nothing animates while the window is hidden; resume exactly where it stopped.
  document.addEventListener("visibilitychange", () => { gsap.globalTimeline.paused(document.hidden); });
}

/** Run `full` when motion is Full, otherwise `reduced`. Reacts to OS changes via gsap.matchMedia and reverts on cleanup. */
export function withMotion(full: () => void | (() => void), reduced?: () => void | (() => void)): () => void {
  const mm = gsap.matchMedia();
  mm.add({ ok: "(prefers-reduced-motion: no-preference)", rm: "(prefers-reduced-motion: reduce)" }, () => (getMotionPref() === "full" ? full() : reduced?.()));
  return () => mm.revert();
}

/* ---------- Lazy plugins (kept out of the main chunk) ---------- */
type FlipPlugin = typeof import("gsap/Flip").Flip;
let flip: FlipPlugin | undefined;
let flipP: Promise<FlipPlugin> | undefined;
export const loadFlip = () => (flipP ??= import("gsap/Flip").then((m) => { gsap.registerPlugin(m.Flip); return (flip = m.Flip); }));
/** Undefined until loaded; callers then fall back to an instant change. */
export const getFlip = () => flip;
export function preloadPlugins(delay = 900) {
  if (!hasDom) return;
  const go = () => { void loadFlip().catch(() => {}); };
  const ric = (window as any).requestIdleCallback as ((cb: () => void, o?: { timeout: number }) => void) | undefined;
  setTimeout(() => (ric ? ric(go, { timeout: 2000 }) : go()), delay);
}

/* ---------- will-change only while tweening ---------- */
const arm = (t: gsap.TweenTarget) => gsap.set(t, { willChange: "transform, opacity" });
const disarm = (t: gsap.TweenTarget) => gsap.set(t, { willChange: "auto", clearProps: "willChange" });
const CLEAR = "x,y,scaleX,scaleY,rotation,opacity,visibility,willChange";

interface EnterOpts { delay?: number; duration?: number; stagger?: number; ease?: string; onComplete?: () => void }

function enter(targets: gsap.TweenTarget, from: gsap.TweenVars, o: EnterOpts = {}) {
  if (getMotionPref() === "off") { o.onComplete?.(); return undefined; }
  if (prefersReducedMotion()) {
    return gsap.fromTo(targets, { autoAlpha: 0 }, { autoAlpha: 1, duration: 0.15, delay: o.delay ?? 0, clearProps: CLEAR, onComplete: o.onComplete });
  }
  return gsap.from(targets, {
    ...from, autoAlpha: 0, duration: o.duration ?? 0.45, delay: o.delay ?? 0, stagger: o.stagger ?? 0, ease: o.ease ?? "power3.out",
    clearProps: CLEAR, onStart: () => arm(targets), onComplete: () => { disarm(targets); o.onComplete?.(); },
  });
}

export const fadeUp = (t: gsap.TweenTarget, o: EnterOpts & { y?: number } = {}) => enter(t, { y: o.y ?? 14 }, o);
export const popIn = (t: gsap.TweenTarget, o: EnterOpts & { scale?: number; x?: number; y?: number; origin?: string } = {}) =>
  enter(t, { scale: o.scale ?? 0.9, x: o.x ?? 0, y: o.y ?? 0, transformOrigin: o.origin ?? "50% 50%" }, { ease: "back.out(1.6)", duration: 0.4, ...o });
/** Reveal an element from height 0 to auto. Layout is animated here on purpose (single element, short). */
export function expand(el: HTMLElement, onDone?: () => void) {
  if (getMotionPref() === "off") { onDone?.(); return undefined; }
  if (prefersReducedMotion()) return gsap.fromTo(el, { autoAlpha: 0 }, { autoAlpha: 1, duration: 0.15, clearProps: CLEAR, onComplete: onDone });
  gsap.set(el, { overflow: "hidden" });
  return gsap.fromTo(el, { height: 0, autoAlpha: 0 }, { height: "auto", autoAlpha: 1, duration: 0.38, ease: "power3.out", clearProps: "height,overflow,opacity,visibility", onComplete: onDone });
}
export function collapse(el: HTMLElement, onDone: () => void) {
  if (getMotionPref() === "off") { onDone(); return undefined; }
  if (prefersReducedMotion()) return gsap.to(el, { autoAlpha: 0, duration: 0.12, onComplete: onDone });
  gsap.set(el, { overflow: "hidden" });
  return gsap.to(el, { height: 0, autoAlpha: 0, duration: 0.28, ease: "power3.inOut", onComplete: onDone });
}

const PRESS = ".btn, .icon-btn, .send, .chip, .act-btn, .rv-chip, .q-opt, .ab-item, .ws-btn, .voice-pill, .seg button, .mini, .session-main";
/** One delegated listener gives every button a scale .97 press; returns a cleanup. */
export function installPressFeedback(): () => void {
  let cur: HTMLElement | null = null;
  const release = () => {
    if (!cur) return;
    const el = cur; cur = null;
    if (prefersReducedMotion()) { gsap.killTweensOf(el, "scale"); gsap.set(el, { clearProps: "transform" }); return; }
    gsap.to(el, { scale: 1, duration: 0.18, ease: "power2.out", overwrite: "auto" });
  };
  const down = (e: PointerEvent) => {
    if (e.button !== 0 || prefersReducedMotion()) return;
    const el = (e.target as Element | null)?.closest?.<HTMLElement>(PRESS);
    if (!el || (el as HTMLButtonElement).disabled) return;
    cur = el; gsap.to(el, { scale: 0.97, duration: 0.1, overwrite: "auto" });
  };
  const stopOnQuietMode = subscribeMotion(() => { if (prefersReducedMotion()) release(); });
  window.addEventListener("pointerdown", down, true);
  window.addEventListener("pointerup", release, true);
  window.addEventListener("pointercancel", release, true);
  window.addEventListener("blur", release);
  return () => {
    stopOnQuietMode();
    window.removeEventListener("pointerdown", down, true); window.removeEventListener("pointerup", release, true);
    window.removeEventListener("pointercancel", release, true); window.removeEventListener("blur", release);
    if (cur) gsap.killTweensOf(cur, "scale");
  };
}

/** Tick a number up (or down) inside `el` without React re-renders. */
export function countUp(el: HTMLElement, to: number, o: { from?: number; duration?: number; format?: CountFormat } = {}) {
  const fmt = o.format && COUNT_FORMATS.includes(o.format) ? o.format : "int";
  const set = (v: number) => { el.textContent = formatCount(v, fmt); };
  if (prefersReducedMotion() || !Number.isFinite(to)) { set(to); return undefined; }
  const obj = { v: o.from ?? 0 };
  set(obj.v);
  return gsap.to(obj, { v: to, duration: o.duration ?? 0.8, ease: "power2.out", onUpdate: () => set(obj.v), onComplete: () => set(to) });
}

/**
 * Outgoing page transition without delaying navigation: a non-interactive snapshot of the old view
 * fades and slides away on top while the new view mounts underneath.
 */
export function ghostOut(host: HTMLElement, from: HTMLElement) {
  if (prefersReducedMotion() && getMotionPref() === "off") return;
  const hr = host.getBoundingClientRect(), r = from.getBoundingClientRect();
  if (!r.width || !r.height) return;
  const ghost = from.cloneNode(true) as HTMLElement;
  ghost.removeAttribute("id");
  ghost.querySelectorAll("[id]").forEach((n) => n.removeAttribute("id"));
  ghost.setAttribute("aria-hidden", "true"); ghost.setAttribute("inert", ""); ghost.classList.add("ghost-page");
  Object.assign(ghost.style, { position: "absolute", left: `${r.left - hr.left}px`, top: `${r.top - hr.top}px`, width: `${r.width}px`, height: `${r.height}px`, zIndex: "5", pointerEvents: "none" });
  host.appendChild(ghost);
  const done = () => ghost.remove();
  if (prefersReducedMotion()) gsap.to(ghost, { autoAlpha: 0, duration: 0.12, onComplete: done });
  else gsap.to(ghost, { autoAlpha: 0, x: -18, duration: 0.2, ease: "power2.in", onComplete: done });
}

/** Briefly cross-fade colour tokens when the theme flips (CSS transition on all elements, removed after). */
export function themeFade(ms = 380) {
  if (!hasDom || prefersReducedMotion()) return;
  const root = document.documentElement;
  const dur = ms;
  root.style.setProperty("--theme-fade", `${dur}ms`);
  root.classList.add("theme-fade");
  clearTimeout(fadeTimer);
  fadeTimer = setTimeout(clearThemeFade, dur + 30);
}
let fadeTimer: ReturnType<typeof setTimeout> | undefined;

function clearThemeFade() {
  clearTimeout(fadeTimer);
  fadeTimer = undefined;
  if (hasDom) {
    document.documentElement.classList.remove("theme-fade");
    document.documentElement.style.removeProperty("--theme-fade");
  }
}
