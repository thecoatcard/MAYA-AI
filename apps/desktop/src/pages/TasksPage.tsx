import { GeneratedFile } from "../components/GeneratedFile.js";
import { ProgressGlyph } from "../components/ProgressGlyph.js";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { RefreshButton } from "../components/PageShell.js";
import { ComposeChips } from "../components/MentionChips.js";
import { useSuggest } from "../hooks/useSuggest.js";
import { useEvent, useTransport } from "../hooks/useTransport.js";
import { formatMention, insertMention, workspaceRelative, type Edit } from "../lib/mentions.js";
import { PATH_DRAG_TYPE } from "../lib/dragPath.js";
import { TodoList } from "../components/TodoPanel.js";
import { InspectorChecklist, InspectorPlanTrace } from "../workbench/panels/InspectorParts.js";
import { fmtClock } from "../lib/message.js";
import { AlertIcon, CheckCircleIcon, CheckIcon, CloseIcon, ImageIcon, LockIcon, PencilIcon, PlusIcon, RefreshIcon, TasksIcon, TrashIcon, XCircleIcon } from "../components/Icons.js";
import { ConfirmDialog } from "../components/ConfirmDialog.js";
import { ErrorCard } from "../components/ErrorCard.js";
import { PermissionCard } from "../components/PermissionCard.js";
import { PlanCard } from "../components/PlanCard.js";
import { AgentSteps } from "../components/AgentSteps.js";
import { QuestionCard } from "../components/QuestionCard.js";
import { Markdown } from "../lib/markdown.js";
import { fmtDuration, timeAgo } from "../lib/format.js";
import { MAX_RUNNING, STATUS_LABEL, STATUS_TONE, canCancel, canChangeMode, canStart, elapsedMs, isActive, isFinished, modeBlurb, runningCount, sortTasks, taskDisplayCounts, taskDisplayStatus, todoProgress, type Task, type TaskStatus, type TaskStep } from "../lib/tasks.js";
import { useNow } from "../hooks/useNow.js";
import { intents, useIntents } from "../lib/sidebar/intents.js";
import type { useTasks, TaskInbox } from "../hooks/useTasks.js";
import type { Mode } from "../lib/modes.js";
import { ModePill } from "../components/ModeBar.js";
import { ImageTray, SentImages } from "../components/Images.js";
import { useImageTray } from "../hooks/useImageTray.js";
import { MAX_IMAGES, okImages } from "../lib/images.js";
import { appendToDraft, registerComposerInsert } from "../lib/composerBus.js";
import { createModeParams, effectiveMode, taskModeLabel, taskModeLine } from "../lib/taskMode.js";
import { TaskHelperPreview } from "../components/TaskHelperPreview.js";
import { PageToolbar } from "../components/PageToolbar.js";
import { Badge, Banner, EmptyState, Skeleton, Tag } from "../ui/index.js";

export type TasksStore = ReturnType<typeof useTasks>;
const MAX_ATTACH = 200 * 1024;
type TextAttachment = { name: string; text: string };
export function taskTodosForDisplay(todos: Task["todos"], terminal: boolean): Task["todos"] {
  return terminal ? todos.map((todo) => (/progress|run/i.test(todo.status) ? { ...todo, status: "stopped" } : todo)) : todos;
}
export function composeTaskPrompt(files: TextAttachment[], prompt: string, hasImages: boolean): string {
  const attached = files.map((f) => `Attached file ${f.name}:\n\`\`\`\n${f.text}\n\`\`\``).join("\n\n");
  return [attached, prompt.trim()].filter(Boolean).join("\n\n") || (hasImages ? "Look at the attached image(s)." : "");
}

function StatusIcon({ s, size = 14 }: { s: TaskStatus; size?: number }) {
  if (s === "running") return <ProgressGlyph size={size} />;
  if (s === "done") return <CheckCircleIcon size={size} />;
  if (s === "failed") return <XCircleIcon size={size} />;
  if (s === "cancelled") return <CloseIcon size={size} />;
  if (s === "waiting-input") return <AlertIcon size={size} />;
  return <span className="chip-dot" aria-hidden="true" />;
}

