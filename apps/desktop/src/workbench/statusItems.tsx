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

export function recentFolderLabels<T extends { path: string; name?: string }>(recent: readonly T[]) {
  const names = new Map<string, number>();
  const key = (entry: T) => (entry.name || entry.path).trim().toLowerCase();
  for (const entry of recent) names.set(key(entry), (names.get(key(entry)) ?? 0) + 1);
  return recent.map(entry => ({ entry, label: (names.get(key(entry)) ?? 0) > 1
    ? (entry.name || entry.path) + " (" + entry.path + ")" : entry.name || entry.path }));
}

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
      ...recentFolderLabels(recent).map(({ entry: x, label }) => ({ id: `r:${x.path}`, label, icon: x.path === ws.workspace?.cwd ? <CheckIcon size={14} /> : undefined, onSelect: () => { if (x.path !== ws.workspace?.cwd) wb.pickWorkspace(x.path); } })),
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

export async function copyBranchNotice(branch: string, copy = copyText) {
  const copied = await copy(branch).catch(() => false);
  return { text: copied ? 'Copied branch name "' + branch + '".' : "Could not copy the branch name.", tone: copied ? "ok" as const : "warn" as const, key: "copy-branch" };
}

export function BranchItem() {
  const info = useProjectInfo();
  const g = info?.git;
  if (!g?.branch) return null;
  const dirty = gitDirty(g);
  const parts = [g.staged ? `${g.staged} staged` : "", g.modified ? `${g.modified} modified` : "", g.untracked ? `${g.untracked} untracked` : "", g.deleted ? `${g.deleted} deleted` : "", g.conflicts ? `${g.conflicts} conflicts` : ""].filter(Boolean);
  const detail = dirty ? parts.join(", ") || "uncommitted changes" : "clean";
  const branch = g.branch;
  const copy = async () => { notify.push(await copyBranchNotice(branch)); };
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
  const refresh = async () => {
    const checked = await ws.refreshWorkspace();
    if (!checked) return;
    notify.push({ text: checked === "ready" ? "Backend ready." : "Backend not responding.", tone: checked === "ready" ? "ok" : "warn", key: "backend" });
  };
  return (
    <SbButton label={`${text}. Click to check again`} tone={st === "ready" ? "ok" : st === "offline" ? "bad" : "warn"} onClick={() => void refresh()}>
      {st === "ready" ? <CheckCircleIcon size={14} /> : st === "offline" ? <AlertIcon size={14} /> : <SpinnerIcon size={14} className="spin" />}
      <span className="sb-text">{st === "ready" ? "Ready" : st === "offline" ? "Offline" : "Connecting"}</span>
    </SbButton>
  );
}

import { dailyQuotaMeasured, getAuthApi, type AuthSession } from "../lib/auth.js";

type AccountIndicator =
  | { kind: "checking" | "unavailable" | "configured" | "signed-out" | "expired" | "superseded" | "invalid" | "syncing" }
  | { kind: "verified"; quota: AuthSession["quota"]; role?: string | null; checkingQuota?: boolean };

function accountIndicator(session: AuthSession): AccountIndicator {
  if (session.expired) return { kind: "expired" };
  if (session.sessionReason === "superseded" || session.sessionReason === "invalid") return { kind: session.sessionReason };
  if (session.offline || session.verification === "denied") return { kind: "unavailable" };
  if (session.verification === "unverified") return { kind: "configured" };
  if (!session.authenticated) return { kind: "signed-out" };
  if (session.sidecarSync === "pending") return { kind: "syncing" };
  return session.verification === "verified" && session.email
    ? { kind: "verified", quota: session.quota, role: session.role }
    : { kind: "configured" };
}

