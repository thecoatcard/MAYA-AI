import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { APP_NAME } from "../lib/appName.js";
import { prefsStore } from "../lib/workbench/prefs.js";
import { Button, Dialog } from "../ui/index.js";
import { SpeakerIcon, StopIcon } from "./Icons.js";
import { openSettingsSection } from "../workbench/settingsNav.js";
import { useWorkbench } from "../workbench/useWorkbench.js";

const steps = [
  { title: "Pick a working folder", text: "This is where Maya searches for files and saves your work." },
  { title: "Connect Gemini", text: "Add a Gemini key in Connections to use chat, voice mode, and reply audio." },
  { title: "Start a conversation", text: "Type a request or turn on voice. Use @ to attach context and / to find commands." },
];
const GuideContext = createContext<() => void>(() => {});
export const useOpenStartupGuide = () => useContext(GuideContext);

export function StartupGuideProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(() => {
    const query = new URLSearchParams(typeof location === "undefined" ? "" : location.search);
    return query.get("mock") === "1" ? query.get("guide") === "1" && !prefsStore.get().startupGuideSeen
      : !prefsStore.get().startupGuideSeen;
  });
  const close = () => { setOpen(false); prefsStore.set({ startupGuideSeen: true }); };
  return (
    <GuideContext.Provider value={() => setOpen(true)}>
      {children}
      {open && <StartupGuide close={close} />}
    </GuideContext.Provider>
  );
}

function StartupGuide({ close }: { close: () => void }) {
  const wb = useWorkbench();
  const audio = useRef<HTMLAudioElement>(null);
  const [speaking, setSpeaking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    const player = audio.current;
    return () => { player?.pause(); };
  }, []);
  const playbackFailed = () => {
    setSpeaking(false);
    setProblem("Couldn’t play the narration. You can read the guide below.");
  };
  const listen = () => {
    const player = audio.current;
    if (!player) return;
    if (!player.paused) { player.pause(); player.currentTime = 0; return; }
    setProblem(null);
    void player.play().catch((error: unknown) => {
      // Stop or dismiss can abort a load while playback is starting.
      if (audio.current === player && !(error instanceof DOMException && error.name === "AbortError")) playbackFailed();
    });
  };

  const connections = () => { close(); openSettingsSection(wb, "connections"); };
  const files = () => { close(); openSettingsSection(wb, "files"); };
  return (
    <Dialog open onClose={close} title={`Welcome to ${APP_NAME}`} description="Get started in three steps. You can reopen this guide from Settings → General."
      footer={<>
        <Button variant="secondary" onClick={connections}>Open Connections</Button>
        <Button variant="primary" onClick={close}>Done</Button>
      </>}>
      <audio ref={audio} src="/maya-startup-guide.wav" preload="none" onPlay={() => setSpeaking(true)}
        onPause={() => setSpeaking(false)} onEnded={() => setSpeaking(false)} onError={playbackFailed} />
      <Button variant="secondary" aria-pressed={speaking} onClick={listen}
        iconLeading={speaking ? <StopIcon size={16} /> : <SpeakerIcon size={16} />}>
        {speaking ? "Stop narration" : "Hear the guide"}
      </Button>
      {problem && <p role="status">{problem}</p>}
      <ol className="startup-steps">
        {steps.map(({ title, text }, index) => <li key={title}><strong>{title}</strong><p>{text}</p>
          {index === 0 && <button type="button" className="link" onClick={files}>Open working folder settings</button>}
        </li>)}
      </ol>
    </Dialog>
  );
}
