import { useEffect, useId, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { MuteButton } from "./MuteButton.js";
import { ComposeChips } from "./MentionChips.js";
import { useVoiceFx } from "../hooks/useVoiceFx.js";
import { useSuggest } from "../hooks/useSuggest.js";
import { useTransport } from "../hooks/useTransport.js";
import { HIST_START, historyStep, insertMention, isDesktopCommand, workspaceRelative, formatMention, type Edit, type HistState } from "../lib/mentions.js";
import { PATH_DRAG_TYPE } from "../lib/dragPath.js";
import { ArrowUpIcon, BrainIcon, PaperclipIcon, StopIcon, TasksIcon, WaveformIcon } from "./Icons.js";
import { ImageTray } from "./Images.js";
import { useImageTray } from "../hooks/useImageTray.js";
import { MAX_IMAGES, okImages, type PendingImage } from "../lib/images.js";
import { appendToDraft, registerComposerInsert } from "../lib/composerBus.js";
import { Button, Tag } from "../ui/index.js";
import { promptError, withAttachments, type TextAttachment } from "../lib/prompt.js";

const MAX_ATTACH = 200 * 1024;

interface Props {
  value: string; onChange: (v: string) => void;
  /** Kept for callers; the working folder line now lives in the empty state and the status bar. */
  workspaceName?: string; onManage?: () => void;
  busy: boolean; /** a question is pending */ waitingForAnswer?: boolean; /** ...and accepts a typed answer */ answering?: boolean; voiceOn: boolean; voiceConnecting?: boolean; voiceTalking: boolean; onToggleVoice: () => void; muted: boolean; onToggleMute: () => void;
  onSend: (text: string, thinking: boolean, images: PendingImage[]) => Promise<boolean>; onRunTask: (text: string, images: PendingImage[]) => Promise<boolean>; onAbort: () => void;
  /** Why pictures cannot be attached right now (voice mode): the attach button is disabled with this tooltip. */
  imagesBlocked?: string | null;
  onNotice: (text: string) => void;
  /** Earlier messages the user typed, oldest first: Up arrow in an empty box recalls them. */
  history?: string[];
  /** Mode / jobs / undo group, rendered inside the composer toolbar. */ toolbar?: ReactNode; /** Shift+Tab inside the box */ onCycleMode?: () => void;
}

export function Composer(p: Props) {
  const ta = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const [thinking, setThinking] = useState(false);
  const [files, setFiles] = useState<TextAttachment[]>([]);
  const reading = useRef(0);
  const sending = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const wave = useRef<HTMLButtonElement>(null);
  useVoiceFx(wave, p.voiceOn);
  const tp = useTransport();
  const sg = useSuggest(ta, p.value, p.onChange);
  const hist = useRef<HistState>(HIST_START);
  const [dropping, setDropping] = useState(false);
  const tray = useImageTray({ disabledReason: p.imagesBlocked, onNotice: p.onNotice });
  const keysId = useId();
  const live = useRef(p);
  live.current = p;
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
    try {
      const ws = await tp.request<{ cwd: string }>("workspace.get");
      const rel = workspaceRelative(path, ws.cwd);
      if (!rel) { p.onNotice("That file is outside the working folder, so it cannot be mentioned."); return; }
      apply(insertMention(p.value, ta.current?.selectionStart ?? p.value.length, formatMention(rel)));
    } catch { p.onNotice("Could not resolve that file in the working folder."); }
  };

  useEffect(() => {
    const el = ta.current; if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [p.value]);

  const submit = async (asTask: boolean) => {
    if (sending.current) return;
    if (reading.current || tray.isBusy()) { p.onNotice("Wait for the attachments to finish loading."); return; }
    const images = okImages(tray.items);
    const text = withAttachments(files, p.value);
    if (!text && !images.length) return;
    if (!asTask && images.length && p.imagesBlocked) { p.onNotice(p.imagesBlocked); return; }
    if (!asTask && (images.length || files.length) && isDesktopCommand(p.value)) {
      p.onNotice("Send the command separately from the attachments."); return;
    }
    const problem = promptError(text, asTask ? "task" : p.voiceOn && !p.voiceConnecting ? "voice" : "chat");
    if (problem) { p.onNotice(problem); return; }
    sending.current = true; setSubmitting(true);
    try {
      const accepted = await (asTask ? p.onRunTask(text || "Look at the attached image(s).", images) : p.onSend(text, thinking, images));
      if (!accepted) return;
      hist.current = HIST_START;
      if (live.current.value === p.value) p.onChange("");
      setFiles([]); tray.clear(!asTask);
    } finally { sending.current = false; setSubmitting(false); }
  };

  const attach = async (list: FileList | null) => {
    for (const f of Array.from(list ?? [])) {
      if (f.size > MAX_ATTACH) { p.onNotice(`${f.name} is larger than ${MAX_ATTACH / 1024} KB and was not attached.`); continue; }
      try {
        const text = await f.text();
        if (text.includes("\u0000")) { p.onNotice(`${f.name} is not a text file. Put it in the working folder and mention it by name instead.`); continue; }
        setFiles((x) => [...x, { name: f.name, text }]);
      } catch { p.onNotice(`Could not read ${f.name}.`); }
    }
    if (file.current) file.current.value = "";
  };

  const hasText = p.value.trim().length > 0 || files.length > 0;
  const hasPics = tray.items.some((i) => !i.error);
  const canSend = (hasText || hasPics) && !submitting;
  // One picker for everything: images go to the picture tray, the rest are read as text files.
  const pickAny = (list: FileList | null) => {
    const all = Array.from(list ?? []);
    const pics = all.filter((f) => f.type.startsWith("image/"));
    const rest = all.filter((f) => !f.type.startsWith("image/"));
    if (pics.length) { if (p.imagesBlocked) p.onNotice(p.imagesBlocked); else void tray.add(pics); }
    if (rest.length) {
      const dt = new DataTransfer(); rest.forEach((f) => dt.items.add(f));
      reading.current++;
      void attach(dt.files).finally(() => { reading.current--; });
    }
    else if (file.current) file.current.value = "";
  };
  const hint = p.waitingForAnswer
    ? (p.answering ? "The assistant is waiting for your answer. Typing here sends it as your answer." : "The assistant is waiting for your answer.")
    : p.voiceConnecting ? "Connecting to Gemini Live…" : p.voiceOn ? "Voice is on. Click the waveform to stop." : null;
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
        onDrop={(e) => submitting ? e.preventDefault() : void onDrop(e)}>
        <div className="ta-wrap">
        <textarea ref={ta} rows={1} value={p.value} placeholder="Write a message. @ adds a file, / runs a command." aria-label="Write a message" aria-describedby={keysId} {...sg.aria}
          readOnly={submitting} onChange={(e) => p.onChange(e.target.value)} onPaste={submitting ? undefined : tray.onPaste} onSelect={sg.sync} onBlur={sg.onBlur} onFocus={sg.onFocus}
          onKeyDown={(e) => {
            if (sg.onKeyDown(e)) return;
            if (e.key === "ArrowUp" && !e.shiftKey && recall("up", e)) return;
            if (e.key === "ArrowDown" && !e.shiftKey && recall("down", e)) return;
            if (e.key === "Tab" && e.shiftKey && p.onCycleMode && !e.nativeEvent.isComposing) { e.preventDefault(); p.onCycleMode(); return; }
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void submit(false); }
          }} />
        {sg.ghost}
        </div>
        {sg.menu}
        <span id={keysId} className="sr-only">Enter to send. Shift+Enter for a new line. Shift+Tab changes the permission mode.</span>
        <div className="composer-bar">
          <div className="composer-tools">
            <button className="icon-btn" disabled={submitting} aria-label="Attach a file or image" title={`Attach a text file or an image (PNG, JPEG, WebP or GIF, up to ${MAX_IMAGES}). You can also paste or drop an image.${p.imagesBlocked ? " " + p.imagesBlocked : ""}`} onClick={() => file.current?.click()}><PaperclipIcon size={16} /></button>
            <input ref={file} type="file" multiple hidden onChange={(e) => pickAny(e.target.files)} />
            {p.toolbar}
            <button className={`icon-btn think-btn ${thinking ? "on" : ""}`} aria-pressed={thinking} aria-label="Thinking mode" title={thinking ? "Thinking: on" : "Thinking: off"} onClick={() => setThinking((t) => !t)}><BrainIcon size={16} /></button>
          </div>
          <div className="composer-actions">
            <button ref={wave} className={`icon-btn wave ${p.voiceOn ? "on" : ""} ${p.voiceTalking ? "talking" : ""}`} aria-pressed={p.voiceOn} aria-label={p.voiceOn ? "Stop voice" : "Start voice"} title={p.voiceOn ? "Stop voice" : "Start voice"} onClick={p.onToggleVoice}>{p.voiceOn ? <><span className="vp-fx" aria-hidden="true"><i className="vp-ripple" data-vfx="ripple" /><i className="vp-ripple" data-vfx="ripple" /><i className="vp-glow" data-vfx="glow" /></span><span className="bars" aria-hidden="true">{[0, 1, 2, 3, 4, 5, 6].map((i) => <i key={i} data-vfx="bar" />)}</span></> : <WaveformIcon size={16} />}</button>
            {p.voiceOn && !p.voiceConnecting && <MuteButton muted={p.muted} voiceOn={p.voiceOn} onToggle={p.onToggleMute} />}
            <Button variant="ghost" size="sm" className="task-btn" iconLeading={<TasksIcon size={14} />} disabled={!canSend} aria-label="Run as task" title={hasPics ? "The text and pictures are sent as a task" : "Run this message as a background task"} onClick={() => void submit(true)}>Run as task</Button>
            {p.busy && <button className="send stop" aria-label="Stop generating" title="Stop generating" onClick={p.onAbort}><StopIcon size={14} /></button>}
            {(!p.busy || canSend) && <button className="send" aria-label={p.busy && !p.answering ? "Queue message" : "Send message"} title={p.busy && !p.answering ? "Queue message (Enter)" : "Send (Enter)"} disabled={!canSend} onClick={() => void submit(false)}><ArrowUpIcon size={16} /></button>}
          </div>
        </div>
      </div>
      {hint && <p className={`hint${p.waitingForAnswer ? " waiting" : ""}`} role={p.waitingForAnswer ? "status" : undefined}>{hint}</p>}
    </div>
  );
}
