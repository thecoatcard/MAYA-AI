import { useRef } from "react";
import { useVoiceFx } from "../hooks/useVoiceFx.js";

/** This component only mounts for an active meter in Full motion mode. */
export function ComposerVoiceMeter() {
  const meter = useRef<HTMLSpanElement>(null);
  useVoiceFx(meter, true);
  return (
    <span ref={meter} aria-hidden="true">
      <span className="vp-fx"><i className="vp-ripple" data-vfx="ripple" /><i className="vp-ripple" data-vfx="ripple" /><i className="vp-glow" data-vfx="glow" /></span>
      <span className="bars">{[0, 1, 2, 3, 4, 5, 6].map((i) => <i key={i} data-vfx="bar" />)}</span>
    </span>
  );
}
