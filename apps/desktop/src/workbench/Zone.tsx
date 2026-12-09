import { useCallback, useLayoutEffect, useRef, type ReactNode } from "react";
import { getMotionPref, gsap } from "../lib/motion.js";
import { snapSize, type Limit } from "../lib/layout/sizes.js";
import { Sash } from "./Sash.js";

export interface ZoneProps {
  /** data-pane id (F6 cycling, tests) */
  pane: string;
  tag?: "aside" | "section" | "div";
  label: string;
  className?: string;
  /** "x": the zone is sized by width, "y": by height */
  axis: "x" | "y";
  /** which edge of the zone carries the sash */
  edge: "start" | "end";
  /** effective size in px; 0 = hidden. The zone follows this value. */
  size: number;
  /** changes whenever the USER changed visibility/size (tween); other `size` changes (window resize) apply instantly */
  animateKey: string;
  min: Limit; max: Limit; container: number; defaultSize: number;
  /** pointer/keyboard resize committed by the user (raw = unclamped pane size) */
  onCommit: (raw: number) => void;
  onKeySize: (size: number) => void;
  onToggle: () => void;
  onReset: () => void;
  /** overlay drawers are not resizable */
  resizable?: boolean;
  children: ReactNode;
}

const DUR = 0.22;

/**
 * A fixed dock zone: a pane whose size lives in a CSS variable (`--zone-size`) plus its sash. While dragging, the variable is written
 * straight to the element in rAF (no React state, no tween). Only visibility / reset / collapse changes animate, via GSAP, and only
 * when Motion is Full.
 */
export function Zone(p: ZoneProps) {
  const el = useRef<HTMLElement>(null);
  const cur = useRef<number | null>(null);
  const prevKey = useRef<string | null>(null);
  const dragging = useRef(false);
  const startSize = useRef(0);
  const tween = useRef<gsap.core.Tween | null>(null);
  const x = p.axis === "x";

  const apply = useCallback((v: number) => { cur.current = v; el.current?.style.setProperty("--zone-size", `${Math.max(0, v)}px`); }, []);
  const markCollapsed = (c: boolean) => { if (c) el.current?.setAttribute("data-collapsed", "true"); else el.current?.removeAttribute("data-collapsed"); };

  useLayoutEffect(() => {
    const node = el.current;
    if (!node || dragging.current) return;
    const target = p.size;
    const first = cur.current === null;
    const keyChanged = prevKey.current !== null && prevKey.current !== p.animateKey;
    prevKey.current = p.animateKey;
    tween.current?.kill(); tween.current = null;
    node.style.removeProperty("--zone-hold");
    if (first || !keyChanged || getMotionPref() !== "full" || Math.abs((cur.current ?? 0) - target) < 1) {
      apply(target); markCollapsed(target < 1);
      return;
    }
    const from = cur.current ?? 0;
    node.style.setProperty("--zone-hold", `${Math.max(from, target)}px`); // content keeps its width while the zone slides
    markCollapsed(false);
    const proxy = { v: from };
    tween.current = gsap.to(proxy, {
      v: target, duration: DUR, ease: "power3.out", onUpdate: () => apply(proxy.v),
      onComplete: () => { apply(target); markCollapsed(target < 1); node.style.removeProperty("--zone-hold"); tween.current = null; },
    });
  }, [p.size, p.animateKey, apply]);
  useLayoutEffect(() => () => { tween.current?.kill(); }, []);

  const preview = (raw: number) => {
    const r = snapSize(raw, p.min, p.max, p.container);
    apply(r.collapsed ? 0 : r.size);
  };
  const sashEl = p.size > 0 && p.resizable !== false ? (
    <Sash key="sash" orientation={x ? "vertical" : "horizontal"} side={p.edge === "end" ? 1 : -1} label={`Resize ${p.label}`}
      value={p.size} min={Math.min(p.size, resolve(p.min, p.container))} max={Math.max(p.size, resolve(p.max, p.container))}
      getSize={() => cur.current ?? p.size}
      onDragStart={() => { dragging.current = true; startSize.current = cur.current ?? p.size; tween.current?.kill(); el.current?.classList.add("is-dragging"); }}
      onDrag={preview}
      onDragEnd={(raw, cancelled) => {
        dragging.current = false; el.current?.classList.remove("is-dragging");
        if (cancelled) { apply(startSize.current); return; }
        const r = snapSize(raw, p.min, p.max, p.container);
        apply(r.collapsed ? 0 : r.size);
        if (r.collapsed) markCollapsed(true);
        p.onCommit(raw);
      }}
      onResize={(s) => { apply(s); p.onKeySize(s); }} onToggle={p.onToggle} onReset={p.onReset} />
  ) : null;

  const Tag = p.tag ?? "div";
  const pane = (
    <Tag key="pane" ref={el as never} className={`zone zone-${x ? "x" : "y"} ${p.className ?? ""}`} data-pane={p.pane} data-zone={p.pane} aria-label={p.label} tabIndex={-1}>
      <div className="zone-inner">{p.children}</div>
    </Tag>
  );
  return <>{p.edge === "start" ? [sashEl, pane] : [pane, sashEl]}</>;
}

const resolve = (l: Limit, c: number) => (typeof l === "number" ? l : Math.round((parseFloat(l) / 100) * c));
