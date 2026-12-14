import { useMotionPref } from "../hooks/useMotion.js";
import { SpinnerIcon } from "./Icons.js";

/** Visual companion to the caller's real status text or accessible status label. */
export function ProgressGlyph({ size = 14 }: { size?: number }) {
  return useMotionPref() === "full" ? <SpinnerIcon size={size} className="spin" />
    : <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
        <circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" />
      </svg>;
}
