import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { newerCount, type Checkpoint } from "../../hooks/useCheckpoints.js";
import { formatSize, plural, timeAgo } from "../../lib/format.js";
import { notify } from "../../lib/workbench/notify.js";
import { ConfirmDialog } from "../../components/ConfirmDialog.js";
import { RefreshIcon } from "../../components/Icons.js";
import type { PanelBadge } from "../registry.js";
import { useApp } from "../appContext.js";

export function useCheckpointsBadge(): PanelBadge | null {
  const { checkpoints } = useApp();
  const n = checkpoints.items.length;
  return n ? { count: n, tone: "accent", label: `${n} checkpoint${n === 1 ? "" : "s"}` } : null;
}

/** Undo: one checkpoint is saved before the assistant changes files in a turn. Restoring also reverts every newer one. */
export function CheckpointsPanel() {
  const { checkpoints: cps, chat } = useApp();
  const [target, setTarget] = useState<Checkpoint | null>(null);
  const [working, setWorking] = useState(false);
  const reload = cps.reload;
  useEffect(() => { void reload(); }, [reload]);
  if (cps.unsupported) return <div className="pn"><p className="pn-empty">Undo is not available in this backend version yet.</p></div>;
  const newer = target ? newerCount(cps.items, target.id) : 0;

  const restore = async () => {
    if (!target) return;
    setWorking(true);
    try {
      const files = await cps.restore(target.id);
      notify.push({ text: `Restored ${plural(files.length, "file")} to before “${target.label.slice(0, 60)}”.`, tone: "ok", key: "undo" });
    } catch (e: any) {
      notify.push({ text: `Could not restore: ${e?.message ?? e}`, tone: "error", key: "undo" });
    } finally { setWorking(false); setTarget(null); }
  };

  return (
    <div className="pn" data-testid="checkpoints-panel">
      <div className="pn-toolbar" role="toolbar" aria-label="Undo actions">
        <span className="pn-place">{cps.items.length ? `${plural(cps.items.length, "checkpoint")}, newest first` : "Checkpoints"}</span>
        <span className="grow" />
        <button type="button" className="icon-btn small" aria-label="Refresh checkpoints" title="Refresh" onClick={() => void reload()}><RefreshIcon size={14} /></button>
      </div>
      <div className="pn-scroll pn-pad" data-autofocus tabIndex={-1}>
        {chat.busy && <p className="panel-note" role="status">Wait for the current reply to finish before restoring.</p>}
        {!cps.loaded ? <p className="pn-empty" role="status">Loading…</p>
          : cps.items.length === 0 ? <p className="pn-empty">No checkpoints yet. One is saved before the assistant changes files in each turn.</p>
          : (
            <ul className="checkpoints ck-list" aria-label="Checkpoints, newest first">
              {cps.items.map((c) => (
                <li key={c.id} className="cp">
                  <div className="cp-body">
                    <span className="cp-label" title={c.label}>{c.label}</span>
                    <span className="cp-meta">{timeAgo(c.createdAt)} · {plural(c.files, "file")}{c.bytes ? ` · ${formatSize(c.bytes)}` : ""}{c.skipped ? ` · ${c.skipped} skipped` : ""}</span>
                  </div>
                  <button type="button" className="btn small" disabled={chat.busy} aria-label={`Restore to before ${c.label}`} onClick={() => setTarget(c)}>Restore</button>
                </li>
              ))}
            </ul>
          )}
        {cps.error && <p className="q-error" role="alert">{cps.error}</p>}
      </div>
      {target && createPortal( // portal: a zone clips fixed-position children (contain: layout)
        <ConfirmDialog title={`Restore to before “${target.label.slice(0, 80)}”?`} confirmLabel="Restore" busy={working} onConfirm={() => void restore()} onCancel={() => setTarget(null)}>
          <p>Files go back exactly as they were. Files created since are deleted.</p>
          {newer > 0 && <p><b>This also reverts {plural(newer, "newer checkpoint")}.</b> Those checkpoints are used up and cannot be restored again.</p>}
        </ConfirmDialog>,
        document.body,
      )}
    </div>
  );
}
