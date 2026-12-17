import { forwardRef, useEffect, useRef, useState, type ButtonHTMLAttributes } from "react";
import { createPortal } from "react-dom";
import { useApp } from "./appContext.js";
import { useWorkbench } from "./useWorkbench.js";
import { useContextMenu } from "../components/ContextMenu.js";
import { ConfirmDialog } from "../components/ConfirmDialog.js";
import { StatusPopover } from "../components/StatusPopover.js";
import { CountUp } from "../components/Motion.js";
import { AlertIcon, CheckCircleIcon, CheckIcon, FolderIcon, GearIcon, InfoIcon, MicIcon, MicOffIcon, MoonIcon, PlugIcon, ShieldAlertIcon, SpinnerIcon, SunIcon, TasksIcon, TrashIcon, XCircleIcon } from "../components/Icons.js";
import { PanelBottomIcon, PanelRightIcon, SidebarIcon } from "./icons.js";
import { ALLOW_ALL_POINTS, MODES, modeInfo, type Mode } from "../lib/modes.js";
import { runningCount } from "../lib/tasks.js";
import { problemCounts } from "../lib/workbench/problems.js";
import { useFeed } from "../lib/workbench/feed.js";
import { notify, useNotify } from "../lib/workbench/notify.js";
import { unreadCount, unreadTone } from "../lib/workbench/notifications.js";
import { revealPanel } from "../lib/workbench/bus.js";
import { gitDirty, useProjectInfo } from "../hooks/useProjectInfo.js";
import { useTransport } from "../hooks/useTransport.js";
import { openSettingsSection } from "./settingsNav.js";
import { useLayout } from "../lib/layout/useLayout.js";
import { subscribeLevels } from "../audio/levels.js";
import { getMotionPref } from "../lib/motion.js";
import { copyText } from "../lib/clipboard.js";
import { timeAgo } from "../lib/format.js";

type BtnProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label" | "title"> & { label: string; tip?: string; tone?: "ok" | "warn" | "bad" | "dim" | "accent" };

/** A status bar control: always focusable (roving tabindex is set by the bar), always labelled, always with a tooltip. */
export const SbButton = forwardRef<HTMLButtonElement, BtnProps>(function SbButton({ label, tip, tone, className, children, ...rest }, ref) {
  return <button ref={ref} type="button" className={`sb-btn${tone ? ` ${tone}` : ""}${className ? ` ${className}` : ""}`} aria-label={label} title={tip ?? label} {...rest}>{children}</button>;
});

/* ---------------- left ---------------- */

export function WorkspaceItem() {
  const { ws } = useApp();
  const wb = useWorkbench();
  const menu = useContextMenu("Working folder");
  const btn = useRef<HTMLButtonElement>(null);
  const name = ws.workspace?.name ?? "No folder";
  const open = () => {
    const r = btn.current!.getBoundingClientRect();
    const recent = (ws.workspace?.recent ?? []).slice(0, 8);
    menu.openAt(r.left, r.top - 4, [
      ...recent.map((x) => ({ id: `r:${x.path}`, label: x.name || x.path, icon: x.path === ws.workspace?.cwd ? <CheckIcon size={14} /> : undefined, onSelect: () => { if (x.path !== ws.workspace?.cwd) wb.pickWorkspace(x.path); } })),
      ...(recent.length ? [{ id: "sep", separator: true as const }] : []),
      { id: "browse", label: "Choose another folder…", icon: <FolderIcon size={14} />, onSelect: wb.openWorkspace },
      { id: "index", label: "Workspace index settings", onSelect: () => openSettingsSection(wb, "files") },
    ], true);
  };
  return (
    <>
      <SbButton ref={btn} label={`Working folder: ${name}. Click for recent folders`} tip={`${ws.workspace?.cwd ?? "No working folder"}\nClick to change the working folder`} aria-haspopup="menu" aria-expanded={menu.open} onClick={open}><FolderIcon size={14} /><span className="sb-text sb-ws">{name}</span></SbButton>
      {menu.element}
    </>
  );
}

