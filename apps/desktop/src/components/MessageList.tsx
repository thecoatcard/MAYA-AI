import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ChatItem, ChatMsg } from "../lib/types.js";
import type { Turn, TurnsState } from "../hooks/useTurns.js";
import { Markdown } from "../lib/markdown.js";
import { GeneratedFile } from "./GeneratedFile.js";
import { MayaMark } from "./MayaMark.js";
import { APP_NAME } from "../lib/appName.js";
import { copyText } from "../lib/clipboard.js";
import { fmtClock, fmtFull, groupRows, splitAttachments, toPlainText, windowRows, type Row } from "../lib/message.js";
import { isNearBottom } from "../lib/streaming.js";
import { ArrowDownIcon, CheckIcon, CopyIcon, MarkdownIcon, MicIcon, PaperclipIcon, RefreshIcon, SpinnerIcon, ToolIcon, XCircleIcon } from "./Icons.js";
import { Banner, Button, Tag } from "../ui/index.js";
import { SpeakButton } from "./SpeakButton.js";
import { SentChips } from "./MentionChips.js";
import { SentImages } from "./Images.js";
import { ErrorCard } from "./ErrorCard.js";
import { TurnActivityPill, WorkLog } from "./WorkLog.js";
import { readTurnPhase, TURN_PHASE_LABEL, type TurnPhase } from "../lib/turnActivity.js";
import { QuestionCard } from "./QuestionCard.js";
import { useEnter, usePresence } from "../hooks/useMotion.js";
import { visibleEntries, type QAnswer, type QEntry, type QState } from "../hooks/useQuestions.js";

const INITIAL_ROWS = 60;
const MORE_ROWS = 40;

/** A tool call that stands alone in the thread: one line, tone from the outcome. */
function ToolChip({ name, status }: { name: string; status: string }) {
  const running = status === "run";
  const bad = status === "denied" || status === "error";
  const unknown = status === "unreported";
  const label = unknown ? "Outcome not reported" : status;
  return (
    <Tag className="tool-row" tone={running ? "accent" : bad ? "bad" : unknown ? "neutral" : "ok"} role="status" aria-label={`${name}: ${running ? "running" : label}`}
      icon={running ? <SpinnerIcon size={12} className="spin" /> : bad ? <XCircleIcon size={12} /> : unknown ? undefined : <CheckIcon size={12} />}>
      <ToolIcon size={12} /> <span className="mono">{name}</span>{!running && <> {label}</>}
    </Tag>
  );
}

/** Small icon button that flips to a check mark for a moment after a successful copy. */
function CopyAction({ label, text, icon }: { label: string; text: () => string; icon: "copy" | "md" }) {
  const [done, setDone] = useState(false);
  const t = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(t.current), []);
  const click = async () => {
    if (!(await copyText(text()))) return;
    setDone(true); clearTimeout(t.current); t.current = setTimeout(() => setDone(false), 1500);
  };
  return (
    <button type="button" className={`act-btn${done ? " ok" : ""}`} title={done ? "Copied" : label} aria-label={done ? "Copied" : label} onClick={() => void click()}>
      {done ? <CheckIcon size={15} /> : icon === "md" ? <MarkdownIcon size={15} /> : <CopyIcon size={15} />}
    </button>
  );
}

function Notice({ id, text, tone }: { id: string; text: string; tone?: "info" }) {
  const ref = useRef<HTMLDivElement>(null);
  useEnter(ref, "slideIn");
  return <div ref={ref} data-item-id={id} className="notice-row"><Banner tone={tone === "info" ? "info" : "warn"} className={`notice${tone === "info" ? " info" : ""}`}>{text}</Banner></div>;
}

function sameMsgs(a: ChatMsg[], b: ChatMsg[]) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

interface Flags { enter?: boolean; cv?: boolean }
const cls = (base: string, f: Flags) => `${base}${f.enter ? " enter" : ""}${f.cv ? " cv" : ""}`;

