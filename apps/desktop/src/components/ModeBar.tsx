import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { Mode } from "../lib/modes.js";
import { ALLOW_ALL_POINTS, MODES, modeInfo } from "../lib/modes.js";
import { runningCount, type Job, type useJobs } from "../hooks/useJobs.js";
import { newerCount, type Checkpoint, type useCheckpoints } from "../hooks/useCheckpoints.js";
import { fmtDuration, formatSize, plural, timeAgo } from "../lib/format.js";
import { AlertIcon, CheckIcon, ChevronDown, RefreshIcon, ShieldAlertIcon, SpinnerIcon, TerminalIcon } from "./Icons.js";
import { Popover } from "./Popover.js";
import { JobsList } from "./JobsList.js";
import { isNarrow, revealPanel } from "../lib/workbench/bus.js";
import { usePanelViews } from "../workbench/registry.js";

/* ---------------- Mode pill + menu ---------------- */

/** Chip tone per permission mode (Stage 1 recipe, data-tone). */
export const MODE_TONE: Record<Mode, "info" | "ok" | "accent" | "warn"> = { manual: "info", "auto-edit": "ok", plan: "accent", "allow-all": "warn" };

interface ModeProps { mode: Mode; pending?: Mode; onSet: (m: Mode) => void }
/** `scope="task"`: the pill sets the mode of one task (menu opens downward, no Shift+Tab hints, names the task in its label). */
interface PillProps extends ModeProps { scope?: "task"; taskName?: string; disabled?: boolean }

export function ModePill({ mode, pending, onSet, scope, taskName, disabled }: PillProps) {
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const info = modeInfo(mode);
  const close = useCallback(() => { setOpen(false); setConfirm(false); }, []);

  // Focus the current mode when the menu opens, the safe choice (Cancel) when the confirmation opens.
  useEffect(() => {
    if (!open) return;
    const root = list.current;
    if (!root) return;
    const target = confirm ? root.querySelector<HTMLElement>("[data-autofocus]") : root.querySelector<HTMLElement>('[aria-checked="true"]');
    target?.focus();
  }, [open, confirm]);

  const choose = (m: Mode) => {
    if (m === "allow-all" && mode !== "allow-all") { setConfirm(true); return; }
    close(); btn.current?.focus();
    if (m !== mode) onSet(m);
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") { e.stopPropagation(); if (confirm) setConfirm(false); else { close(); btn.current?.focus(); } return; }
    const items = Array.from(list.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? []);
    if (!items.length || confirm) return;
    const i = items.indexOf(document.activeElement as HTMLElement);
    const go = (n: number) => { e.preventDefault(); items[(n + items.length) % items.length]!.focus(); };
    if (e.key === "ArrowDown") go(i + 1); else if (e.key === "ArrowUp") go(i - 1); else if (e.key === "Home") go(0); else if (e.key === "End") go(items.length - 1);
  };

  return (
    <div className="menu-anchor">
      <button ref={btn} type="button" className={`mode-pill${pending ? " busy" : ""}`} data-mode={mode} data-tone={MODE_TONE[mode]} aria-haspopup="dialog" aria-expanded={open}
        disabled={disabled} aria-label={scope === "task" ? `Permission mode of ${taskName ?? "this task"}: ${info.label}. Click to change` : `Permission mode: ${info.label}. Shift+Tab in the message box cycles modes`} title={`${info.label}: ${info.desc}`} onClick={() => (open ? close() : setOpen(true))}>
        {mode === "allow-all" ? <ShieldAlertIcon size={14} /> : <span className="mode-dot" aria-hidden="true" />}
        <span className="mode-label">{info.short}</span>
        {pending ? <SpinnerIcon size={12} className="spin" /> : <ChevronDown size={12} />}
      </button>
      <Popover open={open} onClose={close} align="left" className={`${scope === "task" ? "" : "up "}mode-menu`} role="dialog" label={scope === "task" ? "Task permission mode" : "Permission mode"}>
        <div ref={list} onKeyDown={onKey}>
          {confirm ? (
            <div className="mode-confirm" role="alertdialog" aria-labelledby="allow-all-title">
              <p id="allow-all-title" className="mode-confirm-title"><AlertIcon size={16} /> Turn on Allow all?</p>
              <ul>{ALLOW_ALL_POINTS.map((t) => <li key={t}>{t}</li>)}</ul>
              <div className="mode-confirm-actions">
                <button type="button" className="btn small" data-autofocus onClick={() => setConfirm(false)}>Cancel</button>
                <button type="button" className="btn small danger" onClick={() => { close(); btn.current?.focus(); onSet("allow-all"); }}>Turn on Allow all</button>
              </div>
            </div>
          ) : (
            <div role="menu" aria-label="Permission modes">
              {MODES.map((m) => (
                <button key={m.id} type="button" role="menuitemradio" aria-checked={m.id === mode} data-mode={m.id} className={`mode-item${m.warn ? " warn" : ""}`} tabIndex={m.id === mode ? 0 : -1} onClick={() => choose(m.id)}>
                  <span className="mode-dot" aria-hidden="true" />
                  <span className="mode-item-body"><b>{m.label}</b><span>{m.desc}</span></span>
                  {m.id === mode && <CheckIcon size={14} />}
                </button>
              ))}
              {scope !== "task" && <p className="mode-foot">Shift+Tab in the message box cycles Manual, Auto-edit and Plan.</p>}
            </div>
          )}
        </div>
      </Popover>
    </div>
  );
}