/** Publish verified identity first and bind the optional quota receipt to this exact Main session. */
export function ModelItem() {
  const tp = useTransport();
  const wb = useWorkbench();
  const [sample, setSample] = useState<{ transport: typeof tp; indicator: AccountIndicator } | null>(null);
  useEffect(() => {
    let alive = true;
    let generation = 0;
    let billing: { refreshAgain: boolean } | undefined;
    const auth = getAuthApi();
    const show = (indicator: AccountIndicator) => setSample({ transport: tp, indicator });
    const load = async (bill?: { refreshAgain: boolean }, session?: AuthSession) => {
      if (!bill) billing = undefined;
      const current = ++generation;
      if (!session) show({ kind: "checking" });
      const stillCurrent = () => alive && current === generation && !bill?.refreshAgain;
      try {
        let indicator: AccountIndicator;
        if (auth) {
          const account = session ?? await auth.status();
          indicator = accountIndicator(account);
          if (indicator.kind === "verified" && account.quotaScope && !indicator.quota && stillCurrent()) {
            show({ kind: "verified", quota: null, role: account.role, checkingQuota: true });
            try {
              const result = await auth.quota(account.quotaScope);
              indicator = { kind: "verified", quota: result.ok ? result.quota ?? null : null, role: account.role };
            } catch { indicator = { kind: "verified", quota: null, role: account.role }; }
          }
        } else {
          const rows = await tp.request("connections.status");
          const a = Array.isArray(rows) ? rows.find((row) => row?.id === "aimagic") : null;
          indicator = { kind: a?.configured === true ? "configured" : a?.configured === false ? "signed-out" : "unavailable" };
        }
        if (stillCurrent()) show(indicator);
      } catch {
        if (stillCurrent()) show({ kind: "unavailable" });
      }
    };
    const generationSettled = () => {
      if (!auth) return;
      if (billing) { billing.refreshAgain = true; return; }
      const batch = billing = { refreshAgain: false };
      show({ kind: "checking" });
      void Promise.resolve().then(async () => {
        // Settlements during the same tick share the same read. Settlements during
        // that read get one trailing read rather than publishing its stale sample.
        while (alive && billing === batch) {
          batch.refreshAgain = false;
          await load(batch);
          if (!batch.refreshAgain) break;
        }
        if (billing === batch) billing = undefined;
      });
    };
    const off = tp.onEvent((ev, data) => {
      if (ev === "connections.changed" || ev === "sidecar.reconnected") void load();
      if (ev === "account.generation-settled" || (ev === "chat.done" && !data?.command && data?.usageObserved === true)) generationSettled();
      if (ev === "sidecar.disconnected") {
        generation++;
        billing = undefined;
        show({ kind: "unavailable" });
      }
    });
    const offAuth = auth?.onSessionChanged((session) => {
      if (!alive) return;
      void load(undefined, session);
    });
    load();
    return () => { alive = false; off(); offAuth?.(); };
  }, [tp]);
  const status: AccountIndicator = sample?.transport === tp ? sample.indicator : { kind: "checking" };
  const quota = status.kind === "verified" ? status.quota : null;
  const measured = status.kind === "verified" && quota && dailyQuotaMeasured(quota, status.role);
  const known = measured && quota && typeof quota.remaining === "number" && Number.isFinite(quota.remaining) &&
    typeof quota.limit === "number" && Number.isFinite(quota.limit);
  const labels = {
    checking: "AiMagic: checking",
    configured: "AiMagic: configured, not verified",
    unavailable: "AiMagic: unavailable",
    "signed-out": "AiMagic: sign in",
    expired: "AiMagic: session expired",
    superseded: "AiMagic: session replaced by a newer sign-in",
    invalid: "AiMagic: saved sign-in invalid",
    syncing: "AiMagic: syncing account",
  };
  const text = status.kind !== "verified" ? labels[status.kind]
    : known && quota ? `AiMagic · ${quota.remaining}/${quota.limit} legacy requests left`
      : quota?.limit === null ? `AiMagic: verified, no daily legacy request limit${measured ? "" : ", usage not measured"}`
      : status.checkingQuota ? "AiMagic: verified, checking quota" : "AiMagic: verified, quota unavailable";
  const low = known && quota && quota.limit! > 0 && quota.remaining! <= Math.max(2, Math.floor(quota.limit! * 0.1));
  return <SbButton label={`AI: ${text}.${status.kind === "verified" ? " Legacy text and Speak quota only; not Native Live Voice." : ""} Open Settings, Plugin Marketplace`} tone={status.kind !== "verified" || low ? "warn" : undefined} onClick={() => openSettingsSection(wb, "connections")}><PlugIcon size={14} /><span className="sb-text">{text}</span></SbButton>;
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