const UserRow = memo(function UserRow({ msg, enter, cv }: { msg: ChatMsg } & Flags) {
  const ref = useRef<HTMLElement>(null);
  useEnter(ref, "userBubble", !!enter);
  const { files: oldFiles, body } = useMemo(() => splitAttachments(msg.text), [msg.text]);
  const files = msg.attachmentNames ?? oldFiles;
  return (
    <article ref={ref} className={cls("msg user", { enter, cv })} data-row>
      {files.length > 0 && <ul className="msg-files" aria-label="Attachments">{files.map((f, i) => <li key={i}><Tag icon={<PaperclipIcon size={12} />}>{f}</Tag></li>)}</ul>}
      {msg.mentions && msg.mentions.length > 0 && <SentChips mentions={msg.mentions} />}
      {msg.images && msg.images.length > 0 && <SentImages images={msg.images} />}
      {(body || !msg.images?.length) && (
        <div className="user-block">
          {msg.via === "voice" && <span className="via" title="Spoken message"><MicIcon size={12} /><span className="sr-only">Spoken message</span></span>}
          <p className="plain">{body}</p>
        </div>
      )}
      <div className="msg-meta">
        {msg.pending ? <span role="status">Sending…</span>
          : msg.ts ? <time title={fmtFull(msg.ts)}>{fmtClock(msg.ts)}</time> : <span className="sr-only">Time unavailable</span>}
        {!msg.pending && <CopyAction label="Copy message" text={() => body} icon="copy" />}
      </div>
    </article>
  );
});

interface BlockProps extends Flags {
  text: string; streaming: boolean; ts?: number; prevUser?: ChatMsg; busyDone: boolean;
  onRegenerate: (message: ChatMsg) => void; children?: ReactNode; spoken?: boolean; label?: string; waiting?: boolean; /** turn id, so Problems can scroll here */ turnId?: string;
}

/** Assistant answer: header (name + actions), rendered markdown, then the work log (children). */
function AssistantBlock({ text, streaming, ts, prevUser, busyDone, onRegenerate, children, spoken, label, waiting, turnId, enter, cv }: BlockProps) {
  const ref = useRef<HTMLElement>(null);
  useEnter(ref, "fadeUp", !!enter);
  return (
    <article ref={ref} className={cls("turn", { enter, cv })} data-turn-id={turnId} data-row aria-busy={streaming || waiting || undefined} aria-label={label ?? `${APP_NAME} reply`}>
      <header className="turn-head">
        <MayaMark /><span className="agent-name">{APP_NAME}</span>
        {spoken && <span className="via" title="Spoken reply"><MicIcon size={12} /><span className="sr-only">Spoken reply</span></span>}
        {ts ? <time className="msg-time" title={fmtFull(ts)}>{fmtClock(ts)}</time> : null}
        <span className="msg-actions">
          {busyDone && text && <SpeakButton text={text} />}
          {text && <CopyAction label="Copy message" text={() => toPlainText(text)} icon="copy" />}
          {text && <CopyAction label="Copy as markdown" text={() => text} icon="md" />}
          {busyDone && prevUser && !prevUser.pending && (
            <button type="button" className="act-btn" title="Regenerate" aria-label="Regenerate" onClick={() => onRegenerate(prevUser)}><RefreshIcon size={15} /></button>
          )}
        </span>
      </header>

      {children}
    </article>
  );
}

type AnswerFn = (id: string, a: QAnswer) => void;
const EMPTY_Q: QEntry[] = [];
const sameQs = (a: QEntry[], b: QEntry[]) => a === b || (a.length === b.length && a.every((x, i) => x === b[i]));

/** Question cards in thread order; only the first pending one is interactive, the rest are counted as "+N more". */
function Questions({ qs, onAnswer, queued }: { qs: QEntry[]; onAnswer: AnswerFn; queued: number }) {
  if (!qs.length) return null;
  return <div className="q-stack">{qs.map((e) => <QuestionCard key={e.req.id} entry={e} more={e.status === "pending" ? queued : 0} onAnswer={onAnswer} />)}</div>;
}

