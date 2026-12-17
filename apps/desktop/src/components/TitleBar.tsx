import { useEffect, useState } from "react";
import { MayaMark } from "./MayaMark.js";
import { APP_NAME } from "../lib/appName.js";
import { CloseIcon, GearIcon, MaximizeIcon, MenuIcon, MinimizeIcon, RestoreIcon, SearchIcon } from "./Icons.js";
import { Button, IconButton } from "../ui/index.js";

interface Props {
  title: string; sideBarShown: boolean; onToggleSidebar: () => void;
  onSearch: () => void; onSettings: () => void;
}

function WindowControls() {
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
      <IconButton data-sidebar-toggle="" aria-controls="workbench-sidebar" aria-label={p.sideBarShown ? "Hide side bar" : "Show side bar"} aria-expanded={p.sideBarShown} aria-keyshortcuts="Control+B" shortcut={["Ctrl", "B"]} size="sm" icon={<MenuIcon size={16} />} onClick={p.onToggleSidebar} />
      <div className="tb-title" title={p.title}><MayaMark size={22} /><strong>{APP_NAME}</strong></div>
      <div className="tb-spacer" />
      <div className="spatial-window-tools" role="group" aria-label="Workspace tools">
        <Button size="sm" variant="ghost" className="wb-header-search" aria-label="Search conversations" iconLeading={<SearchIcon size={16} />} onClick={p.onSearch}><span>Search conversations</span></Button>
        <IconButton aria-label="Settings" size="sm" icon={<GearIcon size={16} />} onClick={p.onSettings} />
      </div>
      <WindowControls />
    </header>
  );
}
