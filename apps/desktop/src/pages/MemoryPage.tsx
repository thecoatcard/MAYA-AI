import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { PageShell, RequestStatus } from "../components/PageShell.js";
import { useRequest, useTransport } from "../hooks/useTransport.js";
import { ConfirmDialog } from "../components/ConfirmDialog.js";
import { BookIcon, BrainIcon, PencilIcon, PlusIcon, SearchIcon, TrashIcon } from "../components/Icons.js";
import { timeAgo } from "../lib/format.js";
import { bumpData, useIntents } from "../lib/sidebar/intents.js";
import { flash, useScrollIntent } from "../workbench/usePageIntents.js";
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
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (editing) { area.current?.focus(); area.current?.setSelectionRange(text.length, text.length); } }, [editing]); // eslint-disable-line react-hooks/exhaustive-deps
  const start = () => { setText(m.text); setTags(tagsToInput(m.tags)); setErr(null); setEditing(true); };
  const save = async () => {
    const bad = validateMemory(text);
    if (bad) { setErr(bad); return; }
    setBusy(true);
    const e = await onSave(m, text.trim(), parseTags(tags));
    setBusy(false);
    if (e) setErr(e); else setEditing(false);
  };
  const key = (e: KeyboardEvent) => {
    if (e.key === "Escape") { e.stopPropagation(); setEditing(false); }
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

function UserMemories() {
  const tp = useTransport();
  const r = useRequest<{ memories: Memory[] }>("memory.list");
  const [text, setText] = useState("");
  const [tags, setTags] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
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
    const bad = validateMemory(text);
    if (bad) { setErr(bad); return; }
    setBusy(true); setErr(null); setInfo(null);
    const tmp: Memory = { id: `tmp-${Date.now()}`, text: text.trim(), createdAt: Date.now(), source: "user", tags: parseTags(tags) };
    const prev = r.data?.memories ?? [];
    set((l) => addMemory(l, tmp)); // optimistic
    try {
      const res = await tp.request<{ ok: boolean; memory: Memory; duplicate?: boolean }>("memory.add", { text: tmp.text, ...(tmp.tags?.length ? { tags: tmp.tags } : {}) });
      if (res?.duplicate) { r.setData({ memories: prev }); setInfo("You already have that memory."); }
      else if (res?.memory) set((l) => replaceMemory(l, tmp.id, res.memory));
      setText(""); setTags("");
    } catch (e) {
      r.setData({ memories: prev }); // rollback, keep the text so it can be fixed
      setErr(msg(e));
    } finally { setBusy(false); }
  };

  const save = async (m: Memory, nextText: string, nextTags: string[]): Promise<string | null> => {
    const prev = r.data?.memories ?? [];
    set((l) => replaceMemory(l, m.id, { ...m, text: nextText, tags: nextTags }));
    try {
      const res = await tp.request<{ ok: boolean; memory?: Memory }>("memory.update", { id: m.id, text: nextText, tags: nextTags });
      if (res?.memory) set((l) => replaceMemory(l, m.id, res.memory!));
      return null;
    } catch (e) { r.setData({ memories: prev }); return msg(e); }
  };

  const remove = async (m: Memory) => {
    const prev = r.data?.memories ?? [];
    setConfirm(null);
    set((l) => removeMemory(l, m.id));
    try { await tp.request("memory.delete", { id: m.id }); }
    catch (e) { r.setData({ memories: prev }); setErr(`Could not delete: ${msg(e)}`); }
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

function ProjectNotes() {
  const tp = useTransport();
  const r = useRequest<Mem>("memory.get");
  const [text, setText] = useState("");
  const [saved, setSaved] = useState("");
  const [state, setState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [err, setErr] = useState("");
  useEffect(() => { if (r.data) { setText(r.data.content); setSaved(r.data.content); } }, [r.data]);
  const dirty = text !== saved;
  const save = async () => {
    setState("saving");
    try { await tp.request("memory.set", { content: text }); setSaved(text); setState("saved"); }
    catch (e: any) { setErr(String(e?.message ?? e)); setState("error"); }
  };
  return (
    <section className="mem-section" id="mem-notes" aria-labelledby="notes-h">
      <div className="mem-head">
        <span className="mem-ic" aria-hidden="true"><BookIcon size={18} /></span>
        <div className="grow">
          <h2 id="notes-h">Project notes (COATCARD.md)</h2>
          <p className="muted small">Instructions for this folder only. The assistant reads them at the start of every conversation here.</p>
        </div>
      </div>
      <RequestStatus r={r} what="project notes" />
      {r.data && (
        <div className="notes-editor">
          <div className="muted small mono ellipsis" title={r.data.path}>{r.data.path}{!r.data.exists && " (will be created on save)"}</div>
          <Textarea aria-label="Project instructions" spellCheck={false} value={text} onChange={(e) => { setText(e.target.value); setState("idle"); }} placeholder="Write instructions in Markdown..."
            onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key === "s") { e.preventDefault(); if (dirty) void save(); } }} />
          <div className="editor-bar">
            <Button variant="primary" disabled={!dirty || state === "saving"} loading={state === "saving"} onClick={() => void save()}>Save</Button>
            <Button disabled={!dirty} onClick={() => setText(saved)}>Revert</Button>
            <span className={`muted ${state === "error" ? "error" : ""}`} role="status">{state === "saved" && !dirty ? "Saved." : state === "error" ? `Could not save: ${err}` : dirty ? "Unsaved changes" : ""}</span>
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
