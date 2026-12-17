import { useEffect, useMemo, useRef, useState } from "react";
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
export function WorkspaceMenu({ workspace, onPick, onClose, readRevision }: { workspace: Workspace | null; onPick: (p: string) => Promise<boolean>; onClose: () => void; readRevision: () => number }) {
  const [path, setPath] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const api = typeof window === "undefined" ? undefined : window.coatcard;
  const run = async (operation: () => Promise<void>, failure: string) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try { await operation(); }
    catch { if (alive.current) setError(failure); }
    finally {
      inFlight.current = false;
      if (alive.current) setBusy(false);
    }
  };
  const select = async (target: string) => {
    if (await onPick(target)) { if (alive.current) onClose(); }
    else if (alive.current) setError("Could not confirm that the folder opened. Try again.");
  };
  const choose = () => void run(async () => {
    const revision = readRevision();
    const picked = await api?.pickFolder?.();
    if (!picked || !alive.current) return;
    if (revision !== readRevision()) {
      setError("The conversation changed while the picker was open. Choose the folder again.");
      return;
    }
    await select(picked);
  }, "Could not open the folder picker. Try again.");
  const reveal = () => void run(async () => {
    if (!workspace || !api?.openPath) return;
    await api.openPath(workspace.cwd);
    if (alive.current) onClose();
  }, "Could not reveal this folder in File Explorer. Try again.");
  return (
    <>
      {(workspace?.recent ?? []).map((r) => (
        <button key={r.path} role="menuitemradio" aria-checked={r.path === workspace?.cwd} title={r.path} disabled={busy} onClick={() => void run(() => select(r.path), "Could not open that folder.")}>
          <FolderIcon size={16} /> <span className="grow">{r.name}</span>{r.path === workspace?.cwd && <span className="dot ok" />}
        </button>
      ))}
      {api?.pickFolder ? (
        <button role="menuitem" disabled={busy} onClick={choose}><PlusIcon size={16} /> Open another folder...</button>
      ) : (
        <form className="path-form" onSubmit={(e) => { e.preventDefault(); if (path.trim()) void run(() => select(path.trim()), "Could not open that folder."); }}>
          <input aria-label="Folder path" placeholder="Open another folder: path" value={path} onChange={(e) => setPath(e.target.value)} />
          <button type="submit" className="btn small" disabled={busy || !path.trim()}>Use</button>
        </form>
      )}
      {workspace && api?.openPath && <button role="menuitem" disabled={busy} onClick={reveal}><ExternalIcon size={16} /> Reveal in file explorer</button>}
      {error && <p role="alert" className="empty-note error">{error}</p>}
    </>
  );
}

export function startLocalDay(time = Date.now()) {
  const day = new Date(time);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}