export function StatusChip({ s }: { s: TaskStatus }) {
  const statusTone = STATUS_TONE[s] === "dim" ? "neutral" : STATUS_TONE[s];
  return <Tag tone={statusTone} icon={<StatusIcon s={s} />}>{STATUS_LABEL[s]}</Tag>;
}

function Elapsed({ t }: { t: Task }) {
  const now = useNow(isActive(t.status));
  const ms = elapsedMs(t, now);
  if (ms === undefined) return <>{t.createdAt ? `created ${timeAgo(t.createdAt)}` : "not started"}</>;
  return <>{isActive(t.status) ? "since start: " : isFinished(t.status) ? "took " : ""}{fmtDuration(ms)}</>;
}

/* ---------- composer ---------- */

export function Composer({ store, onCreated, running, globalMode }: { store: TasksStore; onCreated: (id: string) => void; running: number; globalMode: Mode }) {
  const [prompt, setPrompt] = useState("");
  const [helperDraft, setHelperDraft] = useState(0);
  const [title, setTitle] = useState("");
  const [showTitle, setShowTitle] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [files, setFiles] = useState<TextAttachment[]>([]);
  const [dropping, setDropping] = useState(false);
  const pendingAttachments = useRef(0);
  const [staging, setStaging] = useState(false);
  const beginAttachment = () => { pendingAttachments.current++; setStaging(true); };
  const finishAttachment = () => { pendingAttachments.current--; setStaging(pendingAttachments.current > 0); };
  // the mode of THIS task: null = the default (the current global mode, snapshotted by the backend)
  const [picked, setPicked] = useState<Mode | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const shown = effectiveMode(picked, globalMode);
  const ta = useRef<HTMLTextAreaElement>(null);
  const imgInput = useRef<HTMLInputElement>(null);
  const tray = useImageTray({ onNotice: setErr });
  const tp = useTransport();
  const sg = useSuggest(ta, prompt, setPrompt);
  const dropRevision = useRef(0);
  const draftOwner = useRef(0);
  const submitting = useRef(false);
  const draftRevision = useRef({ prompt, title, files, images: tray.items, picked, confirmed });
  draftRevision.current = { prompt, title, files, images: tray.items, picked, confirmed };
  useEvent("workspace", () => { dropRevision.current++; draftOwner.current++; });
  useEffect(() => () => { dropRevision.current++; draftOwner.current++; }, []);
  // "New task" in the side bar asks for the composer to be focused (the page may mount after the request, so it is taken once)
  const { focusTaskComposer } = useIntents();
  useEffect(() => { if (intents.takeComposerFocus()) { ta.current?.focus(); ta.current?.scrollIntoView?.({ block: "nearest" }); } }, [focusTaskComposer]);
  useEffect(() => registerComposerInsert((t) => { setPrompt((v) => appendToDraft(v, t)); requestAnimationFrame(() => ta.current?.focus()); return true; }), []);
  const apply = (e: Edit) => { setPrompt(e.text); requestAnimationFrame(() => { const el = ta.current; if (el) { el.focus(); el.setSelectionRange(e.caret, e.caret); } }); };
  const onDrop = async (e: React.DragEvent) => {
    setDropping(false);
    if (tray.onDropFiles(e)) return;
    const path = e.dataTransfer.getData(PATH_DRAG_TYPE);
    if (!path) return;
    e.preventDefault();
    const revision = ++dropRevision.current;
    const original = prompt;
    const cursor = ta.current?.selectionStart ?? original.length;
    beginAttachment();
    try {
      const ws = await tp.request<{ cwd: string }>("workspace.get");
      if (revision !== dropRevision.current || !ta.current) return;
      if (ta.current.value !== original) { setErr("The draft changed while resolving the file. Drop it again to add the mention."); return; }
      const rel = workspaceRelative(path, ws.cwd);
      if (!rel) { setErr("That file is outside the working folder, so it cannot be mentioned."); return; }
      const edit = insertMention(original, cursor, formatMention(rel));
      setPrompt((current) => current === original && revision === dropRevision.current ? edit.text : current);
      requestAnimationFrame(() => {
        if (revision === dropRevision.current && ta.current?.value === edit.text) {
          ta.current.focus();
          ta.current.setSelectionRange(edit.caret, edit.caret);
        }
      });
    } catch {
      if (revision === dropRevision.current) setErr("Could not resolve that file in the working folder.");
    } finally { finishAttachment(); }
  };
  const full = running >= MAX_RUNNING;
  const pics = okImages(tray.items);
  const taskPrompt = composeTaskPrompt(files, prompt, pics.length > 0);
  const preparingAttachments = staging || tray.isBusy();
  const canSubmit = !!taskPrompt && !busy && !preparingAttachments;
  const submit = async () => {
    if (!canSubmit || submitting.current || pendingAttachments.current > 0 || tray.isBusy()) return;
    dropRevision.current++;
    const mp = createModeParams(picked, confirmed);
    if ("error" in mp) { setErr(mp.error); return; }
    const owner = draftOwner.current;
    const saved = draftRevision.current;
    submitting.current = true;
    setBusy(true); setErr(null); setWarnings([]);
    try {
      const r = await store.create(taskPrompt, title, true, { ...mp, images: pics.length ? tray.wire() : undefined });
      if (draftOwner.current !== owner) return;
      if (r.warnings?.length) setWarnings(r.warnings);
      const id = r.id ?? r.task?.id;
      if (r.error) setErr(r.error);
      else if (!id) setErr("Task creation could not be confirmed. Your draft is still here. Check Tasks before retrying.");
      if (!id) return;
      onCreated(id);
      const latest = draftRevision.current;
      if (latest.prompt !== saved.prompt || latest.title !== saved.title || latest.files !== saved.files ||
          latest.picked !== saved.picked || latest.confirmed !== saved.confirmed || pendingAttachments.current > 0 || tray.isBusy() ||
          latest.images.length !== saved.images.length || latest.images.some((image, at) => image !== saved.images[at])) return;
      setHelperDraft((rev) => rev + 1); setPrompt(""); setTitle(""); setShowTitle(false); setFiles([]); tray.clear(); setPicked(null); setConfirmed(false);
    } catch {
      if (draftOwner.current === owner) setErr("Task creation could not be confirmed. Your draft is still here. Check Tasks before retrying.");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };
  const pickAny = async (list: FileList | null) => {
    const all = Array.from(list ?? []);
    if (!all.length) return;
    beginAttachment();
    try {
    const pics = all.filter((f) => f.type.startsWith("image/"));
    const rest = all.filter((f) => !f.type.startsWith("image/"));
    if (pics.length) await tray.add(pics);
    for (const f of rest) {
      if (f.size > MAX_ATTACH) { setErr(`${f.name} is larger than ${MAX_ATTACH / 1024} KB and was not attached.`); continue; }
      try {
        const text = await f.text();
        if (text.includes("\u0000")) { setErr(`${f.name} is not a text file. Mention it by name from the working folder instead.`); continue; }
        setFiles((current) => [...current, { name: f.name, text }]);
      } catch { setErr(`Could not read ${f.name}.`); }
    }
    } finally {
      finishAttachment();
      if (imgInput.current) imgInput.current.value = "";
    }
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>) => {
    if (e.currentTarget.tagName === "TEXTAREA" && sg.onKeyDown(e as KeyboardEvent<HTMLTextAreaElement>)) return;
    if (e.nativeEvent.isComposing || e.key !== "Enter") return;
    if (e.shiftKey && e.currentTarget.tagName === "TEXTAREA") return; // Shift+Enter = newline
    e.preventDefault();
    void submit();
  };
  return (
    <section className={`card task-composer${dropping ? " drop-target" : ""}`} aria-label="New task"
      onDragOver={(e) => { if (e.dataTransfer.types.includes(PATH_DRAG_TYPE) || tray.hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; if (!dropping) setDropping(true); } }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false); }}
      onDrop={(e) => void onDrop(e)}>
      <label className="tc-label" htmlFor="task-prompt">New task</label>
      <ImageTray items={tray.items} onRemove={tray.remove} />
      {files.length > 0 && <ul className="task-file-list" aria-label="Attached files">{files.map((f, i) => <li key={`${f.name}-${i}`}><span>{f.name}</span><button type="button" className="btn small ghost" aria-label={`Remove ${f.name}`} onClick={() => setFiles((current) => current.filter((_, index) => index !== i))}>Remove</button></li>)}</ul>}
      <ComposeChips value={prompt} onEdit={apply} activeStart={sg.state.menu === "mention" ? sg.state.range?.start : -1} />
      <div className="ta-wrap">
        <textarea ref={ta} id="task-prompt" value={prompt} rows={3} maxLength={20000} placeholder="Describe what the assistant should do on its own, for example: Summarise the notes in docs/ into a one-page brief. Use @ to attach files and / for commands." {...sg.aria}
          onChange={(e) => setPrompt(e.target.value)} onPaste={tray.onPaste} onSelect={sg.sync} onBlur={sg.onBlur} onFocus={sg.onFocus} onKeyDown={onKey} />
        {sg.ghost}
      </div>
      {sg.menu}
      {showTitle && <input aria-label="Task title (optional)" className="tc-title" value={title} maxLength={120} placeholder="Title (optional, defaults to the first words of the prompt)" onChange={(e) => setTitle(e.target.value)} onKeyDown={onKey} />}
      <div className="tc-mode" data-mode={shown}>
        <span className="tc-mode-l">Mode</span>
        <ModePill mode={shown} scope="task" taskName="the new task" onSet={(m) => { setPicked(m); setConfirmed(m === "allow-all"); }} />
        <span className="muted small tc-mode-note" role="note">{taskModeLine(shown)}{picked === null ? " (your current mode)" : ""}</span>
      </div>
      <div className="tc-bar">
        {!showTitle && <button type="button" className="btn small ghost" onClick={() => setShowTitle(true)}><PlusIcon size={14} /> Add title</button>}
        <button type="button" className="btn small ghost" aria-label="Attach files or images" title={`Attach text files up to ${MAX_ATTACH / 1024} KB and up to ${MAX_IMAGES} images.`} onClick={() => imgInput.current?.click()}><ImageIcon size={14} /> Attach files</button>
        <span className="muted small grow">Enter starts. Shift+Enter adds a line. {running}/{MAX_RUNNING} active{full ? ". New tasks wait until one finishes." : "."}</span>
        <button type="button" className="btn primary" disabled={!canSubmit} onClick={() => void submit()}>{busy ? "Starting..." : preparingAttachments ? "Preparing attachments..." : "Start"}</button>
      </div>
      <TaskHelperPreview key={helperDraft} />
      <input ref={imgInput} type="file" multiple hidden onChange={(e) => { void pickAny(e.target.files); }} />
      {err && <p className="inline-err" role="alert"><AlertIcon size={14} /> {err}</p>}
      {warnings.length > 0 && <ul className="tc-warnings" aria-label="Mention warnings">{warnings.map((w, i) => <li key={i} className="notice" role="alert"><AlertIcon size={14} />{w}</li>)}</ul>}
    </section>
  );
}

