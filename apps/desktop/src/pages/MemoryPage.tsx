import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { PageShell, RefreshButton, RequestStatus } from "../components/PageShell.js";
import { useEvent, useRequest, useTransport } from "../hooks/useTransport.js";
import { ConfirmDialog } from "../components/ConfirmDialog.js";
import { BookIcon, BrainIcon, PencilIcon, PlusIcon, SearchIcon, TrashIcon } from "../components/Icons.js";
import { timeAgo } from "../lib/format.js";
import { bumpData, useIntents } from "../lib/sidebar/intents.js";
import { flash, useScrollIntent } from "../workbench/usePageIntents.js";
import { type NotesDraft, acceptNotesRead, acceptNotesSave } from "../lib/projectNotes.js";
import { MAX_TAGS, MAX_TEXT, addMemory, filterMemories, parseTags, removeMemory, replaceMemory, sortMemories, sourceLabel, tagsToInput, validateMemory, type Memory } from "../lib/memories.js";
import { Banner, Button, EmptyState, IconButton, Input, Textarea } from "../ui/index.js";

interface Mem { path: string; content: string; exists: boolean }
const msg = (e: unknown) => String((e as any)?.message ?? e ?? "Something went wrong.");

function MemoryCard({ m, onSave, onDelete }: { m: Memory; onSave: (m: Memory, text: string, tags: string[]) => Promise<string | null>; onDelete: () => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(m.text);
  const [tags, setTags] = useState(tagsToInput(m.tags));
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (editing) { area.current?.focus(); area.current?.setSelectionRange(text.length, text.length); } }, [editing]); // eslint-disable-line react-hooks/exhaustive-deps
  const start = () => { setText(m.text); setTags(tagsToInput(m.tags)); setErr(null); setEditing(true); };
  const save = async () => {
    if (saving.current) return;
    const bad = validateMemory(text);
    if (bad) { setErr(bad); return; }
    saving.current = true;
    setBusy(true);
    try {
      const e = await onSave(m, text.trim(), parseTags(tags));
      if (e) setErr(e); else setEditing(false);
    } finally { saving.current = false; setBusy(false); }
  };
  const key = (e: KeyboardEvent) => {
    if (e.key === "Escape") { e.stopPropagation(); if (!saving.current) setEditing(false); }
    else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void save(); }
  };
  return (
    <li className="mem-card" data-mem={m.id}>
      {editing ? (
        <div className="mem-edit" onKeyDown={key}>
          <Textarea ref={area} aria-label="Memory text" value={text} rows={3} maxLength={MAX_TEXT} onChange={(e) => setText(e.target.value)} />
          <Input aria-label="Tags, comma separated" value={tags} placeholder={`Tags, comma separated (up to ${MAX_TAGS})`} onChange={(e) => setTags(e.target.value)} />
          {err && <Banner tone="error">{err}</Banner>}
          <div className="mem-actions">
            <Button size="sm" variant="primary" loading={busy} onClick={() => void save()}>Save</Button>
            <Button size="sm" disabled={busy} onClick={() => setEditing(false)}>Cancel</Button>
            <span className="muted small">Ctrl+Enter saves, Esc cancels</span>
          </div>
        </div>
      ) : (
        <>
          <p className="mem-text">{m.text}</p>
          <div className="mem-foot">
            <span className={`src-badge ${m.source === "user" ? "you" : "ai"}`} title={m.source === "user" ? "You added this" : "The assistant saved this after you said “remember”"}>{sourceLabel(m.source)}</span>
            {(m.tags ?? []).map((t) => <span key={t} className="tag">#{t}</span>)}
            <span className="muted small grow">{timeAgo(m.createdAt)}</span>
            <IconButton size="sm" aria-label="Edit memory" icon={<PencilIcon size={15} />} onClick={start} />
            <IconButton size="sm" variant="danger-ghost" aria-label="Delete memory" icon={<TrashIcon size={15} />} onClick={onDelete} />
          </div>
        </>
      )}
    </li>
  );
}

export function UserMemories() {
  const tp = useTransport();
  const r = useRequest<{ memories: Memory[] }>("memory.list");
  const [text, setText] = useState("");
  const [tags, setTags] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const adding = useRef(false);
  const editingIds = useRef(new Set<string>());
  const [q, setQ] = useState("");
  const [confirm, setConfirm] = useState<Memory | null>(null);
  const all = useMemo(() => sortMemories(r.data?.memories ?? []), [r.data]);
  const shown = filterMemories(all, q);
  const set = (f: (l: Memory[]) => Memory[]) => r.setData((p) => ({ memories: f(p?.memories ?? []) }));
  // Tell the side bar list whenever the memories changed here (not for the first load).
  const lastData = useRef<unknown>(undefined);
  useEffect(() => { if (lastData.current !== undefined && lastData.current !== r.data) bumpData("memory"); lastData.current = r.data; }, [r.data]);
  // The side bar asked for one memory: bring it into view (clearing a search that would hide it).
  const { memory: memIntent } = useIntents();
  const seenIntent = useRef(0);
  useEffect(() => {
    if (!memIntent || !r.data || seenIntent.current === memIntent.nonce) return;
    seenIntent.current = memIntent.nonce;
    if (q) setQ("");
    setTimeout(() => { const el = document.querySelector(`[data-mem="${CSS.escape(memIntent.id)}"]`); el?.scrollIntoView({ block: "center" }); flash(el); }, q ? 80 : 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [memIntent, r.data]);

  const add = async () => {
    if (adding.current) return;
    const bad = validateMemory(text);
    if (bad) { setErr(bad); return; }
    adding.current = true;
    setBusy(true); setErr(null); setInfo(null);
    const submittedText = text;
    const submittedTags = tags;
    const parsed = parseTags(tags);
    try {
      const res = await tp.request<{ ok: boolean; memory: Memory; duplicate?: boolean }>("memory.add", { text: text.trim(), ...(parsed.length ? { tags: parsed } : {}) });
      if (!res?.ok || !res.memory?.id) throw new Error("The memory was not confirmed.");
      if (res.duplicate) setInfo("You already have that memory.");
      else set((l) => addMemory(l, res.memory));
      setText((latest) => latest === submittedText ? "" : latest);
      setTags((latest) => latest === submittedTags ? "" : latest);
    } catch (e) {
      setErr(msg(e));
    } finally { adding.current = false; setBusy(false); }
  };

  const save = async (m: Memory, nextText: string, nextTags: string[]): Promise<string | null> => {
    if (editingIds.current.has(m.id)) return "A change to this memory is still pending.";
    editingIds.current.add(m.id);
    try {
      const res = await tp.request<{ ok: boolean; memory?: Memory }>("memory.update", { id: m.id, text: nextText, tags: nextTags });
      if (!res?.ok || res.memory?.id !== m.id) throw new Error("The memory change was not confirmed.");
      const confirmed = res.memory;
      set((l) => replaceMemory(l, m.id, confirmed));
      return null;
    } catch (e) { return msg(e); }
    finally { editingIds.current.delete(m.id); }
  };

  const remove = async (m: Memory) => {
    if (editingIds.current.has(m.id)) { setErr("A change to this memory is still pending."); return; }
    editingIds.current.add(m.id);
    setConfirm(null);
    try {
      const res = await tp.request<{ ok: boolean }>("memory.delete", { id: m.id });
      if (!res?.ok) throw new Error("Deletion was not confirmed.");
      set((l) => removeMemory(l, m.id));
    } catch (e) { setErr(`Could not delete: ${msg(e)}`); }
    finally { editingIds.current.delete(m.id); }
  };

  return (
    <section className="mem-section" aria-labelledby="mem-h">
      <div className="mem-head">
        <span className="mem-ic" aria-hidden="true"><BrainIcon size={18} /></span>
        <div className="grow">
          <h2 id="mem-h">Things I remember about you</h2>
          <p className="muted small">Short facts and preferences that apply in every folder. Tell the assistant &ldquo;remember that &hellip;&rdquo; in chat, or add them here.</p>
        </div>
      </div>

      <div className="mem-add">
        <label className="tc-label" htmlFor="mem-new">Add a memory</label>
        <Textarea id="mem-new" rows={2} maxLength={MAX_TEXT} value={text} placeholder="For example: I prefer short answers, and my reports go to the Finance team."
          onChange={(e) => { setText(e.target.value); setErr(null); }}
          onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void add(); } }} />
        <div className="mem-add-bar">
          <Input aria-label="Tags, comma separated" value={tags} placeholder="Tags (optional), comma separated" onChange={(e) => setTags(e.target.value)} />
          <Button variant="primary" disabled={!text.trim() || busy} loading={busy} iconLeading={<PlusIcon size={14} />} onClick={() => void add()}>Remember</Button>
        </div>
        {err && <Banner tone="error">{err}</Banner>}
        {info && <p className="muted small" role="status">{info}</p>}
      </div>

      <RequestStatus r={r} what="memories" />
      {r.data && (all.length === 0
        ? <EmptyState icon={<BrainIcon size={20} />} title="Nothing remembered yet" text="Tell the assistant ‘remember that I prefer short answers’ and it will show up here. Memories apply everywhere, across all your folders. Passwords and keys are never stored." />
        : (
          <>
            {all.length > 5 && <Input type="search" aria-label="Search memories" placeholder="Search memories" value={q} leading={<SearchIcon size={15} />} onChange={(e) => setQ(e.target.value)} wrapperClassName="mem-search" />}
            <ul className="cards mem-list" aria-label="Memories">
              {shown.map((m) => <MemoryCard key={m.id} m={m} onSave={save} onDelete={() => setConfirm(m)} />)}
            </ul>
            {shown.length === 0 && <p className="empty-note">No memories match &ldquo;{q}&rdquo;.</p>}
          </>
        ))}
      {confirm && (
        <ConfirmDialog title="Forget this?" confirmLabel="Forget" onConfirm={() => void remove(confirm)} onCancel={() => setConfirm(null)}>
          <p>The assistant will no longer remember: &ldquo;{confirm.text.length > 140 ? confirm.text.slice(0, 140) + "..." : confirm.text}&rdquo;</p>
        </ConfirmDialog>
      )}
    </section>
  );
}