export function BranchItem() {
  const info = useProjectInfo();
  const g = info?.git;
  if (!g?.branch) return null;
  const dirty = gitDirty(g);
  const parts = [g.staged ? `${g.staged} staged` : "", g.modified ? `${g.modified} modified` : "", g.untracked ? `${g.untracked} untracked` : "", g.deleted ? `${g.deleted} deleted` : "", g.conflicts ? `${g.conflicts} conflicts` : ""].filter(Boolean);
  const detail = dirty ? parts.join(", ") || "uncommitted changes" : "clean";
  const copy = async () => { notify.push({ text: (await copyText(g.branch!)) ? `Copied branch name “${g.branch}”.` : "Could not copy the branch name.", tone: "ok", key: "copy-branch" }); };
  return (
    <SbButton label={`Git branch ${g.branch}, ${detail}. Click to copy the name`} tip={`Branch ${g.branch} (${detail})\nClick to copy the branch name`} tone={g.conflicts ? "bad" : undefined} onClick={() => void copy()}>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="6" cy="6" r="2.2" /><circle cx="6" cy="18" r="2.2" /><circle cx="18" cy="8" r="2.2" /><path d="M6 8.2v7.6M18 10.2c0 4-6 3-11 6.3" /></svg>
      <span className="sb-text">{g.branch}</span>{dirty && <span className="sb-dirty" aria-hidden="true" title="Uncommitted changes">●</span>}
    </SbButton>
  );
}

export function TasksItem() {
  const { taskStore } = useApp();
  const wb = useWorkbench();
  if (!taskStore.available) return null;
  const n = runningCount(taskStore.tasks);
  return <SbButton label={n ? `${n} task${n === 1 ? "" : "s"} running. Open Tasks` : "No tasks running. Open Tasks"} tone={n ? "accent" : "dim"} onClick={() => wb.navigate("tasks")}><TasksIcon size={14} /><CountUp className="sb-num" value={n} initial={false} /><span className="sb-text sb-opt">running</span></SbButton>;
}

export function ProblemsItem() {
  const c = problemCounts(useFeed((s) => s.problems));
  const text = c.total ? `${c.errors} error${c.errors === 1 ? "" : "s"}, ${c.warnings} warning${c.warnings === 1 ? "" : "s"}` : "No problems";
  return (
    <SbButton label={`Problems: ${text}. Open the Problems panel`} tone={c.errors ? "bad" : c.warnings ? "warn" : undefined} onClick={() => revealPanel("bottomPanel", "problems", { focus: true })}>
      <XCircleIcon size={14} /><CountUp className="sb-num" value={c.errors} initial={false} /><AlertIcon size={14} /><CountUp className="sb-num" value={c.warnings} initial={false} />
    </SbButton>
  );
}

export function ModeItem() {
  const { mode } = useApp();
  const menu = useContextMenu("Permission mode");
  const btn = useRef<HTMLButtonElement>(null);
  const [confirm, setConfirm] = useState(false);
  if (mode.unsupported) return null;
  const info = modeInfo(mode.mode);
  const choose = (m: Mode) => { if (m === "allow-all" && mode.mode !== "allow-all") setConfirm(true); else if (m !== mode.mode) void mode.setMode(m); };
  const open = () => {
    const r = btn.current!.getBoundingClientRect();
    menu.openAt(r.left, r.top - 4, MODES.map((m) => ({ id: m.id, label: m.label, icon: m.id === mode.mode ? <CheckIcon size={14} /> : undefined, danger: m.warn, onSelect: () => choose(m.id) })), true);
  };
  return (
    <>
      <SbButton ref={btn} className="sb-mode" label={`Permission mode: ${info.label}. Click to change`} tip={`${info.label}: ${info.desc}\nClick to change`} aria-haspopup="menu" aria-expanded={menu.open} onClick={open}>
        {mode.mode === "allow-all" ? <ShieldAlertIcon size={14} /> : <span className="mode-dot" aria-hidden="true" />}<span className="sb-text">{info.short}</span>{mode.pending && <SpinnerIcon size={12} className="spin" />}
      </SbButton>
      {menu.element}
      {confirm && createPortal(
        <ConfirmDialog title="Turn on Allow all?" confirmLabel="Turn on Allow all" onConfirm={() => { setConfirm(false); void mode.setMode("allow-all"); }} onCancel={() => setConfirm(false)}>
          <ul>{ALLOW_ALL_POINTS.map((t) => <li key={t}>{t}</li>)}</ul>
        </ConfirmDialog>, document.body)}
    </>
  );
}

export function MockItem() {
  const { tp } = useApp();
  return tp.mock ? <span className="badge sb-badge" title="Demo data: nothing here is real">mock data</span> : null;
}

/* ---------------- right ---------------- */