const TurnRow = memo(function TurnRow({ turn, msgs, prevUser, onRegenerate, enter, cv, qs, queued, onAnswer, waiting }: { turn: Turn; msgs: ChatMsg[]; prevUser?: ChatMsg; onRegenerate: (message: ChatMsg) => void; qs: QEntry[]; queued: number; onAnswer: AnswerFn; waiting: boolean } & Flags) {
  const text = msgs.map((m) => m.text).join("\n\n");
  const streaming = msgs.some((m) => m.streaming && /\S/.test(m.text));
  return (
    <AssistantBlock turnId={turn.id} text={text} streaming={streaming && !waiting} ts={turn.startedAt} prevUser={prevUser} busyDone={turn.done && !streaming}
      onRegenerate={onRegenerate} waiting={!turn.done && !waiting} enter={enter} cv={cv}>
      <WorkLog turn={turn} waiting={waiting} streaming={streaming} announce={false} />
      {turn.progress && (!turn.done || turn.progress.phase === "failed") &&
        <p className="hint" role="status">{turn.progress.message}</p>}
      {turn.files?.map(file => <GeneratedFile key={file.id} file={file} />)}
      {turn.messages && <details className="mail-results" open={!turn.done || !text || turn.outcome !== "completed"}>
        <summary>{turn.messages.length ? `Messages retrieved (${turn.messages.length})` : "No matching messages"}</summary>
        <ol>{turn.messages.map((row, i) => <li key={i}>
          <strong>{row.subject || "(No subject)"}</strong>
          <div>{row.sender || "Sender unavailable"} · {row.date || "Date unavailable"}</div>
          {row.preview && <p>{row.preview}</p>}
        </li>)}</ol>
      </details>}
      {msgs.map((m) => m.text ? <div key={m.id} className="turn-text"><Markdown text={m.text} streaming={m.streaming} className={m.streaming ? "streaming" : ""} /></div> : null)}

      <Questions qs={qs} onAnswer={onAnswer} queued={queued} />
    </AssistantBlock>
  );
}, (a, b) => a.turn === b.turn && sameMsgs(a.msgs, b.msgs) && a.prevUser === b.prevUser && a.onRegenerate === b.onRegenerate && a.enter === b.enter && a.cv === b.cv && sameQs(a.qs, b.qs) && a.queued === b.queued && a.onAnswer === b.onAnswer && a.waiting === b.waiting);

const ModelRow = memo(function ModelRow({ msg, prevUser, onRegenerate, enter, cv }: { msg: ChatMsg; prevUser?: ChatMsg; onRegenerate: (message: ChatMsg) => void } & Flags) {
  return (
    <AssistantBlock spoken={msg.via === "voice"} text={msg.text} streaming={!!msg.streaming} ts={msg.ts} prevUser={prevUser} busyDone={!msg.streaming} onRegenerate={onRegenerate} enter={enter} cv={cv}>
      {msg.files?.map(file=><GeneratedFile key={file.id} file={file} />)}
      {msg.streaming && <TurnActivityPill phase="writing" />}
      <div className="turn-text"><Markdown text={msg.text} streaming={msg.streaming} className={msg.streaming ? "streaming" : ""} /></div>
    </AssistantBlock>
  );
});

const VoiceRow = memo(function VoiceRow({ turn }: { turn: Turn }) { return <WorkLog turn={turn} />; });

function PendingTurn({ phase }: { phase: TurnPhase }) {
  const ref = useRef<HTMLElement>(null);
  useEnter(ref, "fadeUp");
  return <article ref={ref} className="turn" aria-busy={phase !== "needs-input" || undefined}><header className="turn-head"><MayaMark /><span className="agent-name">{APP_NAME}</span></header><TurnActivityPill phase={phase} /></article>;
}

