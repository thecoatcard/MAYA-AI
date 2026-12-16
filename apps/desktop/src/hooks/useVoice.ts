import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Transport } from "../transport.js";
import { AudioEngine } from "../audio/engine.js";
import { micOpen } from "../audio/gate.js";
import { emitLevel, simulatedLevel } from "../audio/levels.js";
import { layoutStore } from "../lib/layout/store.js";
import { notify } from "../lib/workbench/notify.js";
import { LIVE_UNAVAILABLE, VOICE_PREFERENCE_UNAVAILABLE, liveStartNotice, type VoiceTransport } from "../../shared/liveAvailability.js";
import { getDeviceVoiceTransport } from "../lib/voicePreference.js";
import { getAuthApi } from "../lib/auth.js";

const isTextInput = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return el?.tagName === "INPUT" || el?.tagName === "TEXTAREA" || el?.tagName === "SELECT" || el?.isContentEditable === true;
};
const isEditable = (t: EventTarget | null) => isTextInput(t) || ["BUTTON", "A"].includes((t as HTMLElement | null)?.tagName ?? "");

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
  const selectedTransport = useRef<VoiceTransport | null>(null);
  const talkRequested = useRef(false);
  const pttRequested = useRef(false);
  const onT = useRef(onTranscript);
  onT.current = onTranscript;
  const sim = useRef({ talking: false, muted: false, speakUntil: 0 });
  sim.current.talking = talking; sim.current.muted = muted;

  // One place decides whether mic audio flows.
  useEffect(() => {
    const open = live && micOpen({ talking, userMuted: muted, handsFree, pttHeld });
    const wasOpen = !audio.muted;
    audio.setOpen(open);
    if (wasOpen && !open && live && !tp.mock) tp.call("voice.audioEnd", {});
  }, [audio, tp, live, talking, muted, handsFree, pttHeld]);

  useEffect(() => tp.onEvent((ev, d) => {
    if (!tp.mock && !liveRef.current && (!attempt.current || attempt.current.signal.aborted)) return;
    if (ev === "voice.audio") {
      setStatus("speaking");
      if (!tp.mock) void audio.enqueue(d.pcmBase64).catch(() => {
        notify.push({ tone: "error", key: "voice-playback", text: "Couldn’t play voice audio. Check your audio output." });
      });
    }
    else if (ev === "voice.transcript") { if (tp.mock && d.role !== "user") sim.current.speakUntil = performance.now() + 2400; onT.current(d.role === "user" ? "user" : "model", String(d.text ?? "")); }
    else if (ev === "voice.turnComplete") setStatus("listening");
    else if (ev === "voice.interrupted") { audio.flush(); setStatus("listening"); }
    else if (ev === "voice.reconnect") setStatus(`reconnecting ${d.from} -> ${d.to}`);
    else if (ev === "voice.closed" || ev === "sidecar.disconnected") {
      attempt.current?.abort();
      talkRequested.current = false; pttRequested.current = false;
      liveRef.current = false; handsFreeRef.current = false;
      setLive(false); setTalking(false); setHandsFree(false); setMuted(false); setPttHeld(false); audio.close(); setStatus("disconnected");
    }
  }), [tp, audio]);

  const stopSession = useCallback(() => {
    attempt.current?.abort();
    talkRequested.current = false; pttRequested.current = false;
    tp.call("voice.stop"); audio.close();
    if (!tp.mock && selectedTransport.current === "native") void getAuthApi()?.liveCancel?.().catch(() => {});
    liveRef.current = false; handsFreeRef.current = false;
    setLive(false); setTalking(false); setHandsFree(false); setMuted(false); setPttHeld(false); setStatus("idle");
  }, [tp, audio]);

  const ensureVoice = useCallback(() => (starting.current ??= (async () => {
    if (liveRef.current) return true;
    const controller = new AbortController();
    attempt.current = controller;
    setStatus("connecting");
    let connected = false;
    let setupNotice: string | undefined;
    try {
      selectedTransport.current = null;
      const mode = tp.mock ? "direct" : getDeviceVoiceTransport();
      selectedTransport.current = mode;
      const auth = mode === "native" ? getAuthApi() : null;
      if (mode === "native") {
        if (!auth?.livePrepare) { setupNotice = LIVE_UNAVAILABLE; throw new Error(LIVE_UNAVAILABLE); }
        const prepared = await auth.livePrepare();
        if (controller.signal.aborted) return false;
        if (!prepared.ok) {
          setupNotice = prepared.error;
          throw new Error("Live authorization unavailable");
        }
      }
      const response = await tp.request<{ ok: boolean }>("voice.start", { transport: mode }, 45_000);
      if (controller.signal.aborted) return false;
      if (!response?.ok) throw new Error("Voice connection closed");
      connected = true;
      if (!tp.mock) await audio.startMic((pcmBase64) => tp.call("voice.audio", { pcmBase64 }), controller.signal);
      if (controller.signal.aborted) return false;
      liveRef.current = true; setLive(true); setStatus("listening");
      return true;
    } catch (error) {
      if (!controller.signal.aborted) {
        stopSession();
        setStatus("unavailable");
        notify.push({ tone: "error", key: "voice-start", text: setupNotice || (error instanceof Error && error.message === VOICE_PREFERENCE_UNAVAILABLE ? VOICE_PREFERENCE_UNAVAILABLE : !connected && selectedTransport.current === "direct" ? "Couldn’t connect to your direct voice provider. Check Settings → Plugin Marketplace and try again." : liveStartNotice(error, connected)) });
      }
      return false;
    } finally {
      if (attempt.current === controller) attempt.current = null;
    }
  })().finally(() => { starting.current = null; })), [tp, audio, stopSession]);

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
      pttRequested.current = false; setPttHeld(false);
      if (!handsFreeRef.current && starting.current) stopSession();
      else void open(false);
    };
    window.addEventListener("keydown", down); window.addEventListener("keyup", up);
    window.addEventListener("blur", release);
    return () => { window.removeEventListener("keydown", down); window.removeEventListener("keyup", up); window.removeEventListener("blur", release); };
  }, [open, stopSession]);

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

  useEffect(() => () => {
    attempt.current?.abort();
    if (starting.current || liveRef.current) {
      tp.call("voice.stop");
      if (!tp.mock && selectedTransport.current === "native") void getAuthApi()?.liveCancel?.().catch(() => {});
    }
    audio.close();
  }, [audio, tp]);

  // Expose the already-enforced gate to the renderer, including temporary unmute for push-to-talk.
  const micActive = live && micOpen({ talking, userMuted: muted, handsFree, pttHeld });
  return { live, talking, voiceOn, handsFree, muted, micActive, status, toggleVoice, toggleMute, stopSession, pushToTalk: open, liveRef };
}
