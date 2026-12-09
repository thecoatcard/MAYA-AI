import { useEffect, useState, type CSSProperties } from "react";
import { cx } from "./cx.js";
import { useMotionMode } from "./hooks/index.js";

export type SpinnerSize = 12 | 14 | 16 | 20;
export interface SpinnerProps { size?: SpinnerSize; /** text that always accompanies a spinner; visible unless `hideLabel` */ label?: string; hideLabel?: boolean; className?: string; style?: CSSProperties }

/**
 * Rotating arc. Rotation is an SVG (SMIL) animation, so the global reduced-motion rules (which shorten CSS animations) never freeze it:
 * under Reduced or Off the rotation slows from 0.8 s to 1.6 s instead of stopping (docs 9.16, UI-007). Always paired with text somewhere.
 */
export function Spinner({ size = 14, label, hideLabel, className, style }: SpinnerProps) {
  const slow = useMotionMode() !== "full";
  const svg = (
    <svg className="ui-spinner__svg" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="9" opacity="0.25" />
      <path d="M12 3a9 9 0 0 1 9 9">
        <animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur={slow ? "1.6s" : "0.8s"} repeatCount="indefinite" />
      </path>
    </svg>
  );
  if (!label) return <span className={cx("ui-spinner", className)} style={style} aria-hidden="true">{svg}</span>;
  return (
    <span className={cx("ui-spinner", className)} style={style} role="status">
      {svg}
      <span className={hideLabel ? "ui-vh" : "ui-spinner__label"}>{label}</span>
    </span>
  );
}

/** True `delay` ms after `on` became true; false immediately when it turns off. Used to avoid loading flicker (docs 9.1, 9.16). */
export function useDelayedFlag(on: boolean, delay = 200): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!on) { setShown(false); return; }
    const t = setTimeout(() => setShown(true), delay);
    return () => clearTimeout(t);
  }, [on, delay]);
  return on && shown;
}