export function BackendItem() {
  const { ws } = useApp();
  const st = ws.backend;
  const text = st === "ready" ? "Backend ready" : st === "offline" ? "Backend not responding" : "Connecting to backend";
  return (
    <SbButton label={`${text}. Click to check again`} tone={st === "ready" ? "ok" : st === "offline" ? "bad" : "warn"} onClick={() => { ws.refreshWorkspace(); notify.push({ text: `${text}.`, tone: st === "ready" ? "ok" : "warn", key: "backend" }); }}>
      {st === "ready" ? <CheckCircleIcon size={14} /> : st === "offline" ? <AlertIcon size={14} /> : <SpinnerIcon size={14} className="spin" />}
      <span className="sb-text">{st === "ready" ? "Ready" : st === "offline" ? "Offline" : "Connecting"}</span>
    </SbButton>
  );
}

import { getAuthApi, type AiMagicQuota } from "../lib/auth.js";

interface Conn { id: string; name?: string; configured?: boolean; detail?: string }
/** AiMagic account & live quota status from `connections.status` + `auth.quota()`. */
export function ModelItem() {
  const tp = useTransport();
  const wb = useWorkbench();
  const [list, setList] = useState<Conn[] | null>(null);
  const [quota, setQuota] = useState<AiMagicQuota | null>(null);
  useEffect(() => {
    let alive = true;
    const auth = getAuthApi();
    const load = () => {
      void tp.request("connections.status").then((r) => { if (alive && Array.isArray(r)) setList(r as Conn[]); }, () => {});
      if (auth) void auth.quota().then((r) => { if (alive && r.ok && r.quota) setQuota(r.quota); }, () => {});
    };
    load();
    const off = tp.onEvent((ev) => { if (ev === "connections.changed" || ev === "chat.done") load(); });
    const offAuth = auth?.onSessionChanged((s) => { if (alive) { setQuota(s.quota); load(); } });
    return () => { alive = false; off(); offAuth?.(); };
  }, [tp]);
  const a = list?.find((c) => c.id === "aimagic");
  if (!a) return null;
  const quotaText = quota && quota.limit !== null ? `${quota.remaining ?? 0}/${quota.limit} left` : null;
  const text = a.configured ? (quotaText ? `AiMagic · ${quotaText}` : "AiMagic ready") : "AiMagic: sign in";
  const lowQuota = quota && quota.limit !== null && quota.limit > 0 && (quota.remaining ?? 0) <= Math.max(2, Math.floor(quota.limit * 0.1));
  const all = (list ?? []).map((c) => `${c.name ?? c.id}: ${c.configured ? "ready" : "not set"}${c.detail ? ` (${c.detail})` : ""}`).join("\n");
  return <SbButton label={`AI: ${text}. Open Settings, Plugin Marketplace`} tip={`${all}\nClick to open Settings > Plugin Marketplace`} tone={!a.configured || lowQuota ? "warn" : undefined} onClick={() => openSettingsSection(wb, "connections")}><PlugIcon size={14} /><span className="sb-text">{text}</span></SbButton>;
}

export function VoiceItem() {
  const { voice } = useApp();
  const wb = useWorkbench();
  const lvl = useRef<HTMLSpanElement>(null);
  const active = voice.voiceOn;
  const connecting = voice.status === "connecting";
  useEffect(() => {
    if (!active) return;
    return subscribeLevels((src, v) => { if (src === "mic" && lvl.current) lvl.current.style.transform = `scaleX(${getMotionPref() === "off" ? 0 : Math.min(1, Math.max(0, v))})`; });
  }, [active]);
  const state = connecting ? "Connecting voice" : !active ? "Voice off" : voice.muted ? "Microphone muted" : voice.talking ? "Listening" : "Voice on";
  const action = connecting ? "Cancel the voice connection" : !active ? "Start voice" : voice.muted ? "Unmute the microphone" : "Mute the microphone";
  return (
    <>
    <SbButton label={`${state}. ${action}`} tip={`${state}\n${action}`}
      aria-pressed={active && !connecting ? voice.muted : undefined} tone={connecting || (active && voice.muted) ? "warn" : active ? "ok" : "dim"} onClick={() => (active && !connecting ? voice.toggleMute() : void voice.toggleVoice())}>
      {active && voice.muted ? <MicOffIcon size={14} /> : <MicIcon size={14} />}
      {active && !connecting && !voice.muted ? <span className="sb-level" aria-hidden="true"><i ref={lvl} /></span> : <span className="sb-text sb-opt">{connecting ? "Connecting" : active ? "Muted" : "Voice off"}</span>}
    </SbButton>
    <SbButton label="Open Live Voice setup" tone="dim" onClick={() => openSettingsSection(wb, "voice")}>
      <GearIcon size={13} />
    </SbButton>
    </>
  );
}