/* ---------- card ---------- */

export function TaskModeControl({ t, store }: { t: Task; store: TasksStore }) {
  const changing = useRef(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  if (!t.mode) return null;
  const change = async (next: Mode) => {
    if (changing.current || next === t.mode) return;
    changing.current = true;
    setResult(null);
    try {
      const error = await store.setMode(t.id, next, next === "allow-all");
      setResult(error ? { ok: false, text: error } : { ok: true, text: `Permission mode changed to ${taskModeLabel(next)}.` });
    } finally { changing.current = false; }
  };
  return <>
    {canChangeMode(t.status)
      ? <ModePill mode={t.mode} scope="task" taskName={t.title} onSet={(next) => void change(next)} />
      : <span className="mode-chip" data-mode={t.mode} title={`Permission mode: ${taskModeLabel(t.mode)}`}>{taskModeLabel(t.mode)}</span>}
    {result && <span className={result.ok ? "muted small" : "inline-err"} role={result.ok ? "status" : "alert"}>{result.text}</span>}
  </>;
}

function TaskCard({ t, selected, pending, store, onSelect, onDelete, onError }: {
  t: Task; selected: boolean; pending: number; store: TasksStore; onSelect: () => void; onDelete: () => void; onError: (m: string | null) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(t.title);
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const prog = todoProgress(t);
  useEffect(() => { if (editing) { input.current?.focus(); input.current?.select(); } }, [editing]);
  const saveName = async () => {
    const v = name.trim();
    setEditing(false);
    if (!v || v === t.title) { setName(t.title); return; }
    const e = await store.rename(t.id, v);
    onError(e);
    if (e) setName(t.title);
  };
  const run = async (fn: () => Promise<string | null>) => { setBusy(true); onError(null); const e = await fn(); setBusy(false); if (e) onError(e); };
  const status = taskDisplayStatus(t, pending);
  const needs = status === "waiting-input";
  return (
    <li className={`card task-card status-${t.status}${selected ? " selected" : ""}${needs ? " needs" : ""}`} data-task={t.id}>
      <div className="task-head">
        {editing ? (
          <input ref={input} className="task-rename" aria-label="Task title" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} onBlur={() => void saveName()}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void saveName(); } if (e.key === "Escape") { setName(t.title); setEditing(false); } }} />
        ) : (
          <button type="button" className="task-open" aria-pressed={selected} onClick={onSelect} title="Show details">
            <span className="card-title ellipsis">{t.title}</span>
            <span className="muted small ellipsis"><Elapsed t={t} />{prog.total ? ` · ${prog.done} of ${prog.total} plan items done` : t.stepCount ? ` · ${t.stepCount} tool calls` : ""}</span>
          </button>
        )}
        <div className="task-badges">
          <span className={needs ? "task-needs" : undefined}><StatusChip s={status} />{needs && pending > 0 && <Badge count={pending} tone="attention" aria-label={`${pending} pending requests`} />}</span>
        </div>
      </div>
      <div className="task-actions">
        {canStart(t.status) && <button type="button" className="btn small" disabled={busy} onClick={() => void run(() => store.start(t.id))}>{t.status === "queued" ? <><CheckIcon size={14} /> Start</> : <><RefreshIcon size={14} /> Re-run</>}</button>}
        {canCancel(t.status) && <button type="button" className="btn small" disabled={busy} onClick={() => void run(() => store.cancel(t.id))}><CloseIcon size={14} /> Cancel</button>}
        <TaskModeControl t={t} store={store} />
        <span className="grow" />
        <button type="button" className="icon-btn sm" aria-label={`Rename ${t.title}`} title="Rename" onClick={() => { setName(t.title); setEditing(true); }}><PencilIcon size={15} /></button>
        <button type="button" className="icon-btn sm danger" aria-label={`Delete ${t.title}`} title="Delete" onClick={onDelete}><TrashIcon size={15} /></button>
      </div>
    </li>
  );
}

