import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RpcError, type Transport } from "../transport.js";
import { AudioEngine } from "../audio/engine.js";
import { micOpen } from "../audio/gate.js";
import { emitLevel, simulatedLevel } from "../audio/levels.js";
import { layoutStore } from "../lib/layout/store.js";
import { notify } from "../lib/workbench/notify.js";
import { LIVE_STOP_SETTLE_MS, liveAuthorizationNotice, liveStartFailureNotice, liveStartNotice, voiceDisconnectNotice } from "../../shared/liveAvailability.js";
import { openSettingsSection } from "../workbench/settingsNav.js";
import { getAuthApi } from "../lib/auth.js";

function voiceEndProblem(code: unknown) {
  if (code === "not_sent") return "Live Voice could not send the end of this turn. Check the transcript before repeating it.";
  if (code === "unsupported") return "This Live Voice connection could not confirm the end of this turn. Check the transcript and restart Voice.";
  return "Live Voice could not confirm the end of this turn. Check the transcript before repeating it.";
}

const isTextInput = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return el?.tagName === "INPUT" || el?.tagName === "TEXTAREA" || el?.tagName === "SELECT" || el?.isContentEditable === true;
};
export function livePlaybackNotice(error: unknown): { text: string; retry: boolean } {
  switch ((error as { code?: unknown } | undefined)?.code) {
    case "invalid-audio": return { text: "Live Voice sent audio that couldn’t be read. The transcript is still available.", retry: false };
    case "backlog": return { text: "Live Voice reached its audio buffer limit. Some audio could not be queued. The transcript is still available.", retry: false };
    case "output-blocked": return { text: "Live Voice couldn’t start local playback. Try audio again to hear the next reply.", retry: true };
    default: return { text: "Live Voice playback stopped on this device. Try audio again to hear the next reply.", retry: true };
  }
}

