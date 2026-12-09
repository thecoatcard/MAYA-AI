import { useEffect, useMemo, useRef, useState } from "react";
import { speechChunks, speechSupported, startSpeech } from "../lib/speech.js";
import { useTransport } from "../hooks/useTransport.js";
import { notify } from "../lib/workbench/notify.js";
import { SpeakerIcon, SpinnerIcon, StopIcon } from "./Icons.js";

export function SpeakButton({ text }: { text: string }) {
  const tp = useTransport();
  const [state, setState] = useState<"idle" | "loading" | "playing">("idle");
  const stop = useRef<(() => void) | null>(null);
  const chunks = useMemo(() => Array.from(speechChunks(text)), [text]);
  useEffect(() => () => { stop.current?.(); }, [text, tp]);
  if (!speechSupported() || !chunks.length) return null;
  const click = () => {
    if (stop.current) { stop.current(); return; }
    setState("loading");
    stop.current = startSpeech(tp, chunks, () => setState("playing"), (problem) => {
      stop.current = null;
      setState("idle");
      if (problem) notify.push({ tone: "error", key: "speech", text: problem });
    });
  };
  const on = state !== "idle";
  const label = state === "loading" ? "Preparing audio" : state === "playing" ? "Stop" : "Speak";
  return (
    <button type="button" className="speak-btn" aria-pressed={on} aria-label={state === "loading" ? "Cancel audio preparation" : undefined} onClick={click}>
      {state === "loading" ? <SpinnerIcon size={14} className="spin" /> : on ? <StopIcon size={14} /> : <SpeakerIcon size={16} />}{label}
    </button>
  );
}