/* ---------------- Jobs ---------------- */

/** Is the panel that owns this entry point on screen-capable? The right panel does not exist in narrow windows; the popovers below are the fallback. */
export function usePanelAvailable(zone: "bottomPanel" | "rightPanel", tab: string): boolean {
  const views = usePanelViews(zone);
  const [narrow, setNarrow] = useState(isNarrow);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const mq = matchMedia("(max-width: 759px)");
    const on = () => setNarrow(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return views.some((v) => v.id === tab) && !(zone === "rightPanel" && narrow);
}

export function JobsMenu({ jobs }: { jobs: ReturnType<typeof useJobs> }) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => { setOpen(false); btn.current?.focus(); }, []);
  const inPanel = usePanelAvailable("bottomPanel", "jobs");
  if (!jobs.available) return null; // the sidecar has no jobs support (yet)
  const n = runningCount(jobs.jobs);
  return (
    <div className="menu-anchor">
      <button ref={btn} type="button" className={`tool-pill${n ? " active" : ""}`} aria-haspopup={inPanel ? undefined : "dialog"} aria-expanded={inPanel ? undefined : open} aria-label={n ? `Background jobs, ${n} running` : "Background jobs"} title={inPanel ? "Show background jobs in the panel" : undefined} onClick={() => (inPanel ? revealPanel("bottomPanel", "jobs", { focus: true }) : setOpen((o) => !o))}>
        <TerminalIcon size={14} /><span>Jobs</span>{n > 0 && <span className="count" aria-hidden="true">{n}</span>}
      </button>
      <Popover open={open && !inPanel} onClose={close} align="left" className="up panel-menu" role="dialog" label="Background jobs">
        <div className="pop-head"><b>Background jobs</b><button type="button" className="icon-btn small" aria-label="Refresh jobs" onClick={() => void jobs.reload()}><RefreshIcon size={14} /></button></div>
        {jobs.jobs.length === 0
          ? <p className="panel-empty">No background jobs. Long-running commands the assistant starts will show up here.</p>
          : <JobsList jobs={jobs} />}
      </Popover>
    </div>
  );
}

/* ---------------- Undo ---------------- */

interface UndoProps { cps: ReturnType<typeof useCheckpoints>; busy: boolean; onNotice: (text: string, tone?: "info") => void }

