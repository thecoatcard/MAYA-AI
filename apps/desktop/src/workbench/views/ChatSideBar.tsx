import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionInfo, Workspace } from "../../lib/types.js";
import { timeAgo } from "../../lib/format.js";
import { copyText } from "../../lib/clipboard.js";
import { notify } from "../../lib/workbench/notify.js";
import { groupByDate } from "../../lib/sidebar/dateGroups.js";
import { filterByQuery } from "../../lib/sidebar/match.js";
import { ChevronDown, MessageIcon, CopyIcon, ExternalIcon, FolderIcon, PencilIcon, PlusIcon, TrashIcon } from "../../components/Icons.js";
import { ConfirmDialog } from "../../components/ConfirmDialog.js";
import { useContextMenu } from "../../components/ContextMenu.js";
import { Popover } from "../../components/Popover.js";
import { useApp } from "../appContext.js";
import { useWorkbench } from "../useWorkbench.js";
import { EmptyNote, Highlight, SearchBox, SkeletonRows, ViewChrome, VirtualList, useViewState, type VRow } from "./parts.js";

const VIEW = "chat";

/** Workspace menu: recent folders, open another folder (native picker or typed path) and reveal in the file explorer. */
function WorkspaceMenu({ workspace, onPick, onClose }: { workspace: Workspace | null; onPick: (p: string) => void; onClose: () => void }) {
  const [path, setPath] = useState("");
  const api = window.coatcard;
  const choose = async () => {
    const p = await api?.pickFolder?.();
    if (p) { onPick(p); onClose(); }
  };
  return (
    <>
      {(workspace?.recent ?? []).map((r) => (
        <button key={r.path} role="menuitemradio" aria-checked={r.path === workspace?.cwd} title={r.path} onClick={() => { onPick(r.path); onClose(); }}>
          <FolderIcon size={16} /> <span className="grow">{r.name}</span>{r.path === workspace?.cwd && <span className="dot ok" />}
        </button>
      ))}
      {api?.pickFolder ? (
        <button role="menuitem" onClick={choose}><PlusIcon size={16} /> Open another folder...</button>
      ) : (
        <form className="path-form" onSubmit={(e) => { e.preventDefault(); if (path.trim()) { onPick(path.trim()); setPath(""); onClose(); } }}>
          <input aria-label="Folder path" placeholder="Open another folder: path" value={path} onChange={(e) => setPath(e.target.value)} />
          <button type="submit" className="btn small" disabled={!path.trim()}>Use</button>
        </form>
      )}
      {workspace && api?.openPath && <button role="menuitem" onClick={() => { void api.openPath!(workspace.cwd); onClose(); }}><ExternalIcon size={16} /> Reveal in file explorer</button>}
    </>
  );
}

type Row = (VRow & { header: true; label: string; count: number }) | (VRow & { header?: false; s: SessionInfo });