const isEditable = (t: EventTarget | null) => isTextInput(t) ||
  Boolean((t as Element | null)?.closest?.("button, a, input, textarea, select, [contenteditable], [role=button]"));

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
  const [caption, setCaption] = useState<{ text: string; role: "user" | "model" } | null>(null);
  const liveRef = useRef(false);
  const sessionEpoch = useRef(0);
  const lastLocalStopAt = useRef<number | undefined>(undefined);
  const deadlineWarning = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const handsFreeRef = useRef(false);
  const starting = useRef<{ controller: AbortController; promise: Promise<boolean> } | null>(null);
  const attempt = useRef<AbortController | null>(null);
  const talkRequested = useRef(false);
  const pttRequested = useRef(false);
  const pttEnding = useRef<{ owner: number; dispatching: boolean } | null>(null);
  const desiredMicOpen = useRef(false);
  desiredMicOpen.current = live && micOpen({ talking, userMuted: muted, handsFree, pttHeld });
  const onT = useRef(onTranscript);
  onT.current = onTranscript;
  const sim = useRef({ talking: false, muted: false, speakUntil: 0 });
  sim.current.talking = talking; sim.current.muted = muted;

  const reportPlayback = useCallback(function report(error: unknown, owner: number) {
    if (!liveRef.current || owner !== sessionEpoch.current) return;
    if (!audio.hasPlayback) setStatus("listening");
    const issue = livePlaybackNotice(error);
    notify.push({ tone: "error", key: "voice-playback", text: issue.text, ...(issue.retry ? { action: {
      label: "Try audio again",
      run: () => {
        if (!liveRef.current || owner !== sessionEpoch.current) return;
        // Retry local output only. Never replay the prompt or an earlier audio chunk.
        void audio.preparePlayback().catch(next => report(next, owner));
      },
    } } : {}) });
  }, [audio]);

  useEffect(() => {
    audio.onPlaybackDrained = () => {
      if (liveRef.current) setStatus(status => status === "speaking" ? "listening" : status);
    };
    audio.onPlaybackFailure = (error, duringDrain) => {
      if (duringDrain && !liveRef.current) {
        notify.push({ tone: "error", key: "voice-playback", text: "Live Voice playback stopped before the queued audio finished. The transcript is still available." });
      } else reportPlayback(error, sessionEpoch.current);
    };
    return () => { audio.onPlaybackDrained = undefined; audio.onPlaybackFailure = undefined; };
  }, [audio, reportPlayback]);

  useEffect(() => tp.onEvent((ev, d) => {
    if (!tp.mock && !liveRef.current && (!attempt.current || attempt.current.signal.aborted)) {
      // A later transport loss or interruption must still cut an already draining output.
      if (audio.drainingPlayback && (ev === "sidecar.disconnected" || ev === "voice.interrupted" ||
          (ev === "voice.closed" && d?.code !== "completed" && d?.code !== "session_limit"))) audio.close();
      return;
    }
    if (ev === "voice.audio") {
      const owner = sessionEpoch.current;
      if (tp.mock) setStatus("speaking");
      else void audio.enqueue(d?.pcmBase64).then((playing) => {
        if (playing && audio.hasPlayback && liveRef.current && owner === sessionEpoch.current) setStatus("speaking");
      }).catch(error => reportPlayback(error, owner));
    }
    else if (ev === "voice.caption") {
      const text = typeof d?.text === "string" ? d.text.slice(0, 500) : "";
      const role = d?.role === "user" ? "user" : d?.role === "model" ? "model" : null;
      if (role) setCaption(current => text.trim() ? { text, role } : current?.role === role ? null : current);
    }
    else if (ev === "voice.transcript") { setCaption(null); if (tp.mock && d.role !== "user") sim.current.speakUntil = performance.now() + 2400; onT.current(d.role === "user" ? "user" : "model", String(d.text ?? "")); }
    else if (ev === "voice.turnComplete") { setCaption(null); if (!audio.hasPlayback) setStatus("listening"); }
    else if (ev === "voice.interrupted") { setCaption(null); audio.flush(); setStatus("listening"); }
    else if (ev === "voice.providerGoingAway") notify.push({ tone: "info", key: "voice-provider-going-away", text: "The voice provider is preparing to end this session. Finish this turn if you can." });
    else if (ev === "voice.draining") notify.push({ tone: "info", key: "voice-draining", text: "AiMagic Live is preparing to restart. Finish this turn if you can." });
    else if (ev === "voice.sessionDeadline") {
      clearTimeout(deadlineWarning.current);
      const owner = sessionEpoch.current;
      const remaining = typeof d?.expiresAt === "string" ? Date.parse(d.expiresAt) - Date.now() : NaN;
      if (remaining > 0 && remaining <= 24 * 60 * 60 * 1000) deadlineWarning.current = setTimeout(() => {
        if (owner !== sessionEpoch.current || !liveRef.current) return;
        notify.push({ tone: "info", key: "voice-session-deadline", text: "This Live Voice session is nearing its time limit. Finish this turn, then start Voice again if you want to continue." });
      }, Math.max(0, remaining - 30_000));
    }
    else if (ev === "voice.authExpiring") notify.push({ tone: "info", key: "voice-auth-expiring", text: liveAuthorizationNotice(d?.expiresAt, d?.graceMs) });
    else if (ev === "voice.reconnect") setStatus(`reconnecting ${d.from} -> ${d.to}`);
    else if (ev === "voice.closed" || ev === "sidecar.disconnected") {
      const completed = ev === "voice.closed" && d?.code === "completed";
      const sessionLimit = ev === "voice.closed" && d?.code === "session_limit";
      const drain = !tp.mock && liveRef.current && (completed || sessionLimit);
      const ending = pttEnding.current;
      const endWasUnconfirmed = ending?.owner === sessionEpoch.current && ending.dispatching && !completed && !sessionLimit;
      pttEnding.current = null;
      clearTimeout(deadlineWarning.current);
      sessionEpoch.current++;
      setCaption(null);
      attempt.current?.abort();
      starting.current = null;
      talkRequested.current = false; pttRequested.current = false;
      liveRef.current = false; handsFreeRef.current = false;
      setLive(false); setTalking(false); setHandsFree(false); setMuted(false); setPttHeld(false);
      if (drain) audio.drainPlayback(); else audio.close();
      setStatus(completed ? "idle" : "disconnected");
      if (!tp.mock && !completed) notify.push(sessionLimit
        ? { tone: "info", key: "voice-disconnected", text: "This Live Voice session reached its limit. Start Voice again to continue." }
        : endWasUnconfirmed
          ? { tone: "error", key: "voice-audio-end", text: voiceEndProblem("delivery_unknown") }
          : { tone: "error", key: "voice-disconnected", text: voiceDisconnectNotice(d?.error?.kind, d?.code) });
    }
  }), [tp, audio, reportPlayback]);

  const endSession = useCallback((graceful: boolean) => {
    if (!tp.mock && graceful && liveRef.current) lastLocalStopAt.current = performance.now();
    clearTimeout(deadlineWarning.current);
    sessionEpoch.current++;
    pttEnding.current = null;
    setCaption(null);
    attempt.current?.abort();
    starting.current = null;
    talkRequested.current = false; pttRequested.current = false;
    tp.call("voice.stop", { graceful: graceful && liveRef.current }); audio.close();
    if (!tp.mock) void getAuthApi()?.liveCancel?.().catch(() => {});
    liveRef.current = false; handsFreeRef.current = false;
    setLive(false); setTalking(false); setHandsFree(false); setMuted(false); setPttHeld(false); setStatus("idle");
  }, [tp, audio]);

  const stopSession = useCallback(() => endSession(true), [endSession]);

  const readyForExplicitStart = useCallback(() => {
    if (lastLocalStopAt.current === undefined || performance.now() - lastLocalStopAt.current >= LIVE_STOP_SETTLE_MS) return true;
    notify.push({ tone: "info", key: "voice-stop-settling", text: "Recording stopped here. Give the server a moment to finish, then start Voice again." });
    return false;
  }, []);

  const finishAudio = useCallback((flushTail: boolean) => {
    const owner = sessionEpoch.current;
    if (pttEnding.current?.owner === owner) return;
    const ending: NonNullable<typeof pttEnding.current> = { owner, dispatching: false };
    pttEnding.current = ending;
    const current = () => liveRef.current && sessionEpoch.current === owner && pttEnding.current === ending;
    const fail = (code: unknown) => {
      if (!current()) return;
      endSession(false);
      setStatus("unavailable");
      notify.push({ tone: "error", key: "voice-audio-end", text: voiceEndProblem(code) });
    };
    void (async () => {
      const tail = await audio.setOpen(false, flushTail);
      if (!current() || tp.mock || tail === "cancelled") return;
      if (tail === "incomplete") notify.push({ tone: "warn", key: "voice-mic-tail", text: "The end of this voice turn may be missing. Check the transcript before repeating anything." });
      ending.dispatching = true;
      const receipt = await tp.request<{ ok?: boolean; state?: string; code?: string }>("voice.audioEnd", {}, 1_500);
      if (receipt?.ok !== true || (receipt.state !== "queued" && receipt.state !== "no_audio")) fail(receipt?.code);
    })().catch(error => fail(error instanceof RpcError ? error.code : "delivery_unknown")).finally(() => {
      if (!current()) return;
      pttEnding.current = null;
      // An explicitly unmuted hands-free session may reopen only after the end marker settles.
      // A PTT press ignored during this boundary never restarts on its own.
      if (handsFreeRef.current && desiredMicOpen.current) void audio.setOpen(true);
    });
  }, [audio, tp, endSession]);

  // One place decides whether mic audio flows between explicit PTT releases.
  useEffect(() => {
    const open = desiredMicOpen.current;
    if (pttEnding.current?.owner === sessionEpoch.current) return;
    if (!open && !audio.muted && live && !tp.mock) finishAudio(false);
    else void audio.setOpen(open);
  }, [audio, tp, live, talking, muted, handsFree, pttHeld, finishAudio]);

  const ensureVoice = useCallback(() => {
    if (liveRef.current) return Promise.resolve(true);
    if (starting.current) return starting.current.promise;
    if (audio.drainingPlayback) audio.close(); // never overlap output from an earlier session
    const controller = new AbortController();
    attempt.current = controller;
    setCaption(null);
    setStatus("connecting");
    const owner = sessionEpoch.current;
    let playbackProblem: unknown;
    // ensureVoice is entered by Voice/Space before any authorization or transport awaits.
    // Starting output here retains the user gesture instead of waiting for the first server frame.
    if (!tp.mock) void audio.preparePlayback().catch((error) => {
      if (controller.signal.aborted || owner !== sessionEpoch.current) return;
      if (liveRef.current) reportPlayback(error, owner);
      else playbackProblem = error;
    });
    const promise = Promise.resolve().then(async () => {
      let connected = false;
      let setupNotice: string | undefined;
      let startFailure: ReturnType<typeof liveStartFailureNotice>;
      let pendingAudio = 0;
      const micOwned = () => !controller.signal.aborted && owner === sessionEpoch.current && liveRef.current;
      const failAudio = () => {
        if (!micOwned()) return;
        endSession(false);
        setStatus("unavailable");
        notify.push({ tone: "error", key: "voice-mic-delivery", text: "Part of this voice turn could not be sent. Start Voice again if you want to repeat it." });
      };
      const sendMic = (pcmBase64: string) => {
        if (!micOwned()) return;
        if (pendingAudio >= 24) { failAudio(); return; }
        ++pendingAudio;
        void tp.request<{ ok?: boolean }>("voice.audio", { pcmBase64 }, 1_500).then(
          (receipt) => { if (receipt?.ok !== true) failAudio(); },
          failAudio,
        ).finally(() => { --pendingAudio; });
      };
      try {
        if (controller.signal.aborted) return false;
        const auth = !tp.mock ? getAuthApi() : null;
        if (auth?.livePrepare) {
          const prepared = await auth.livePrepare();
          if (controller.signal.aborted) return false;
          if (!prepared.ok) {
            setupNotice = prepared.error;
            throw new Error("Live authorization unavailable");
          }
        }
        const response = await tp.request<{ ok: boolean; failure?: unknown }>("voice.start", {}, 45_000);
        if (controller.signal.aborted) return false;
        if (!response?.ok) {
          const recentLocalStop = lastLocalStopAt.current !== undefined && performance.now() - lastLocalStopAt.current < 15_000;
          startFailure = liveStartFailureNotice(response?.failure, recentLocalStop);
          throw new Error("Voice connection closed");
        }
        connected = true;
        lastLocalStopAt.current = undefined;
        if (!tp.mock) await audio.startMic(sendMic, controller.signal, (message) => {
          endSession(false);
          setStatus("unavailable");
          notify.push({ tone: "error", key: "voice-mic-disconnected", text: message });
        });
        if (controller.signal.aborted) return false;
        liveRef.current = true; setLive(true); setStatus("listening");
        if (playbackProblem) reportPlayback(playbackProblem, owner);
        return true;
      } catch (error) {
        if (!controller.signal.aborted) {
          endSession(false);
          setStatus("unavailable");
          const section = startFailure ? startFailure.action : "voice";
          notify.push({ tone: "error", key: "voice-start", text: startFailure?.text ?? (setupNotice || (error instanceof Error && error.name === "MicPermissionTimeoutError"
              ? "Live Voice stopped waiting for microphone permission. Answer or dismiss the system prompt, then start Voice again."
              : liveStartNotice(error, connected))),
            ...(section ? { action: { label: section === "connections" ? "Open AiMagic account" : "Open Live Voice setup",
              run: () => openSettingsSection({ navigate: (page) => layoutStore.setActive(page) }, section) } } : {}) });
        }
        return false;
      } finally {
        if (attempt.current === controller) attempt.current = null;
        if (starting.current?.controller === controller) starting.current = null;
      }
    });
    starting.current = { controller, promise };
    return promise;
  }, [tp, audio, endSession, reportPlayback]);

  const open = useCallback(async (on: boolean) => {
    if (on && !liveRef.current && !starting.current && !readyForExplicitStart()) return;
    talkRequested.current = on;
    if (!on || await ensureVoice()) setTalking(talkRequested.current);
  }, [ensureVoice, readyForExplicitStart]);

  /** The header pill / composer waveform button. */
  const toggleVoice = useCallback(async () => {
    if (handsFreeRef.current || liveRef.current || starting.current) { stopSession(); return; }
    if (!readyForExplicitStart()) return;
    handsFreeRef.current = true; setHandsFree(true);
    await open(true);
  }, [open, readyForExplicitStart, stopSession]);

  const voiceOn = handsFree || live;
  const voiceOnRef = useRef(false);
  voiceOnRef.current = voiceOn;
  const toggleMute = useCallback(() => { if (voiceOnRef.current) setMuted((m) => !m); }, []);

  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.isComposing || e.defaultPrevented || e.repeat ||
          isEditable(e.target) || layoutStore.getState().activityBar.active !== "chat" ||
          document.querySelector('[aria-modal="true"]:not([hidden])')) return;
      if (e.code === "Space" && !handsFreeRef.current) {
        e.preventDefault();
        if (pttEnding.current?.owner === sessionEpoch.current || (!liveRef.current && !starting.current && !readyForExplicitStart())) return;
        pttRequested.current = true; setPttHeld(true); void open(true);
      }
      else if (e.code === "KeyM" && liveRef.current) { e.preventDefault(); setMuted((m) => !m); }
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === "Space" && pttRequested.current) { if (!isEditable(e.target)) e.preventDefault(); release(true); }
    };
    const release = (intentional = false) => {
      if (!pttRequested.current) return;
      pttRequested.current = false; setPttHeld(false);
      if (!handsFreeRef.current && starting.current) endSession(false);
      else {
        if (!audio.muted && liveRef.current) finishAudio(intentional);
        void open(false);
      }
    };
    window.addEventListener("keydown", down); window.addEventListener("keyup", up);
    const blur = () => release(false);
    window.addEventListener("blur", blur);
    return () => { window.removeEventListener("keydown", down); window.removeEventListener("keyup", up); window.removeEventListener("blur", blur); };
  }, [audio, open, endSession, finishAudio, readyForExplicitStart]);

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
    clearTimeout(deadlineWarning.current);
    attempt.current?.abort();
    if (starting.current || liveRef.current) {
      tp.call("voice.stop");
      if (!tp.mock) void getAuthApi()?.liveCancel?.().catch(() => {});
    }
    audio.close();
  }, [audio, tp]);

  // Expose the already-enforced gate to the renderer, including temporary unmute for push-to-talk.
  const micActive = live && micOpen({ talking, userMuted: muted, handsFree, pttHeld });
  return { live, talking, voiceOn, handsFree, muted, micActive, status, caption, toggleVoice, toggleMute, stopSession, pushToTalk: open, liveRef };
}
