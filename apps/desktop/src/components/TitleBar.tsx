import { useEffect, useState } from "react";
import { MuteButton } from "./MuteButton.js";
import { APP_NAME } from "../lib/appName.js";
import type { Page } from "../lib/types.js";
import { CloseIcon, MaximizeIcon, MenuIcon, MinimizeIcon, RestoreIcon, WaveformIcon } from "./Icons.js";
import { Button, IconButton } from "../ui/index.js";

/**
 * Title bar props. The layout toggles, theme switch and the overflow menu were removed in Stage 3 (UI-011): the status bar, the activity bar and
 * the keyboard shortcuts already carry them. The props stay so the shell's call site does not change.
 */
interface Props {
  title: string; sideBarShown: boolean; onToggleSidebar: () => void;
  bottomShown: boolean; onToggleBottom: () => void; rightShown: boolean; onToggleRight: () => void;
  voiceOn: boolean; voiceConnecting: boolean; voiceTalking: boolean; onToggleVoice: () => void; muted: boolean; onToggleMute: () => void;
  resolvedTheme: "light" | "dark"; onToggleTheme: () => void;
  onNavigate: (p: Page) => void; onOpenWorkspace?: () => void;
}

export function WindowControls() {
  const win = window.coatcard?.win;
  const [max, setMax] = useState(false);
  useEffect(() => {
    if (!win) return;
    let alive = true;
    win.isMaximized().then((v) => alive && setMax(v)).catch(() => {});
    const off = win.onMaximizeChange((v) => setMax(v));
    return () => { alive = false; off?.(); };
  }, [win]);
  if (!win) return null;
  return (
    <div className="win-controls">
      <button className="win-btn" aria-label="Minimize" onClick={() => win.minimize()}><MinimizeIcon size={16} /></button>
      <button className="win-btn" aria-label={max ? "Restore" : "Maximize"} onClick={() => win.toggleMaximize()}>{max ? <RestoreIcon size={16} /> : <MaximizeIcon size={14} />}</button>
      <button className="win-btn close" aria-label="Close" onClick={() => win.close()}><CloseIcon size={16} /></button>
    </div>
  );
}

export function TitleBar(p: Props) {
  return (
    <header className="titlebar" data-pane="titlebar" tabIndex={-1}>
      <IconButton aria-label={p.sideBarShown ? "Hide side bar" : "Show side bar"} aria-expanded={p.sideBarShown} aria-keyshortcuts="Control+B" shortcut={["Ctrl", "B"]} size="sm" icon={<MenuIcon size={16} />} onClick={p.onToggleSidebar} />
      <div className="tb-title"><strong>{APP_NAME}</strong><span>{p.title}</span></div>
      <div className="tb-spacer" />
      <Button className={`voice-pill ${p.voiceOn ? "on" : ""} ${p.voiceTalking ? "talking" : ""}`} size="sm" aria-pressed={p.voiceOn} aria-label={p.voiceConnecting ? "Cancel voice connection" : p.voiceOn ? "Turn voice off" : "Turn voice on"} iconLeading={<WaveformIcon size={14} />} onClick={p.onToggleVoice}>
        {p.voiceConnecting ? "Connecting" : p.voiceOn ? "Voice on" : "Voice off"}
      </Button>
      {p.voiceOn && !p.voiceConnecting && <MuteButton muted={p.muted} voiceOn={p.voiceOn} onToggle={p.onToggleMute} className="outlined" />}
      <WindowControls />
    </header>
  );
}