function useLocalDay() {
  const [day, setDay] = useState(startLocalDay);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const update = () => {
      clearTimeout(timer);
      const now = Date.now();
      setDay(startLocalDay(now));
      const tomorrow = new Date(now);
      tomorrow.setHours(24, 0, 0, 0);
      timer = setTimeout(update, Math.max(1, Math.min(60_000, tomorrow.getTime() - now + 10)));
    };
    update();
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return day;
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
  const [renameError, setRenameError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const editToken = useRef<symbol | null>(null);
  const busyRename = useRef<symbol | null>(null);
  const day = useLocalDay();
  const loading = ws.historyState === "loading";

  const filtered = useMemo(() => filterByQuery(ws.sessions, q, (s) => [s.title || "Untitled"]), [ws.sessions, q]);
  const rows = useMemo<Row[]>(() => groupByDate(filtered, (s) => s.updatedAt, day).flatMap((g) => [
    { key: `h:${g.id}`, header: true as const, label: g.label, count: g.items.length },
    ...g.items.map((s) => ({ key: `s:${s.id}`, s })),
  ]), [filtered, day]);

  const focusRow = (id: string) => requestAnimationFrame(() => document.querySelector<HTMLElement>(`.sb-view[data-view="${VIEW}"] [data-key="s:${CSS.escape(id)}"]`)?.focus());
  const startRename = (s: SessionInfo) => {
    editToken.current = Symbol(s.id);
    setRenameError(null);
    setRenaming(false);
    setDraft(s.title);
    setEditing(s.id);
  };
  const finishRename = async (s: SessionInfo, save: boolean, restoreFocus: boolean) => {
    const token = editToken.current;
    if (!token || busyRename.current === token) return;
    const t = draft.trim();
    if (save && t && t !== s.title) {
      busyRename.current = token;
      setRenaming(true);
      setRenameError(null);
      let error: string | null;
      try { error = await wb.renameSession(s.id, t); }
      catch { error = "Could not confirm the title change."; }
      if (busyRename.current === token) busyRename.current = null;
      if (editToken.current !== token) return;
      setRenaming(false);
      if (error) { setRenameError(error); return; }
    } else if (save && !t) {
      setRenameError("Enter a title before saving.");
      return;
    }
    editToken.current = null;
    setEditing(null);
    setRenameError(null);
    if (restoreFocus && nameRef.current === document.activeElement) focusRow(s.id);
  };
  useEffect(() => {
    if (editing && !ws.sessions.some((s) => s.id === editing)) {
      editToken.current = null;
      setEditing(null);
      setRenameError(null);
      setRenaming(false);
    }
  }, [ws.sessions, editing]);
  const menuItems = (s: SessionInfo) => [
      { id: "open", label: "Open", icon: <FolderIcon size={14} />, onSelect: () => void wb.openSession(s.id) },
      { id: "rename", label: "Rename", icon: <PencilIcon size={14} />, shortcut: "F2", onSelect: () => startRename(s) },
      { id: "copy", label: "Copy title", icon: <CopyIcon size={14} />, onSelect: () => void copyText(s.title || "Untitled").then((ok) => notify.push({ text: ok ? "Title copied." : "Could not copy the title.", tone: ok ? "ok" : "warn", key: "copy-title" })) },
      { id: "sep", separator: true },
      { id: "delete", label: "Delete", icon: <TrashIcon size={14} />, shortcut: "Del", danger: true, onSelect: () => setConfirm(s) },
  ] as Parameters<typeof menu.openAt>[2];
  const openMenu = (e: React.MouseEvent, s: SessionInfo) => menu.openFromEvent(e, menuItems(s));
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
            <WorkspaceMenu workspace={ws.workspace} onPick={wb.pickWorkspace} onClose={() => wb.setWorkspaceOpen(false)} readRevision={wb.readConversationRevision} />
          </Popover>
        </div>
        <button className="ws-btn wb-sidebar-new" type="button" onClick={wb.newConversation}><PlusIcon size={16} /> New chat</button>
        <SearchBox value={q} onChange={setQ} label="Search conversations" />
        <div className={q.trim() ? "sb-count" : "sr-only"} role="status" aria-live="polite">{total === 0 ? "" : q.trim() ? `${filtered.length} of ${total} conversations` : `${total} conversation${total === 1 ? "" : "s"}`}</div>
      </div>
      {wb.conversationNavigationError && <p role="alert" className="empty-note error">{wb.conversationNavigationError}</p>}
      {ws.historyState === "unavailable" && <p role="alert" className="empty-note error">
        {total ? "Could not refresh conversation history. Showing the last loaded conversations." : "Conversation history is unavailable."}{" "}
        <button type="button" className="btn small" onClick={ws.refreshSessions}>Retry history</button>
      </p>}
      {total === 0 && loading ? <SkeletonRows /> : total === 0 ? ws.historyState === "ready" && <EmptyNote>No conversations yet. Start one and it will show up here.</EmptyNote>
        : filtered.length === 0 ? <EmptyNote>No conversations match &ldquo;{q}&rdquo;.</EmptyNote>
        : (
          <VirtualList<Row> viewId={VIEW} rows={rows} label="Conversations" selectedKey={wb.page === "chat" && chat.sessionId ? `s:${chat.sessionId}` : null}
            onActivate={(r) => { if (!r.header) void wb.openSession(r.s.id); }}
            onRowContextMenu={(e, r) => { if (!r.header) openMenu(e, r.s); }}
            onRowKey={(e, r) => {
              if (r.header) return false;
              if (e.key === "F2") { startRename(r.s); return true; }
              if (e.key === "Delete") { setConfirm(r.s); return true; }
              if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
                const element = e.target instanceof HTMLElement ? e.target.closest<HTMLElement>('[role="option"]') : null;
                if (!element) return false;
                const rect = element.getBoundingClientRect();
                menu.openAt(rect.left + 16, rect.bottom - 4, menuItems(r.s), true);
                return true;
              }
              return false;
            }}
            renderRow={(r) => {
              if (r.header) return <><span className="vh-label">{r.label}</span><span className="vh-n">{r.count}</span></>;
              const s = r.s;
              const running = chat.busy && s.id === chat.sessionId;
              if (editing === s.id) return <input data-stop ref={nameRef} className="row-edit" aria-label="Conversation title" value={draft}
                aria-invalid={!!renameError} aria-describedby={renameError ? "conversation-rename-error" : undefined}
                maxLength={120} readOnly={renaming} onChange={(e) => { setDraft(e.target.value); setRenameError(null); }}
                onBlur={() => { if (!renameError) void finishRename(s, true, false); }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); void finishRename(s, true, true); }
                  else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); void finishRename(s, false, true); }
                }} />;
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
      {renameError && <p id="conversation-rename-error" role="alert" className="empty-note error">{renameError} Press Enter to retry or Escape to cancel.</p>}
      {menu.element}
      {confirm && <ConfirmDialog title="Delete this conversation?" confirmLabel="Delete conversation" onConfirm={() => { wb.deleteSession(confirm.id); setConfirm(null); }} onCancel={() => setConfirm(null)}>
        <p><b>{confirm.title || "Untitled"}</b> and its messages will be removed. Files it created in your folder are not touched.</p>
      </ConfirmDialog>}
    </ViewChrome>
  );
}