/* ---------- detail ---------- */

const STEP_IC = { running: <ProgressGlyph />, done: <CheckIcon size={14} />, error: <XCircleIcon size={14} />, denied: <LockIcon size={14} /> } as const;

function StepList({ steps, running, terminal = false, inspector = false }: { steps: TaskStep[]; running: boolean; terminal?: boolean; inspector?: boolean }) {
  const end = useRef<HTMLLIElement>(null);
  useEffect(() => { if (running) end.current?.scrollIntoView?.({ block: "nearest" }); }, [steps.length, running]);
  if (!steps.length) return <p className="muted small">{running ? "Waiting for the first step..." : "No tool calls were recorded."}</p>;
  return (
    <ol className="task-steps" aria-label="Steps">
      {steps.map((s) => (
        <li key={s.id} className={`tstep ${s.status}`}>
          <span className="tstep-ic" role="img" aria-label={terminal && s.status === "running" ? "stopped" : s.status}>{terminal && s.status === "running" ? <CloseIcon size={14} /> : STEP_IC[s.status]}</span>
          <span className="tstep-main"><b className="mono">{s.name}</b>{s.summary ? <span className="muted"> {s.summary}</span> : null}{s.error ? <span className="tstep-err"> {s.error}</span> : null}</span>
          <span className="muted small tstep-ms">{s.ms !== undefined ? fmtDuration(s.ms) : terminal && s.status === "running" ? "stopped" : s.status === "running" ? "running" : ""}</span>
          {inspector && <span className="inspector-step-meta">
            {terminal && s.status === "running" ? "Stopped before completion" : { running: "In progress", done: "Completed", error: "Failed", denied: "Denied" }[s.status]}
            {s.startedAt !== undefined && Math.abs(s.startedAt) <= 8.64e15 && <> · <time dateTime={new Date(s.startedAt).toISOString()}>{fmtClock(s.startedAt)}</time></>}
          </span>}
          {s.children?.length ? <div className="tstep-kids"><AgentSteps steps={s.children} /></div> : null}
        </li>
      ))}
      <li ref={end} aria-hidden="true" className="tstep-end" />
    </ol>
  );
}

