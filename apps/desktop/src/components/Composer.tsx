import { useEffect, useId, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { MuteButton } from "./MuteButton.js";
import { independentRequest } from "../../shared/independent.js";
import { ComposeChips } from "./MentionChips.js";
import { ComposerVoiceMeter } from "./ComposerVoiceMeter.js";
import { useMotionPref } from "../hooks/useMotion.js";
import { observesPlayback, trackComposerPlayback, voiceComposerState } from "../lib/voiceComposerState.js";
import { useSuggest } from "../hooks/useSuggest.js";
import { useTransport } from "../hooks/useTransport.js";
import { HIST_START, historyStep, insertMention, isRetiredDesktopCommand, RETIRED_FILE_UNDO_NOTICE, workspaceRelative, formatMention, type Edit, type HistState } from "../lib/mentions.js";
import { composeAttachments, dropCaret } from "../lib/conversationDraft.js";
import { PATH_DRAG_TYPE } from "../lib/dragPath.js";
import { ArrowUpIcon, BrainIcon, PaperclipIcon, StopIcon, TasksIcon, WaveformIcon } from "./Icons.js";
import { ImageTray } from "./Images.js";
import { useImageTray } from "../hooks/useImageTray.js";
import { MAX_IMAGES, okImages, type PendingImage } from "../lib/images.js";
import { appendToDraft, registerComposerInsert } from "../lib/composerBus.js";
import { Button, Tag } from "../ui/index.js";
import "../styles/composerControls.css";

const MAX_ATTACH = 200 * 1024;
interface Attachment { name: string; text: string }

interface Props {
  draftScope?: string;
  submissionBlocked?: boolean;
  value: string; onChange: (v: string) => void;
  /** Kept for callers; the working folder line now lives in the empty state and the status bar. */
  workspaceName?: string; onManage?: () => void;
  busy: boolean; stopping?: boolean; /** a question is pending */ waitingForAnswer?: boolean; /** ...and accepts a typed answer */ answering?: boolean; voiceOn: boolean; voiceLive: boolean; voiceMicActive: boolean; voiceStatus: string; onToggleVoice: () => void; muted: boolean; onToggleMute: () => void;
  onSend: (text: string, thinking: boolean, images: PendingImage[]) => void | Promise<boolean>; onRunTask: (text: string, images: PendingImage[]) => Promise<boolean>; onAbort: () => void;
  /** Why pictures cannot be attached right now (voice mode): the attach button is disabled with this tooltip. */
  imagesBlocked?: string | null;
  onNotice: (text: string) => void;
  /** Earlier messages the user typed, oldest first: Up arrow in an empty box recalls them. */
  history?: string[];
  /** Mode / jobs group, rendered inside the composer toolbar. */ toolbar?: ReactNode;
}

export function Composer(p: Props) {
  const ta = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const [thinking, setThinking] = useState(false);
  const scope = p.draftScope ?? "default";
  const pendingVoiceSend = useRef(false);
  const pendingTask = useRef(false);
  const [taskSubmitting, setTaskSubmitting] = useState(false);
  const [stagedFiles, setStagedFiles] = useState<Record<string, Attachment[]>>({});
  const files = stagedFiles[scope] ?? [];
  const setFiles = (update: (files: Attachment[]) => Attachment[]) =>
    setStagedFiles(current => ({ ...current, [scope]: update(current[scope] ?? []) }));
  const fileVersions = useRef(new Map<string, number>());
  const [pendingFiles, setPendingFiles] = useState<Record<string, number>>({});
  const changePending = (delta: number) => setPendingFiles(prior => ({ ...prior, [scope]: (prior[scope] ?? 0) + delta }));
  const clearFiles = () => {
    dropRevision.current++;
    fileVersions.current.set(scope, (fileVersions.current.get(scope) ?? 0) + 1);
    setFiles(() => []);
  };
  const voice = { voiceOn: p.voiceOn, live: p.voiceLive, micActive: p.voiceMicActive, muted: p.muted, status: p.voiceStatus };
  const listenForPlayback = observesPlayback(voice);
  const [playback, setPlayback] = useState(false);
  useEffect(() => {
    setPlayback(false);
    if (listenForPlayback) return trackComposerPlayback(setPlayback);
  }, [listenForPlayback]);
  const voiceView = voiceComposerState(voice, listenForPlayback && playback);
  const motion = useMotionPref();
  const showMeter = motion === "full" && (voiceView.state === "listening" || voiceView.state === "speaking");
  const voiceStateId = useId();
  const tp = useTransport();
  useEffect(() => {
    if (p.voiceLive && !tp.mock) tp.call("voice.thinking", { enabled: thinking });
  }, [tp, p.voiceLive, thinking]);
  const sg = useSuggest(ta, p.value, p.onChange);
  const hist = useRef<HistState>(HIST_START);
  const [dropping, setDropping] = useState(false);
  const tray = useImageTray({ scope, disabledReason: p.imagesBlocked, onNotice: p.onNotice });
  const staging = (pendingFiles[scope] ?? 0) > 0 || tray.isBusy();
  const currentDraft = useRef({ scope, value: p.value, files, images: tray.items, staging });
  currentDraft.current = { scope, value: p.value, files, images: tray.items, staging };
  const keysId = useId();
  const live = useRef(p);
  live.current = p;
  const dropRevision = useRef(0);
  useEffect(() => { hist.current = HIST_START; return () => { dropRevision.current++; }; }, [scope]);
  // "Save to folder" on a picture offers its @mention here.
  useEffect(() => registerComposerInsert((t) => { const c = live.current; c.onChange(appendToDraft(c.value, t)); requestAnimationFrame(() => { const el = ta.current; if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } }); return true; }), []);

  /** Apply an edit made outside the textarea (chip removal, drop) and put the caret where it belongs. */
  const apply = (e: Edit) => {
    p.onChange(e.text);
    requestAnimationFrame(() => { const el = ta.current; if (el) { el.focus(); el.setSelectionRange(e.caret, e.caret); } });
  };
  const recall = (dir: "up" | "down", e: KeyboardEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    const h = p.history ?? [];
    if (dir === "up" && p.value.slice(0, el.selectionStart).includes("\n")) return false;
    if (dir === "down" && p.value.slice(el.selectionEnd).includes("\n")) return false;
    const r = historyStep(hist.current, h, dir, p.value);
    if (!r) return false;
    e.preventDefault(); hist.current = r.state; sg.quiet(r.text); p.onChange(r.text);
    requestAnimationFrame(() => { const t = ta.current; if (t) t.setSelectionRange(r.text.length, r.text.length); });
    return true;
  };

  /** Drag from the Artifacts page: insert `@relative/path` when the file is inside the working folder. */
  const onDrop = async (e: DragEvent) => {
    setDropping(false);
    if (tray.onDropFiles(e)) return;
    const path = e.dataTransfer.getData(PATH_DRAG_TYPE);
    if (!path) return;
    e.preventDefault();
    const revision = ++dropRevision.current;
    const original = ta.current?.value ?? p.value;
    const caret = ta.current?.selectionStart ?? original.length;
    const current = () => dropRevision.current === revision && live.current.draftScope === p.draftScope;
    try {
      const ws = await tp.request<{ cwd: string }>("workspace.get");
      if (!current()) return;
      const rel = workspaceRelative(path, ws.cwd);
      if (!rel) { live.current.onNotice("That file is outside the working folder, so it cannot be mentioned."); return; }
      const latest = ta.current?.value ?? live.current.value;
      const edit = insertMention(latest, dropCaret(original, latest, caret, ta.current?.selectionStart), formatMention(rel));
      live.current.onChange(edit.text);
      requestAnimationFrame(() => {
        const el = ta.current;
        if (current() && el && el.value === edit.text) el.setSelectionRange(edit.caret, edit.caret);
      });
    } catch { if (current()) live.current.onNotice("Could not resolve that file in the working folder."); }
  };

  useEffect(() => {
    const el = ta.current; if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [p.value]);

  const compose = () => composeAttachments(p.value, files, tray.items.some((i) => !i.error));
  const retireCommand = () => {
    if (!isRetiredDesktopCommand(p.value)) return false;
    p.onNotice(RETIRED_FILE_UNDO_NOTICE);
    p.onChange("");
    return true;
  };
  const send = () => {
    if (pendingVoiceSend.current || pendingTask.current || p.submissionBlocked || p.stopping || staging || tray.isBusy() || retireCommand()) return;
    const t = compose();
    if (t === null || (p.busy && !p.answering && !independent)) return;
    if (p.answering && (files.length || okImages(tray.items).length)) {
      p.onNotice("That question accepts a text answer only. Remove the attachments before answering; your draft was kept.");
      return;
    }
    const clear = () => { hist.current = HIST_START; p.onChange(""); clearFiles(); tray.clear(true); };
    const result = p.onSend(t, thinking, okImages(tray.items));
    if (!result) { clear(); return; }
    pendingVoiceSend.current = true;
    const saved = currentDraft.current;
    void result.then((accepted) => {
      const latest = currentDraft.current;
      if (accepted && latest.scope === saved.scope && latest.value === saved.value && !latest.staging &&
          latest.files.length === saved.files.length && latest.files.every((item, i) => item === saved.files[i]) &&
          latest.images.length === saved.images.length && latest.images.every((item, i) => item === saved.images[i]) && ta.current) clear();
    }).catch(() => {}).finally(() => { pendingVoiceSend.current = false; });
  };
  const task = async () => {
    if (pendingTask.current || pendingVoiceSend.current || p.submissionBlocked || p.stopping || staging || tray.isBusy() || retireCommand()) return;
    const text = compose();
    if (!text) return;
    const saved = currentDraft.current;
    pendingTask.current = true;
    setTaskSubmitting(true);
    try {
      const accepted = await p.onRunTask(text, okImages(tray.items));
      const latest = currentDraft.current;
      if (accepted && latest.scope === saved.scope && latest.value === saved.value && !latest.staging &&
          latest.files.length === saved.files.length && latest.files.every((item, i) => item === saved.files[i]) &&
          latest.images.length === saved.images.length && latest.images.every((item, i) => item === saved.images[i]) && ta.current) {
        hist.current = HIST_START;
        p.onChange("");
        clearFiles();
        tray.clear();
      }
    } catch {
      if (currentDraft.current.scope === saved.scope) p.onNotice("Could not confirm creation. Your draft is still here. Check Tasks before retrying.");
    } finally {
      pendingTask.current = false;
      setTaskSubmitting(false);
    }
  };

  const attach = async (list: FileList | null) => {
    const version = fileVersions.current.get(scope) ?? 0;
    const current = () => (fileVersions.current.get(scope) ?? 0) === version;
    changePending(1);
    try {
    for (const f of Array.from(list ?? [])) {
      if (f.size > MAX_ATTACH) { p.onNotice(`${f.name} is larger than ${MAX_ATTACH / 1024} KB and was not attached.`); continue; }
      try {
        const text = await f.text();
        if (!current()) return;
        if (text.includes("\u0000")) { p.onNotice(`${f.name} is not a text file. Put it in the working folder and mention it by name instead.`); continue; }
        setFiles((x) => [...x, { name: f.name, text }]);
      } catch { p.onNotice(`Could not read ${f.name}.`); }
    }
    } finally {
      changePending(-1);
      if (file.current && live.current.draftScope === p.draftScope) file.current.value = "";
    }
  };

  const hasText = p.value.trim().length > 0;
  const hasPics = tray.items.some((i) => !i.error);
  const canSend = hasText || hasPics || files.length > 0;
  // One picker for everything: images go to the picture tray, the rest are read as text files.
  const pickAny = (list: FileList | null) => {
    const all = Array.from(list ?? []);
    const pics = all.filter((f) => f.type.startsWith("image/"));
    const rest = all.filter((f) => !f.type.startsWith("image/"));
    if (pics.length) { if (p.imagesBlocked) p.onNotice(p.imagesBlocked); else void tray.add(pics); }
    if (rest.length) { const dt = new DataTransfer(); rest.forEach((f) => dt.items.add(f)); void attach(dt.files); }
    else if (file.current) file.current.value = "";
  };
  const independent = !p.waitingForAnswer && !hasPics && !files.length && !!independentRequest(p.value);
  const stopping = p.busy && !(p.answering && hasText) && !independent;
  const hint = p.waitingForAnswer
    ? (p.answering ? "The assistant is waiting for your answer. Typing here sends it as your answer." : "The assistant is waiting for your answer.")
    : null;
  return (
    <div className="composer-wrap">
      {files.length > 0 && (
        <ul className="attachments" aria-label="Attachments">
          {files.map((f, i) => (
            <li key={i}><Tag icon={<PaperclipIcon size={12} />} removeLabel={f.name} onRemove={() => setFiles((x) => x.filter((_, j) => j !== i))}>{f.name}</Tag></li>
          ))}
        </ul>
      )}
      <ImageTray items={tray.items} onRemove={tray.remove} />
      <ComposeChips value={p.value} onEdit={apply} activeStart={sg.state.menu === "mention" ? sg.state.range?.start : -1} />
      <div className={`composer${dropping ? " drop-target" : ""}`}
        onDragOver={(e) => { if (e.dataTransfer.types.includes(PATH_DRAG_TYPE) || (!p.imagesBlocked && tray.hasFiles(e))) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; if (!dropping) setDropping(true); } }}
        onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false); }}
        onDrop={(e) => void onDrop(e)}>
        <div className="composer-bar composer-primary">
          <button className="icon-btn" aria-label="Attach a file or image" title={`Attach a text file or an image (PNG, JPEG, WebP or GIF, up to ${MAX_IMAGES}). You can also paste or drop an image.${p.imagesBlocked ? " " + p.imagesBlocked : ""}`} onClick={() => file.current?.click()}><PaperclipIcon size={16} /></button>
          <input ref={file} type="file" multiple hidden onChange={(e) => pickAny(e.target.files)} />
          <div className="ta-wrap">
            <textarea ref={ta} rows={1} value={p.value} placeholder="Message Maya" aria-label="Write a message" aria-describedby={keysId} {...sg.aria}
              onChange={(e) => p.onChange(e.target.value)} onPaste={tray.onPaste} onSelect={sg.sync} onBlur={sg.onBlur} onFocus={sg.onFocus}
              onKeyDown={(e) => {
                if (e.key === "Tab" && e.shiftKey) return; // native backward navigation, even if suggestions are open
                if (sg.onKeyDown(e)) return;
                if (e.key === "ArrowUp" && !e.shiftKey && recall("up", e)) return;
                if (e.key === "ArrowDown" && !e.shiftKey && recall("down", e)) return;
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); }
              }} />
            {sg.ghost}
          </div>
          <button className={`icon-btn wave${p.voiceOn ? " on" : ""}`} aria-pressed={p.voiceOn} aria-describedby={voiceStateId}
            aria-label={p.voiceOn ? "Stop voice" : "Start voice"} title={p.voiceOn ? "Stop voice" : "Start voice"} onClick={p.onToggleVoice}>
            {showMeter ? <ComposerVoiceMeter /> : <WaveformIcon size={16} />}
          </button>
          <button className={`send${stopping ? " stop" : ""}`} aria-label={stopping ? "Stop generating" : "Send message"}
            title={stopping ? "Stop the most recent active request" : "Send (Enter)"} disabled={p.submissionBlocked || p.stopping || (!stopping && (!canSend || staging || taskSubmitting))} onClick={stopping ? p.onAbort : send}>
            {stopping ? <StopIcon size={14} /> : <ArrowUpIcon size={16} />}
          </button>
        </div>
        {sg.menu}
        <span id={keysId} className="sr-only">@ adds a file. / runs a command. Enter to send. Shift+Enter for a new line.</span>
        <div className="composer-bar composer-utilities">
          <div className="composer-tools">
            <div className="spatial-composer-group" role="group" aria-label="Permissions and jobs">{p.toolbar}</div>
            <div className="spatial-composer-group" role="group" aria-label="Response tools">
              <button className={`icon-btn think-btn ${thinking ? "on" : ""}`} aria-pressed={thinking} aria-label="Thinking mode" title={thinking ? "Thinking: on" : "Thinking: off"} onClick={() => setThinking((t) => !t)}><BrainIcon size={16} /></button>
              <Button variant="ghost" size="sm" className="task-btn" iconLeading={<TasksIcon size={14} />} disabled={p.submissionBlocked || p.stopping || staging || taskSubmitting || !hasText} aria-label="Run as task" title={hasPics ? "The text and pictures are sent as a task" : "Run this message as a background task"} onClick={() => void task()}>{taskSubmitting ? "Creating task…" : "Run as task"}</Button>
            </div>
            {p.voiceOn && p.voiceLive && <MuteButton muted={p.muted} voiceOn={p.voiceOn} onToggle={p.onToggleMute} />}
          </div>
        </div>
      </div>
      {staging && <p role="status" className="hint">Preparing attachments.</p>}
      {p.stopping && <p role="status" className="hint">Waiting for the current reply to stop…</p>}
      {p.submissionBlocked && <p role="status" className="hint">Send is paused until the active conversation is verified.</p>}
      <p className="hint" id={voiceStateId} data-voice-state={voiceView.state} role="status" aria-atomic="true">{voiceView.state === "off" ? <><span className="sr-only">{voiceView.label}. </span><span className="composer-shortcuts">@ files <span aria-hidden="true">·</span> / commands</span></> : voiceView.label}</p>
      {hint && <p className={`hint${p.waitingForAnswer ? " waiting" : ""}`} role={p.waitingForAnswer ? "status" : undefined}>{hint}</p>}
    </div>
  );
}
