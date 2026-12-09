import { useRef } from "react";
import { gsap, prefersReducedMotion, useGSAP } from "../lib/motion.js";

/**
 * Microphone mute toggle shared by the header and the composer (state lives in useVoice).
 * The slash is part of the icon and is drawn on/off (stroke-dashoffset) when the state changes.
 * The resting state comes from SVG attributes, so it is correct even if animation never runs.
 */
export function MuteButton({ muted, voiceOn, onToggle, size = 20, className = "" }: { muted: boolean; voiceOn: boolean; onToggle: () => void; size?: number; className?: string }) {
  const tip = !voiceOn ? "Turn voice on to use the microphone"
    : muted ? "Unmute microphone (M). Hold Space to talk in push-to-talk mode."
    : "Mute microphone (M). The model can still speak; nothing you say is sent.";
  const isMuted = muted && voiceOn;
  const ref = useRef<HTMLButtonElement>(null);
  const prev = useRef(isMuted);
  useGSAP(() => {
    if (prev.current === isMuted) return;
    prev.current = isMuted;
    const slash = ref.current?.querySelector(".mute-slash"), mic = ref.current?.querySelector(".mute-mic");
    if (!slash || !mic || prefersReducedMotion()) return;
    gsap.fromTo(slash, { strokeDashoffset: isMuted ? 1 : 0 }, { strokeDashoffset: isMuted ? 0 : 1, duration: 0.32, ease: "power2.out", clearProps: "strokeDashoffset" });
    gsap.fromTo(mic, { scale: 0.78, opacity: 0.5, transformOrigin: "50% 50%" }, { scale: 1, opacity: 1, duration: 0.45, ease: "back.out(2)", clearProps: "x,y,scaleX,scaleY,rotation,opacity" });
  }, { scope: ref, dependencies: [isMuted] });
  return (
    <button ref={ref} className={`icon-btn mute ${isMuted ? "muted" : ""} ${className}`} disabled={!voiceOn} aria-pressed={voiceOn && muted}
      aria-label={muted ? "Unmute microphone" : "Mute microphone"} title={tip} onClick={onToggle}>
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
        <g className="mute-mic"><rect x="9" y="3" width="6" height="12" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></g>
        <path className="mute-slash" d="M3 3l18 18" pathLength={1} strokeDasharray={1} strokeDashoffset={isMuted ? 0 : 1} />
      </svg>
    </button>
  );
}