export function TaskDetail({ t, store, inbox, mode, onClose, inspector = false }: { t: Task; store: TasksStore; inbox: TaskInbox; mode: Mode; onClose: () => void; inspector?: boolean }) {
  const d = store.detail[t.id];
  const { loadDetail } = store;
  const [traceLoading, setTraceLoading] = useState(true);
  const refreshTrace = useCallback(() => {
    if (inspector) setTraceLoading(true);
    void loadDetail(t.id).finally(() => { if (inspector) setTraceLoading(false); });
  }, [inspector, loadDetail, t.id]);
  useEffect(refreshTrace, [refreshTrace, t.status]);
  const out = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useEffect(() => { const el = out.current; if (el && stick.current) el.scrollTop = el.scrollHeight; }, [d?.output]);
  const active = isActive(t.status);
  const perms = active ? inbox.perms.filter((p) => p.taskId === t.id) : [];
  const planHistory = inbox.plans.filter((p) => p.req.taskId === t.id && (active || p.status !== "pending"));
  const plans = planHistory.filter((p) => p.status === "pending");
  const qs = active ? inbox.questions.filter((q) => q.req.taskId === t.id && q.status === "pending") : [];
  const waiting = perms.length + plans.length + qs.length;
  const needsOfficeReview = Boolean(t.officeOutput?.missing.length);
  const blurb = modeBlurb(t.mode ?? mode);
  return (
    <aside className="card task-detail" aria-label={`Task details: ${t.title}`}>
      <header className="td-head">
        <div className="grow">
          <h2 className="td-title">{t.title}</h2>
          <div className="muted small"><Elapsed t={t} />{t.finishedAt ? ` · finished ${timeAgo(t.finishedAt)}` : ""}</div>
        </div>
        {needsOfficeReview ? <Tag tone="warn" icon={<AlertIcon size={14} />}>Needs review</Tag> : <StatusChip s={taskDisplayStatus(t, waiting)} />}
        <TaskModeControl t={t} store={store} />
        <button type="button" className="icon-btn sm" aria-label="Close details" title="Close" onClick={onClose}><CloseIcon size={16} /></button>
      </header>

      {d?.files?.map(file=><GeneratedFile key={file.id} file={file} />)}
      {waiting > 0 && (
        <section className="td-approvals" aria-label="Needs your input">
          <h4>Needs your input</h4>
          {plans.map((p) => <PlanCard key={p.req.id} entry={p} onReply={inbox.replyPlan} />)}
          {perms.map((p) => {
            const delivery = inbox.permissionDelivery?.[p.id];
            return <div key={p.id} aria-busy={delivery === "sending" || undefined}>
              <fieldset disabled={delivery === "sending" || delivery === "uncertain"} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
                <PermissionCard perm={p} onReply={inbox.replyPerm} onPreview={inbox.previewPerm} onRevise={inbox.revisePerm} />
              </fieldset>
              {delivery === "not-sent" && <p role="alert">The decision wasn't sent. You can try again.</p>}
              {delivery === "uncertain" && <p role="alert">The decision wasn't confirmed. Check the task status rather than sending it again.</p>}
            </div>;
          })}
          {qs.map((e) => <QuestionCard key={e.req.id} entry={e} onAnswer={inbox.answerQuestion} />)}
        </section>
      )}
      {active && inbox.error && <p className="inline-err" role="alert"><AlertIcon size={14} /> {inbox.error}</p>}

      {inspector && blurb.auto && (active || isFinished(t.status)) && <p className="pn-dim"><strong>{blurb.label} policy.</strong> {blurb.text}</p>}
      {!inspector && blurb.auto && (active || isFinished(t.status)) && <p className="td-auto"><span className="status-chip tone-ok"><CheckIcon size={14} />auto-approved</span> <span className="muted small">{blurb.label} mode approved allowed actions without asking. {blurb.text}</span></p>}
      {t.images && t.images.length > 0 && <section><h4>Pictures</h4><SentImages images={t.images} /></section>}

      {t.prompt && <details className="td-prompt"><summary>Prompt</summary><p>{t.prompt}</p></details>}

      {t.todos.length > 0 && <section className={inspector ? "inspector-card" : undefined} aria-label={inspector ? "Task plan progress" : undefined}>
        <h4>{inspector ? "Task plan progress" : "Plan"}</h4>
        {inspector ? <InspectorChecklist todos={t.todos} terminal={isFinished(t.status)} label="Background task to-do progress" />
          : <TodoList todos={t.todos} running={active} />}
      </section>}
      {inspector && <InspectorPlanTrace entries={planHistory} />}

      <section>
        <h4>{inspector ? "Step trace" : "Steps"}{d?.steps.length ? ` (${d.steps.length})` : ""}</h4>
        {store.detailErrors[t.id] && <p className="inline-err" role="alert">Could not load task steps: {store.detailErrors[t.id]} <button type="button" className="btn small" onClick={refreshTrace}>{inspector ? "Retry trace" : "Retry"}</button></p>}
        {!d && !store.detailErrors[t.id] && (!inspector || traceLoading) ? <Skeleton lines={2} label="Loading task steps" />
          : !d && !store.detailErrors[t.id] ? <p className="pn-dim">Trace unavailable. <button type="button" className="btn small" onClick={refreshTrace}>Retry trace</button></p>
          : d && <StepList steps={d.steps} running={active} terminal={isFinished(t.status)} inspector={inspector} />}
      </section>

      {(d?.output || active) && (
        <section>
          <h4>{active ? "Live output" : needsOfficeReview ? "Unverified model output" : "Output"}</h4>
          <span className="sr-only" role="status" aria-live="polite">{d?.output ? (active ? "Task output is available and may still be updating." : "Recorded task output is available.") : ""}</span>
          <div ref={out} className="td-output" tabIndex={0} role="log" aria-live="off" aria-label="Task output"
            onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24; }}>
            {d?.output ? <Markdown text={d.output} streaming={active} /> : <p className="muted small">Nothing yet.</p>}
          </div>
        </section>
      )}

      {t.officeOutput && <section aria-label="File verification">
        {t.officeOutput.verified.length > 0 && <><h4>Files verified in this run</h4>
          <ul>{t.officeOutput.verified.slice(0, 20).map((path, i) => <li key={i}>{path}</li>)}</ul></>}
        {needsOfficeReview && <><h4>Requested files not verified</h4>
          <ul>{t.officeOutput.missing.slice(0, 20).map((path, i) => <li key={i}>{path}</li>)}</ul></>}
        {Math.max(t.officeOutput.verified.length, t.officeOutput.missing.length) > 20 && <p>Showing the first 20 files in each list.</p>}
      </section>}
      {t.error ? <section aria-label="Task failure"><ErrorCard error={t.error} /></section>
        : t.result ? <section><h4>{t.preflight ? "Fix task context before running" : t.status === "failed" ? "Failure details" : t.status === "cancelled" ? "Recorded result" : "Result"}</h4><div className="td-result">{t.preflight ? <p role="status">{t.result}</p> : <Markdown text={t.result} />}</div></section>
        : isFinished(t.status) ? <p className="muted small">{t.status === "done" ? "The task finished without a written result." : t.status === "failed" ? "The task failed. Check the recorded steps above." : "The task was cancelled."}</p> : null}
    </aside>
  );
}