export function UndoMenu({ cps, busy, onNotice }: UndoProps) {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const reload = cps.reload;
  const inPanel = usePanelAvailable("rightPanel", "checkpoints");
  const close = useCallback(() => { setOpen(false); setTarget(null); btn.current?.focus(); }, []);
  useEffect(() => { if (open) void reload(); }, [open, reload]);
  useEffect(() => { if (target) panel.current?.querySelector<HTMLElement>("[data-autofocus]")?.focus(); }, [target]);
  if (cps.unsupported) return null;
  const items = cps.items;

  const restore = async (c: Checkpoint) => {
    setWorking(true);
    try {
      const files = await cps.restore(c.id);
      onNotice(`Restored ${plural(files.length, "file")} to before “${c.label.slice(0, 60)}”.`, "info");
      close();
    } catch (e: any) {
      onNotice(`Could not restore: ${e?.message ?? e}`);
      setTarget(null);
    } finally { setWorking(false); }
  };
  const t = items.find((c) => c.id === target);
  const newer = t ? newerCount(items, t.id) : 0;
  return (
    <div className="menu-anchor">
      <button ref={btn} type="button" className="tool-pill" aria-haspopup={inPanel ? undefined : "dialog"} aria-expanded={inPanel ? undefined : open} aria-label="Undo changes" title={inPanel ? "Show checkpoints in the right panel" : undefined} onClick={() => (inPanel ? revealPanel("rightPanel", "checkpoints", { focus: true }) : open ? close() : setOpen(true))}>
        <RefreshIcon size={14} /><span>Undo</span>{items.length > 0 && <span className="count" aria-hidden="true">{items.length}</span>}
      </button>
      <Popover open={open && !inPanel} onClose={close} align="left" className="up panel-menu" role="dialog" label="Undo changes">
        <div ref={panel} onKeyDown={(e) => { if (e.key === "Escape" && target) { e.stopPropagation(); setTarget(null); } }}>
          <div className="pop-head"><b>Undo changes</b></div>
          {busy && <p className="panel-note" role="status">Wait for the current reply to finish before restoring.</p>}
          {t ? (
            <div className="undo-confirm" role="alertdialog" aria-labelledby="undo-title">
              <p id="undo-title" className="mode-confirm-title"><AlertIcon size={16} /> Restore to before “{t.label.slice(0, 80)}”?</p>
              <p>Files go back exactly as they were. Files created since are deleted.</p>
              {newer > 0 && <p><b>This also reverts {plural(newer, "newer checkpoint")}.</b> Those checkpoints are used up and cannot be restored again.</p>}
              <div className="mode-confirm-actions">
                <button type="button" className="btn small" data-autofocus disabled={working} onClick={() => setTarget(null)}>Cancel</button>
                <button type="button" className="btn small danger" disabled={working || busy} onClick={() => void restore(t)}>{working ? "Restoring…" : "Restore"}</button>
              </div>
            </div>
          ) : !cps.loaded ? <p className="panel-empty" role="status">Loading…</p>
            : items.length === 0 ? <p className="panel-empty">No checkpoints yet. One is saved before the assistant changes files in each turn.</p>
            : (
              <ul className="checkpoints" aria-label="Checkpoints, newest first">
                {items.map((c) => (
                  <li key={c.id} className="cp">
                    <div className="cp-body">
                      <span className="cp-label" title={c.label}>{c.label}</span>
                      <span className="cp-meta">{timeAgo(c.createdAt)} · {plural(c.files, "file")}{c.bytes ? ` · ${formatSize(c.bytes)}` : ""}{c.skipped ? ` · ${c.skipped} skipped` : ""}</span>
                    </div>
                    <button type="button" className="btn small" disabled={busy} aria-label={`Restore to before ${c.label}`} onClick={() => setTarget(c.id)}>Restore</button>
                  </li>
                ))}
              </ul>
            )}
          {cps.error && <p className="q-error" role="alert">{cps.error}</p>}
        </div>
      </Popover>
    </div>
  );
}

/** Mode, Jobs and Undo: the group at the left of the composer toolbar. */
export function ModeBar({ mode, pending, onSet, jobs, cps, busy, onNotice, modeSupported, workspaceTrusted, onToggleTrust }: ModeProps & { jobs: ReturnType<typeof useJobs>; cps: ReturnType<typeof useCheckpoints>; busy: boolean; onNotice: UndoProps["onNotice"]; modeSupported: boolean; workspaceTrusted?: boolean; onToggleTrust?: (trusted: boolean) => void }) {
  return (
    <div className="mode-bar" role="toolbar" aria-label="Permissions, jobs and undo">
      {modeSupported && <ModePill mode={mode} pending={pending} onSet={onSet} />}
      {onToggleTrust && (
        <button
          type="button"
          className="btn small"
          aria-pressed={!!workspaceTrusted}
          title={workspaceTrusted ? "Trusted workspace: local file reads and test commands do not taint the session. Click to untrust." : "Untrusted workspace: local reads and commands taint the session. Click to trust this workspace."}
          onClick={() => onToggleTrust(!workspaceTrusted)}
        >
          {workspaceTrusted ? "Trusted" : "Untrusted"}
        </button>
      )}
      <JobsMenu jobs={jobs} />
      <UndoMenu cps={cps} busy={busy} onNotice={onNotice} />
    </div>
  );
}