export function ThemeItem() {
  const { theme } = useApp();
  const menu = useContextMenu("Color theme");
  const btn = useRef<HTMLButtonElement>(null);
  const all = [...theme.builtins, ...theme.userThemes];
  const shown = all.find((t) => t.id === theme.themeId)?.name ?? "Theme";
  const open = () => {
    const r = btn.current!.getBoundingClientRect();
    const cur = theme.pref;
    menu.openAt(r.left, r.top - 4, [
      { id: "system", label: "System (follow OS)", icon: cur === "system" ? <CheckIcon size={14} /> : undefined, onSelect: () => theme.setPref("system") },
      { id: "sep", separator: true },
      ...all.map((t) => ({ id: t.id, label: t.name, icon: cur === t.id ? <CheckIcon size={14} /> : undefined, onSelect: () => theme.setPref(t.id) })),
    ], true);
  };
  return (
    <>
      <SbButton ref={btn} label={`Color theme: ${shown}. Click to change`} aria-haspopup="menu" aria-expanded={menu.open} onClick={open}>
        {theme.resolved === "dark" ? <MoonIcon size={14} /> : <SunIcon size={14} />}<span className="sb-text sb-opt">{shown}</span>
      </SbButton>
      {menu.element}
    </>
  );
}

export function LayoutItem() {
  const wb = useWorkbench();
  const z = useLayout().zones;
  return (
    <span className="sb-group" role="group" aria-label="Layout">
      <SbButton label={wb.sideBarShown ? "Hide side bar" : "Show side bar"} tip="Toggle side bar (Ctrl+B)" aria-pressed={wb.sideBarShown} onClick={wb.toggleSideBar}><SidebarIcon size={14} /></SbButton>
      <SbButton label={z.bottomPanel.visible ? "Hide panel" : "Show panel"} tip="Toggle panel (Ctrl+J)" aria-pressed={z.bottomPanel.visible} onClick={wb.toggleBottomPanel}><PanelBottomIcon size={14} /></SbButton>
      <SbButton label={z.rightPanel.visible ? "Hide right panel" : "Show right panel"} tip="Toggle right panel (Ctrl+Alt+B)" aria-pressed={z.rightPanel.visible && !wb.narrow} disabled={wb.narrow} onClick={wb.toggleRightPanel}><PanelRightIcon size={14} /></SbButton>
    </span>
  );
}

const TONE_IC = { info: <InfoIcon size={14} />, ok: <CheckCircleIcon size={14} />, warn: <AlertIcon size={14} />, error: <XCircleIcon size={14} /> } as const;

export function BellItem() {
  const { notes } = useNotify();
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const unread = unreadCount(notes), tone = unreadTone(notes);
  useEffect(() => { if (open) notify.markRead(); }, [open, notes.items.length]);
  return (
    <>
      <SbButton ref={btn} label={unread ? `Notifications, ${unread} unread` : "Notifications"} tone={tone === "error" ? "bad" : tone === "warn" ? "warn" : unread ? "accent" : undefined} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 9a6 6 0 0 1 12 0c0 6 2 7 2 7H4s2-1 2-7z" /><path d="M10 20a2 2 0 0 0 4 0" /></svg>
        {unread > 0 && <span className="sb-num">{unread > 99 ? "99+" : unread}</span>}
      </SbButton>
      <StatusPopover open={open} anchor={btn} onClose={() => setOpen(false)} label="Notifications">
        <div className="np-head"><b>Notifications</b><button type="button" className="btn small" disabled={!notes.items.length} onClick={() => notify.clearNotes()}><TrashIcon size={14} /> Clear</button></div>
        {notes.items.length === 0 ? <p className="np-empty">No notifications. Recent notices such as “files restored” or “copied” are listed here.</p> : (
          <ul className="np-list" aria-label="Recent notifications">
            {notes.items.map((n) => (
              <li key={n.id} className={`np-item ${n.tone}`}>
                <span className="np-ic" aria-hidden="true">{TONE_IC[n.tone]}</span>
                <span className="np-text">{n.text}{n.count > 1 ? <span className="muted"> ×{n.count}</span> : null}</span>
                <span className="np-time">{timeAgo(n.ts)}</span>
              </li>
            ))}
          </ul>
        )}
      </StatusPopover>
    </>
  );
}