/* ---------- page ---------- */

export function TasksPage({ store, inbox, mode }: { store: TasksStore; inbox: TaskInbox; mode: Mode }) {
  // selection is shared with the Tasks side bar
  const { selTask: sel, task: taskIntent } = useIntents();
  const setSel = (id: string | null) => intents.setSelTask(id);
  const [confirm, setConfirm] = useState<Task | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const tasks = useMemo(() => sortTasks(store.tasks), [store.tasks]);
  const running = runningCount(store.tasks);
  const counts = taskDisplayCounts(tasks, inbox.counts);
  const selected = tasks.find((t) => t.id === sel);
  useEffect(() => {
    if (!taskIntent || !store.loaded) return;
    requestAnimationFrame(() => document.querySelector(`[data-task="${CSS.escape(taskIntent.id)}"]`)?.scrollIntoView({ block: "nearest" }));
  }, [taskIntent, store.loaded]);
  const doDelete = async () => {
    if (!confirm) return;
    setDeleting(true);
    const e = await store.remove(confirm.id);
    setDeleting(false);
    if (e) setErr(e); else if (sel === confirm.id) setSel(null);
    setConfirm(null);
  };

  return (
    <section className="page page-wide" aria-label="Tasks">
      <PageToolbar title="Tasks" actions={<RefreshButton onClick={() => void store.reload()} />} />
      <div className="page-body">
      <p className="muted small">Hand work to the assistant and keep chatting. Tasks run on their own, up to three at a time.</p>
      {!store.available && <Banner tone="info">Tasks are not available in this backend version yet.</Banner>}
      {store.available && (
        <>
          <Composer store={store} running={running} globalMode={mode} onCreated={(id) => setSel(id)} />
          {err && <Banner tone="error" onDismiss={() => setErr(null)}>{err}</Banner>}
          {tasks.length > 0 && (
            <p className="muted small" role="status">{counts.queued} queued · {counts.running} working · {counts["waiting-input"]} need input · {counts.done} done · {counts.failed} failed · {counts.cancelled} stopped</p>
          )}
          {store.listFailed && <Banner tone="warn">Could not load tasks. {tasks.length ? "Showing the last available list. " : ""}<button type="button" className="btn small" onClick={() => void store.reload()}>Retry</button></Banner>}
          {!store.loaded ? <Skeleton lines={3} label="Loading tasks" />
            : tasks.length === 0 && store.listFailed ? null
            : tasks.length === 0 ? <EmptyState icon={<TasksIcon size={24} />} title="No tasks yet" text="Describe a job above and press Start. The assistant works on it in the background and asks here when it needs you." />
            : (
              <div className={`tasks-layout${selected ? " has-detail" : ""}`}>
                <ul className="cards task-list" aria-label="Tasks">
                  {tasks.map((t) => (
                    <TaskCard key={t.id} t={t} store={store} selected={t.id === sel} pending={inbox.counts[t.id] ?? 0}
                      onSelect={() => setSel(t.id === sel ? null : t.id)} onDelete={() => setConfirm(t)} onError={setErr} />
                  ))}
                </ul>
                {selected && <TaskDetail key={selected.id} t={selected} store={store} inbox={inbox} mode={mode} onClose={() => setSel(null)} />}
              </div>
            )}
        </>
      )}
      </div>
      {confirm && (
        <ConfirmDialog title="Delete this task?" confirmLabel="Delete task" busy={deleting} onConfirm={() => void doDelete()} onCancel={() => setConfirm(null)}>
          <p><b>{confirm.title}</b> and its log will be removed.{isActive(confirm.status) ? " It is still running, so it will be stopped first." : ""} Files it created in your folder are not touched.</p>
        </ConfirmDialog>
      )}
    </section>
  );
}