export function ProjectNotes() {
  const tp = useTransport();
  const workspaceRevision = useRef(0);
  const readRevision = useRef(0);
  const busyPaths = useRef(new Set<string>());
  const [scope, setScope] = useState(0);
  const [refresh, reload] = useState(0);
  const [loaded, setLoaded] = useState<{ scope: number; value: Mem }>();
  const [read, setRead] = useState<{ loading: boolean; error: string | null }>({ loading: true, error: null });
  const [drafts, setDrafts] = useState<Record<string, NotesDraft>>({});
  const [result, setResult] = useState<{ scope: number; kind: "saving" | "saved" | "error"; error?: string } | null>(null);
  useEvent("workspace", () => {
    setScope(++workspaceRevision.current);
    readRevision.current++;
    setRead({ loading: true, error: null });
  });
  useEffect(() => {
    const token = ++readRevision.current;
    const owned = () => workspaceRevision.current === scope && readRevision.current === token;
    setRead({ loading: true, error: null });
    void tp.request<Mem>("memory.get").then((value) => {
      if (!owned()) return;
      if (!value?.path || typeof value.content !== "string") throw new Error("No project notes were returned.");
      setDrafts((old) => ({ ...old, [value.path]: acceptNotesRead(old[value.path], value.content) }));
      setLoaded({ scope, value });
      setRead({ loading: false, error: null });
    }).catch((e: unknown) => {
      if (owned()) setRead({ loading: false, error: msg(e) });
    });
    return () => { if (token === readRevision.current) readRevision.current++; };
  }, [tp, scope, refresh]);

  const file = loaded?.scope === scope ? loaded.value : undefined;
  const path = file?.path;
  const draft = path ? drafts[path] : undefined;
  const edit = (text: string) => {
    if (!path || scope !== workspaceRevision.current) return;
    setDrafts((old) => old[path] ? { ...old, [path]: { ...old[path], text } } : old);
  };
  const dirty = !!draft && draft.text !== draft.saved;
  const state = result?.scope === scope ? result : null;
  const save = async () => {
    if (!dirty || !draft || !path || scope !== workspaceRevision.current || busyPaths.current.has(path)) return;
    const text = draft.text;
    busyPaths.current.add(path);
    setResult({ scope, kind: "saving" });
    try {
      const reply = await tp.request<Mem>("memory.set", { content: text, expectedPath: path });
      if (reply?.path !== path || reply.content !== text || !reply.exists) throw new Error("The save was not confirmed for these project notes.");
      setDrafts((old) => ({ ...old, [path]: acceptNotesSave(old[path], text) }));
      if (scope === workspaceRevision.current) {
        readRevision.current++; // a previously started read must not restore pre-save text
        setRead({ loading: false, error: null });
        setLoaded({ scope, value: reply });
        setResult({ scope, kind: "saved" });
      } else {
        // A previously dispatched save remains tied to its old file, never to the new workspace.
        reload((n) => n + 1);
      }
    } catch (e) {
      if (scope === workspaceRevision.current) setResult({ scope, kind: "error", error: msg(e) });
    } finally { busyPaths.current.delete(path); }
  };
  return (
    <section className="mem-section" id="mem-notes" aria-labelledby="notes-h">
      <div className="mem-head">
        <span className="mem-ic" aria-hidden="true"><BookIcon size={18} /></span>
        <div className="grow">
          <h2 id="notes-h">Project notes (COATCARD.md)</h2>
          <p className="muted small">Instructions for this folder only. The assistant reads them at the start of every conversation here.</p>
        </div>
        <RefreshButton label="Refresh notes" onClick={() => reload((n) => n + 1)} />
      </div>
      <RequestStatus r={{ data: file, ...read, unsupported: false }} what="project notes" />
      {file && draft && (
        <div className="notes-editor">
          <div className="muted small mono ellipsis" title={file.path}>{file.path}{!file.exists && " (will be created on save)"}</div>
          {read.error && <Banner tone="error">Could not refresh these notes: {read.error}</Banner>}
          {dirty && draft.changedOnDisk && <p role="status" className="muted small">The file changed on disk. Your draft was kept. Revert to the new file or save your draft to replace it.</p>}
          <Textarea aria-label="Project instructions" spellCheck={false} value={draft.text} onChange={(e) => edit(e.target.value)} placeholder="Write instructions in Markdown..."
            onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); void save(); } }} />
          <div className="editor-bar">
            <Button variant="primary" disabled={!dirty || state?.kind === "saving"} loading={state?.kind === "saving"} onClick={() => void save()}>Save</Button>
            <Button disabled={!dirty || state?.kind === "saving"} onClick={() => edit(draft.saved)}>Revert</Button>
            <span className={`muted ${state?.kind === "error" ? "error" : ""}`} role="status">{state?.kind === "saving" ? "Saving…" : state?.kind === "error" ? `Could not save: ${state.error}` : dirty ? "Unsaved changes" : state?.kind === "saved" ? "Saved." : ""}</span>
          </div>
        </div>
      )}
    </section>
  );
}

export function MemoryPage() {
  useScrollIntent((id) => id === "mem-notes", (el) => { flash(el); el.querySelector<HTMLTextAreaElement>("textarea")?.focus({ preventScroll: true }); });
  return (
    <PageShell title="Memory" subtitle="What the assistant knows about you, and the notes it follows in this folder.">
      <UserMemories />
      <ProjectNotes />
    </PageShell>
  );
}