/** "Jump to latest" springs in and out; it stays mounted while the exit tween runs. */
function JumpButton({ show, onClick }: { show: boolean; onClick: () => void }) {
  const { ref, mounted } = usePresence<HTMLButtonElement>(show);
  if (!mounted) return null;
  return <Button ref={ref} variant="secondary" size="sm" className="jump-latest" iconLeading={<ArrowDownIcon size={14} />} onClick={onClick}>Jump to latest</Button>;
}

export function MessageList({ items, turns = {}, busy = false, onRegenerate, questions, onAnswerQuestion, planWaiting = false, planTurnId, permissionWaiting = false }: { items: ChatItem[]; turns?: TurnsState; busy?: boolean; onRegenerate?: (message: ChatMsg) => void; questions?: QState; onAnswerQuestion?: AnswerFn; planWaiting?: boolean; planTurnId?: string; permissionWaiting?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const top = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const [limit, setLimit] = useState(INITIAL_ROWS);
  const seen = useRef(new Set<string>());
  const mounted = useRef(false);
  const regen = useCallback((message: ChatMsg) => onRegenerate?.(message), [onRegenerate]);

  const all = useMemo(() => groupRows(items, turns), [items, turns]);
  const { rows, hidden } = useMemo(() => windowRows(all, limit), [all, limit]);
  const answer = useCallback<AnswerFn>((id, a) => onAnswerQuestion?.(id, a), [onAnswerQuestion]);
  const shown = useMemo(() => (questions ? visibleEntries(questions) : EMPTY_Q), [questions]);
  const queued = useMemo(() => (questions ? questions.entries.filter((e) => e.status === "pending").length - 1 : 0), [questions]);
  // Cards go under the turn they belong to; questions without a (known) turn render at the end of the thread.
  const { byTurn, loose } = useMemo(() => {
    const ids = new Set<string>();
    for (const r of rows) if (r.kind === "turn") ids.add(r.turn.id);
    const m = new Map<string, QEntry[]>(); const l: QEntry[] = [];
    for (const q of shown) {
      const t = q.req.turnId;
      if (t && ids.has(t)) m.set(t, [...(m.get(t) ?? []), q]); else l.push(q);
    }
    return { byTurn: m, loose: l };
  }, [shown, rows]);
  const last = all[all.length - 1];
  const latestTurn = all.findLast((row) => row.kind === "turn");
  const activeTurn = all.findLast((row): row is Extract<Row, { kind: "turn" }> => row.kind === "turn" && !row.turn.done);
  const waitingById = useMemo(() => new Set(questions?.entries.flatMap((entry) => entry.status === "pending" && entry.req.turnId ? [entry.req.turnId] : [])), [questions]);
  const unscopedWait = permissionWaiting || (planWaiting && !planTurnId) || !!questions?.entries.some((entry) => entry.status === "pending" && !entry.req.turnId);
  const waits = (id: string) => waitingById.has(id) || (planWaiting && planTurnId === id) || (unscopedWait && activeTurn?.turn.id === id);
  const provisional: TurnPhase | null = !activeTurn && busy && (!last || last.kind === "user")
    ? (unscopedWait || planWaiting || waitingById.size > 0 ? "needs-input" : "preparing")
    : null;
  const streamingModel = last?.kind === "model" && !!last.msg.streaming;
  const activePhase = activeTurn ? readTurnPhase(activeTurn.turn, {
    waiting: waits(activeTurn.turn.id), streaming: activeTurn.msgs.some((msg) => msg.streaming && /\S/.test(msg.text)),
  }).phase : streamingModel ? "writing" : provisional;
  const activeTurnId = activeTurn?.turn.id;
  const endedTurnId = latestTurn?.turn.done ? latestTurn.turn.id : undefined;
  const endedPhase = latestTurn?.turn.done ? readTurnPhase(latestTurn.turn).phase : undefined;
  const announcedTurn = useRef<string | undefined>(undefined);
  const [announcement, setAnnouncement] = useState("");
  useEffect(() => {
    if (activePhase) {
      announcedTurn.current = activeTurnId;
      setAnnouncement(TURN_PHASE_LABEL[activePhase]);
    } else if (endedPhase && endedTurnId && announcedTurn.current === endedTurnId) {
      setAnnouncement(TURN_PHASE_LABEL[endedPhase]);
      announcedTurn.current = undefined;
    } else {
      setAnnouncement("");
    }
  }, [activePhase, activeTurnId, endedTurnId, endedPhase]);

  // New conversation / session switch: reset the window and re-pin to the bottom.
  const firstId = items[0]?.id;
  useEffect(() => { setLimit(INITIAL_ROWS); stick.current = true; seen.current.clear(); mounted.current = false; }, [firstId]);

  const toBottom = useCallback(() => { const b = box.current; if (b) b.scrollTop = b.scrollHeight; }, []);
  useLayoutEffect(() => {
    if (!stick.current) return;
    toBottom();
  }, [rows, provisional, toBottom]);

  // Content can grow without new rows (images, work log expanding): keep pinned only while the user is at the bottom.
  useEffect(() => {
    const el = inner.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => { if (stick.current) toBottom(); });
    ro.observe(el);
    return () => ro.disconnect();
  }, [toBottom]);

  // Reveal earlier rows when the top sentinel scrolls into view.
  useEffect(() => {
    const el = top.current, root = box.current;
    if (!el || !root || hidden === 0 || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((e) => { if (e[0]?.isIntersecting) setLimit((l) => l + MORE_ROWS); }, { root, rootMargin: "200px 0px 0px 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, [hidden]);

  useEffect(() => { for (const r of rows) seen.current.add(r.key); mounted.current = true; });

  const onScroll = () => {
    const b = box.current!;
    const near = isNearBottom(b.scrollHeight, b.scrollTop, b.clientHeight);
    stick.current = near;
    setAtBottom((p) => (p === near ? p : near));
  };
  const jump = () => { stick.current = true; setAtBottom(true); toBottom(); };

  const render = (r: Row, idx: number) => {
    const fresh = mounted.current && idx >= rows.length - 2 && !seen.current.has(r.key);
    const cv = idx < rows.length - 4;
    switch (r.kind) {
      case "tool": return <ToolChip key={r.key} name={r.name} status={r.status} />;
      case "notice": return r.error ? <ErrorCard key={r.key} anchor={r.key} error={r.error} onRetry={r.retryText ? () => regen(r.retryText!) : undefined} /> : <Notice key={r.key} id={r.key} text={r.text} tone={r.tone} />;
      case "voice": return <VoiceRow key={r.key} turn={r.turn} />;
      case "user": return <UserRow key={r.key} msg={r.msg} enter={fresh} cv={cv} />;
      case "model": return <ModelRow key={r.key} msg={r.msg} prevUser={r.prevUser} onRegenerate={regen} enter={fresh} cv={cv} />;
      case "turn": return <TurnRow key={r.key} turn={r.turn} msgs={r.msgs} prevUser={r.prevUser} onRegenerate={regen} enter={fresh} cv={cv} qs={byTurn.get(r.turn.id) ?? EMPTY_Q} queued={queued} onAnswer={answer} waiting={waits(r.turn.id)} />;
    }
  };

  return (
    <div className="thread-wrap">
      <div className="thread" ref={box} onScroll={onScroll}>
        <div className="thread-inner" ref={inner} role="log" aria-live="off" aria-label="Conversation">
          <div ref={top} className="thread-top" aria-hidden="true" />
          {hidden > 0 && <button type="button" className="load-earlier" onClick={() => setLimit((l) => l + MORE_ROWS)}>Show {Math.min(hidden, MORE_ROWS)} earlier of {hidden} hidden</button>}
          {rows.map(render)}
          {loose.length > 0 && <Questions qs={loose} onAnswer={answer} queued={queued} />}
          {provisional && <PendingTurn phase={provisional} />}
        </div>
      </div>
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">{announcement}</span>
      <JumpButton show={!atBottom} onClick={jump} />
    </div>
  );
}
