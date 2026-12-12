import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Transport } from "../transport.js";
import { AudioEngine } from "../audio/engine.js";
import { micOpen } from "../audio/gate.js";
import { emitLevel, simulatedLevel } from "../audio/levels.js";
import { layoutStore } from "../lib/layout/store.js";
import { notify } from "../lib/workbench/notify.js";

const isTextInput = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return el?.tagName === "INPUT" || el?.tagName === "TEXTAREA" || el?.tagName === "SELECT" || el?.isContentEditable === true;
};
const isEditable = (t: EventTarget | null) => isTextInput(t) || ["BUTTON", "A"].includes((t as HTMLElement | null)?.tagName ?? "");

class VoiceStartError extends Error {
  constructor(public readonly source: "mic" | "backend", cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}

export interface StartVoiceAttemptDeps {
  tp: Pick<Transport, "request" | "call" | "mock">;
  audio: Pick<AudioEngine, "startMic" | "stopMic">;
  controller: AbortController;
  onUnavailable: (message: string) => void;
}

/**
 * Start backend session (`voice.start`) and microphone capture (`audio.startMic`) in parallel.
 * `AudioEngine.muted` starts `true` until `setTalking(true)` resolves, so no audio leaves early.
 */
export async function startVoiceAttempt({ tp, audio, controller, onUnavailable }: StartVoiceAttemptDeps): Promise<boolean> {
  const { signal } = controller;
  const startBackend = async () => {
    try {
      const response = await tp.request<{ ok: boolean }>("voice.start", {}, 45_000);
      if (!response?.ok) throw new Error("Voice connection closed");
    } catch (error) {
      throw new VoiceStartError("backend", error);
    }
  };
  const startMic = async () => {
    if (tp.mock) return;
    try {
      await audio.startMic((pcmBase64) => tp.call("voice.audio", { pcmBase64 }), signal);
    } catch (error) {
      throw new VoiceStartError("mic", error);
    }
  };

  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    const rejectAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    if (signal.aborted) rejectAbort();
    else {
      onAbort = rejectAbort;
      signal.addEventListener("abort", rejectAbort, { once: true });
    }
  });
  const all = Promise.all([startBackend(), startMic()]);
  all.catch(() => {});

  try {
    await Promise.race([all, aborted]);
    if (signal.aborted) {
      audio.stopMic();
      return false;
    }
    return true;
  } catch (error) {
    if (!signal.aborted) {
      controller.abort();
      tp.call("voice.stop");
      audio.stopMic();
      const isMicFailure = error instanceof VoiceStartError && error.source === "mic";
      onUnavailable(
        isMicFailure
          ? "Couldn’t start your microphone. Check microphone permissions and try again."
          : "Couldn’t connect to Gemini Live. Check Settings → Plugin Marketplace and try again.",
      );
    } else {
      audio.stopMic();
    }
    return false;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Live voice session: hands-free toggle ("Voice on"), push-to-talk with Space, transcripts into the chat.
 * Mute (button or M): the session stays connected and the model can still speak, but no microphone audio is sent.
 * Space (push-to-talk, i.e. not hands-free) temporarily un-mutes while held.
 */
export function useVoice(tp: Transport, onTranscript: (role: "user" | "model", text: string) => void) {
  const audio = useMemo(() => new AudioEngine(), []);
  const [live, setLive] = useState(false);
  const [talking, setTalking] = useState(false);
  const [handsFree, setHandsFree] = useState(false);
  const [muted, setMuted] = useState(false);
  const [pttHeld, setPttHeld] = useState(false);
  const [status, setStatus] = useState("idle");
  const liveRef = useRef(false);
  const handsFreeRef = useRef(false);
  const starting = useRef<Promise<boolean> | null>(null);
  const attempt = useRef<AbortController | null>(null);
  const talkRequested = useRef(false);
  const pttRequested = useRef(false);
  const onT = useRef(onTranscript);
  onT.current = onTranscript;
  const sim = useRef({ talking: false, muted: false, speakUntil: 0 });
  sim.current.talking = talking; sim.current.muted = muted;

  // One place decides whether mic audio flows.
  useEffect(() => { audio.setOpen(micOpen({ talking, userMuted: muted, handsFree, pttHeld })); }, [audio, talking, muted, handsFree, pttHeld]);

  const resetLocalState = useCallback((nextStatus: string) => {
    talkRequested.current = false; pttRequested.current = false;
    liveRef.current = false; handsFreeRef.current = false;
    setLive(false); setTalking(false); setHandsFree(false); setMuted(false); setPttHeld(false);
    audio.stopMic(); audio.flush();
    setStatus(nextStatus);
  }, [audio]);

  useEffect(() => tp.onEvent((ev, d) => {
    if (ev === "voice.audio") {
      setStatus("speaking");
      if (!tp.mock) void audio.enqueue(d.pcmBase64).catch(() => {
        notify.push({ tone: "error", key: "voice-playback", text: "Couldn’t play voice audio. Check your audio output." });
      });
    }
    else if (ev === "voice.transcript") { if (tp.mock && d.role !== "user") sim.current.speakUntil = performance.now() + 2400; onT.current(d.role === "user" ? "user" : "model", String(d.text ?? "")); }
    else if (ev === "voice.interrupted") { audio.flush(); setStatus("listening"); }
    else if (ev === "voice.reconnect") setStatus(`reconnecting ${d.from} -> ${d.to}`);
    else if (ev === "voice.closed" || ev === "transport.disconnected") {
      attempt.current?.abort();
      starting.current = null;
      resetLocalState("disconnected");
    }
  }), [tp, audio, resetLocalState]);

  const stopSession = useCallback(() => {
    attempt.current?.abort();
    starting.current = null;
    tp.call("voice.stop");
    resetLocalState("idle");
  }, [tp, resetLocalState]);

  const ensureVoice = useCallback(() => {
    if (starting.current) return starting.current;
    const p = (async () => {
      if (liveRef.current) return true;
      const controller = new AbortController();
      attempt.current = controller;
      setStatus("connecting");
      try {
        const ok = await startVoiceAttempt({
          tp,
          audio,
          controller,
          onUnavailable: (text) => {
            starting.current = null;
            resetLocalState("unavailable");
            notify.push({ tone: "error", key: "voice-start", text });
          },
        });
        if (!ok || controller.signal.aborted) return false;
        liveRef.current = true; setLive(true); setStatus("listening");
        return true;
      } finally {
        if (attempt.current === controller) attempt.current = null;
      }
    })().finally(() => { if (starting.current === p) starting.current = null; });
    return (starting.current = p);
  }, [tp, audio, resetLocalState]);

  const open = useCallback(async (on: boolean) => {
    talkRequested.current = on;
    if (!on || await ensureVoice()) setTalking(talkRequested.current);
  }, [ensureVoice]);

  /** The header pill / composer waveform button. */
  const toggleVoice = useCallback(async () => {
    if (handsFreeRef.current || liveRef.current || starting.current) { stopSession(); return; }
    handsFreeRef.current = true; setHandsFree(true);
    await open(true);
  }, [open, stopSession]);

  const voiceOn = handsFree || live;
  const voiceOnRef = useRef(false);
  voiceOnRef.current = voiceOn;
  const toggleMute = useCallback(() => { if (voiceOnRef.current) setMuted((m) => !m); }, []);

  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.code === "Space" && !e.repeat && !isEditable(e.target) && !handsFreeRef.current
        && layoutStore.getState().activityBar.active === "chat" && !document.querySelector('[aria-modal="true"]')) {
        e.preventDefault(); pttRequested.current = true; setPttHeld(true); void open(true);
      }
      else if (e.code === "KeyM" && !e.repeat && !isTextInput(e.target) && voiceOnRef.current) { e.preventDefault(); setMuted((m) => !m); }
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === "Space" && pttRequested.current) { if (!isEditable(e.target)) e.preventDefault(); release(); }
    };
    const release = () => {
      if (!pttRequested.current) return;
      pttRequested.current = false; setPttHeld(false); void open(false);
    };
    window.addEventListener("keydown", down); window.addEventListener("keyup", up);
    window.addEventListener("blur", release);
    return () => { window.removeEventListener("keydown", down); window.removeEventListener("keyup", up); window.removeEventListener("blur", release); };
  }, [open]);

  // Mock mode has no real audio: simulate mic and playback levels so the voice visuals can be exercised.
  useEffect(() => {
    if (!tp.mock || !live) return;
    let raf = 0; const t0 = performance.now();
    const tick = () => {
      const now = performance.now(), t = (now - t0) / 1000, st = sim.current;
      emitLevel("mic", st.talking && !st.muted ? simulatedLevel(t) : 0);
      emitLevel("play", now < st.speakUntil ? simulatedLevel(t, 4) : 0);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => { cancelAnimationFrame(raf); emitLevel("mic", 0); emitLevel("play", 0); };
  }, [tp, live]);

  useEffect(() => () => { attempt.current?.abort(); audio.close(); }, [audio]);

  return { live, talking, voiceOn, handsFree, muted, status, toggleVoice, toggleMute, stopSession, pushToTalk: open, liveRef };
}