export function ChatSideBar() {
  const { ws, chat } = useApp();
  const wb = useWorkbench();
  const [q, setQ] = useViewState(VIEW, "q", "");
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [confirm, setConfirm] = useState<SessionInfo | null>(null);
  const menu = useContextMenu("Conversation actions");
  const loading = ws.backend === "connecting" && ws.sessions.length === 0;

  const filtered = useMemo(() => filterByQuery(ws.sessions, q, (s) => [s.title || "Untitled"]), [ws.sessions, q]);
  const rows = useMemo<Row[]>(() => groupByDate(filtered, (s) => s.updatedAt).flatMap((g) => [
    { key: `h:${g.id}`, header: true as const, label: g.label, count: g.items.length },
    ...g.items.map((s) => ({ key: `s:${s.id}`, s })),
  ]), [filtered]);

  const focusRow = (id: string) => requestAnimationFrame(() => document.querySelector<HTMLElement>(`.sb-view[data-view="${VIEW}"] [data-key="s:${CSS.escape(id)}"]`)?.focus());
  const startRename = (s: SessionInfo) => { setDraft(s.title); setEditing(s.id); };
  const finishRename = (s: SessionInfo, save: boolean) => {
    setEditing(null);
    const t = draft.trim();
    if (save && t && t !== s.title) wb.renameSession(s.id, t);
    focusRow(s.id);
  };
  useEffect(() => { if (editing && !ws.sessions.some((s) => s.id === editing)) setEditing(null); }, [ws.sessions, editing]);
  const openMenu = useCallback((e: React.MouseEvent, s: SessionInfo) => {
    menu.openFromEvent(e, [
      { id: "open", label: "Open", icon: <FolderIcon size={14} />, onSelect: () => void wb.openSession(s.id) },
      { id: "rename", label: "Rename", icon: <PencilIcon size={14} />, shortcut: "F2", onSelect: () => startRename(s) },
      { id: "copy", label: "Copy title", icon: <CopyIcon size={14} />, onSelect: () => void copyText(s.title || "Untitled").then((ok) => notify.push({ text: ok ? "Title copied." : "Could not copy the title.", tone: ok ? "ok" : "warn", key: "copy-title" })) },
      { id: "sep", separator: true },
      { id: "delete", label: "Delete", icon: <TrashIcon size={14} />, shortcut: "Del", danger: true, onSelect: () => setConfirm(s) },
    ]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menu.openFromEvent, wb]);
  const nameRef = useRef<HTMLInputElement>(null);
  useEffect(() => { if (editing) { nameRef.current?.focus(); nameRef.current?.select(); } }, [editing]);

  const total = ws.sessions.length;
  return (
    <ViewChrome id={VIEW} title="Conversations" loading={loading}>
      <div className="sb-top">
        <div className="menu-anchor ws-anchor">
          <button className="ws-btn" aria-haspopup="menu" aria-expanded={wb.workspaceOpen} onClick={() => wb.setWorkspaceOpen(!wb.workspaceOpen)} title={ws.workspace?.cwd}>
            <FolderIcon size={16} />
            <span className={`dot ${ws.backend === "ready" ? "ok" : "warn"}`} aria-hidden="true" />
            <span className="grow ellipsis">{ws.workspace?.name ?? "No folder"}</span>
            <ChevronDown size={14} />
          </button>
          <Popover open={wb.workspaceOpen} onClose={() => wb.setWorkspaceOpen(false)} className="wide">
            <WorkspaceMenu workspace={ws.workspace} onPick={wb.pickWorkspace} onClose={() => wb.setWorkspaceOpen(false)} />
          </Popover>
        </div>
        <button className="ws-btn wb-sidebar-new" type="button" onClick={wb.newConversation}><PlusIcon size={16} /> New chat</button>
        <SearchBox value={q} onChange={setQ} label="Search conversations" />
        <div className={q.trim() ? "sb-count" : "sr-only"} role="status" aria-live="polite">{total === 0 ? "" : q.trim() ? `${filtered.length} of ${total} conversations` : `${total} conversation${total === 1 ? "" : "s"}`}</div>
      </div>
      {loading ? <SkeletonRows /> : total === 0 ? <EmptyNote>No conversations yet. Start one and it will show up here.</EmptyNote>
        : filtered.length === 0 ? <EmptyNote>No conversations match &ldquo;{q}&rdquo;.</EmptyNote>
        : (
          <VirtualList<Row> viewId={VIEW} rows={rows} label="Conversations" selectedKey={wb.page === "chat" && chat.sessionId ? `s:${chat.sessionId}` : null}
            onActivate={(r) => { if (!r.header) void wb.openSession(r.s.id); }}
            onRowContextMenu={(e, r) => { if (!r.header) openMenu(e, r.s); }}
            onRowKey={(e, r) => {
              if (r.header) return false;
              if (e.key === "F2") { startRename(r.s); return true; }
              if (e.key === "Delete") { setConfirm(r.s); return true; }
              return false;
            }}
            renderRow={(r) => {
              if (r.header) return <><span className="vh-label">{r.label}</span><span className="vh-n">{r.count}</span></>;
              const s = r.s;
              const running = chat.busy && s.id === chat.sessionId;
              if (editing === s.id) return <input ref={nameRef} className="row-edit" aria-label="Conversation title" value={draft} maxLength={120} onChange={(e) => setDraft(e.target.value)} onBlur={() => finishRename(s, true)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); finishRename(s, true); } else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finishRename(s, false); } }} />;
              return (
                <>
                  {!running && <MessageIcon size={14} />}
                  {running && <span className="sb-dot live" style={{ ["--tone" as string]: "var(--accent)" }} role="img" aria-label="Generating a reply" title="Generating a reply" />}
                  <span className="row-title" title={s.title}><Highlight text={s.title || "Untitled"} query={q} /></span>
                  <span className="row-meta" title={s.messageCount ? `${s.messageCount} messages` : undefined}>{timeAgo(s.updatedAt)}</span>
                </>
              );
            }} />
        )}
      {menu.element}
      {confirm && <ConfirmDialog title="Delete this conversation?" confirmLabel="Delete conversation" onConfirm={() => { wb.deleteSession(confirm.id); setConfirm(null); }} onCancel={() => setConfirm(null)}>
        <p><b>{confirm.title || "Untitled"}</b> and its messages will be removed. Files it created in your folder are not touched.</p>
      </ConfirmDialog>}
    </ViewChrome>
  );
}
