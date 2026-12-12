import { useCallback, useEffect, useRef, useState } from "react";
import type { Transport } from "../transport.js";
import type { ComposioConnectReq } from "../components/ComposioConnectCard.js";
import type { ChatItem, ImageRef, Perm, Todo } from "../lib/types.js";
import { toWire, type PendingImage } from "../lib/images.js";
import { attachmentCache } from "../lib/attachmentCache.js";
import type { DesignPatch, Feedback } from "../lib/emailRevise.js";
import { stopSpeaking } from "../lib/speech.js";
import { isVoiceTurn, reduceTurns, type TurnsState } from "./useTurns.js";
import { isPlanBlock, reduceOutputs, type OutputsState } from "./useToolOutput.js";
import { DECISION_LABEL, usePlans } from "./usePlans.js";
import { firstPending, useQuestions } from "./useQuestions.js";
import { toUiError } from "../lib/errors.js";
import { reduceTodos } from "../lib/todos.js";
import { createDeltaBatcher, type DeltaBatcher } from "../lib/streaming.js";
import { isDesktopCommand, stripAttachments } from "../lib/mentions.js";
import { replyOnce } from "./approval.js";

import {
  INITIAL_CHAT_QUEUE_STATE, abortQueue, beginDispatch, enqueueMessage, failDispatch, finishTurn, removeQueuedMessage,
  type ChatQueueState, type QueuedMessage,
} from "./chatQueue.js";
export type { QueuedMessage } from "./chatQueue.js";

/** Backend image references ({id,name,mime,bytes}) -> UI refs; anything malformed is dropped. */
export function normalizeImages(v: unknown): ImageRef[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((x: any) => (x && typeof x.id === "string" && x.id ? [{ id: x.id, name: String(x.name ?? "image"), mime: String(x.mime ?? "image/png"), bytes: Number(x.bytes) || 0 }] : []));
}

/** `/undo` waits for the user: the checkpoint the sidecar proposes to restore. */
export interface UndoRequest { id: string; label: string; files: number; paths: string[] }

export type { ComposioConnectReq };

/** Conversation state: streaming assistant text, tool chips, todos, permission cards. */
export function useChat(tp: Transport) {
  const [items, setItems] = useState<ChatItem[]>([]);
  const [perms, setPerms] = useState<Perm[]>([]);
  const [connectRequests, setConnectRequests] = useState<ComposioConnectReq[]>([]);
  const [todos, setTodos] = useState<Todo[]>([]);
  const [turns, setTurns] = useState<TurnsState>({});
  const known = useRef(new Set<string>());
  const voiceGroup = useRef(0);
  const [busy, setBusyRaw] = useState(false);
  const [queue, setQueue] = useState<QueuedMessage[]>([]);
  const qStateRef = useRef<ChatQueueState>(INITIAL_CHAT_QUEUE_STATE);
  const generation = useRef(0);
  const replying = useRef(new Set<string>());
  const releaseQueued = useCallback((id?: string) => {
    for (const m of qStateRef.current.queue) {
      if (id && id !== m.id) continue;
      for (const img of m.images ?? []) if (img.previewUrl) URL.revokeObjectURL(img.previewUrl);
    }
  }, []);
  const syncQueueState = useCallback((next: ChatQueueState) => {
    const prev = qStateRef.current;
    qStateRef.current = next;
    if (next.busy !== prev.busy) setBusyRaw(next.busy);
    if (next.queue !== prev.queue) setQueue(next.queue);
  }, []);
  const setBusy = useCallback((value: boolean | ((prev: boolean) => boolean)) => {
    const prev = qStateRef.current;
    const nextBusy = typeof value === "function" ? value(prev.busy) : value;
    syncQueueState({ ...prev, busy: nextBusy });
  }, [syncQueueState]);
  const questions = useQuestions(tp);
  const answerQuestion = questions.answer;
  const resetQuestions = questions.reset;
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessionTitle, setSessionTitle] = useState<string | null>(null);
  const [tainted, setTainted] = useState(false);
  const [taintReasons, setTaintReasons] = useState<string[]>([]);
  const [undoRequest, setUndoRequest] = useState<UndoRequest | null>(null);
  const sessionRef = useRef<{ id: string | null; title: string | null }>({ id: null, title: null });
  sessionRef.current = { id: sessionId, title: sessionTitle };
  const resetRef = useRef<(m?: { role: "user" | "model"; text: string; images?: unknown; via?: "voice" }[], id?: string | null, title?: string | null, preserveQueue?: boolean) => void>(() => {});
  const counter = useRef(0);
  const nid = () => `i${++counter.current}`;
  const notice = useCallback((text: string, tone?: "info") => setItems((p) => [...p, { kind: "notice", id: nid(), text, tone }]), []);

  const dispatchMessage = useCallback(async (msg: { text: string; thinking?: boolean; images?: PendingImage[] }, fromQueue = false): Promise<boolean> => {
    const sentIn = generation.current;
    const pics = msg.images ?? [];
    const builtin = isDesktopCommand(msg.text); // /mode /clear /new /undo: handled by the sidecar, no user bubble, no model turn
    const refs: ImageRef[] = pics.map((i) => ({ name: i.name, mime: i.mime, bytes: i.bytes, localUrl: i.previewUrl, localBlob: i.blob }));
    const id = nid();
    if (!builtin) setItems((p) => [...p, { kind: "msg", id, role: "user", text: msg.text, via: "text", ts: Date.now(), ...(refs.length ? { images: refs } : {}) }]);
    const { state, bypassed } = beginDispatch(qStateRef.current, builtin);
    syncQueueState(state);
    const params: Record<string, unknown> = { text: msg.text };
    if (msg.thinking) params.thinking = true;
    if (pics.length) params.images = toWire(pics);
    try {
      await tp.request("chat.send", params);
      return true;
    } catch (e: any) {
      if (sentIn !== generation.current) return false;
      if (!fromQueue) setItems((items) => items.filter((item) => item.id !== id));
      notice(`Could not send: ${e?.message ?? e}`);
      if (e?.code === "disconnected" || e?.code === "timeout") {
        releaseQueued();
        syncQueueState(INITIAL_CHAT_QUEUE_STATE);
        return false;
      }
      const res = failDispatch(qStateRef.current, bypassed);
      syncQueueState(res.state);
      if (res.next) void dispatchMessage(res.next, true);
      return false;
    }
  }, [tp, notice, syncQueueState, releaseQueued]);

  /** text.delta updates are coalesced to at most one state update per animation frame. */
  const batcher = useRef<DeltaBatcher<string | undefined> | null>(null);
  if (!batcher.current) {
    batcher.current = createDeltaBatcher<string | undefined>((turnId, text) => {
      setItems((p) => {
        const last = p[p.length - 1];
        if (last?.kind === "msg" && last.role === "model" && last.streaming) return [...p.slice(0, -1), { ...last, text: last.text + text }];
        return [...p, { kind: "msg", id: nid(), role: "model", text, streaming: true, turnId, ts: Date.now() }];
      });
    });
  }

  const [outputs, setOutputs] = useState<OutputsState>({});
  const planNoticed = useRef(new Set<string>());
  const plans = usePlans(tp, (e) => notice(e.decision ? DECISION_LABEL[e.decision] : "Plan answered.", "info"));
  const resetPlans = plans.reset;

  useEffect(() => () => { generation.current++; batcher.current?.cancel(); releaseQueued(); attachmentCache.clear(); }, [releaseQueued]);

  useEffect(() => tp.onEvent((ev, d0) => {
    let d = d0;
    if (ev !== "text.delta") batcher.current?.flush(); // keep ordering: apply queued text before any other event
    if (ev === "step" && d?.turnId === "voice") {
      // Voice tool calls: group consecutive ones into one compact work item.
      d = { ...d, turnId: `voice:${voiceGroup.current}` };
    }
    if ((ev === "turn.start" || ev === "step") && typeof d?.turnId === "string" && !known.current.has(d.turnId)) {
      const turnId: string = d.turnId;
      known.current.add(turnId);
      setItems((p) => [...p, { kind: "work", id: nid(), turnId }]);
    }
    if (ev === "turn.start" || ev === "step" || ev === "agent.step" || ev === "turn.end" || ev === "chat.done") setTurns((t) => reduceTurns(t, ev, d));
    if (ev === "tool.output" && !d?.taskId) setOutputs((o) => reduceOutputs(o, ev, d));
    if ((ev === "tool" || ev === "step") && (isPlanBlock(d?.error) || isPlanBlock(d?.message) || isPlanBlock(d?.result) || isPlanBlock(d?.detail))) {
      const key = String(d?.turnId ?? "");
      if (!planNoticed.current.has(key)) {
        planNoticed.current.add(key);
        notice("Plan mode is on: the assistant can only read, so that action was blocked. It will propose a plan for you to approve.", "info");
      }
    }
    if (ev === "text.delta" || ev === "text") { if (isVoiceTurn(String(d?.turnId ?? ""))) d = { ...d, turnId: undefined }; }
    switch (ev) {
      case "transport.disconnected": {
        generation.current++;
        const count = qStateRef.current.queue.length;
        releaseQueued();
        syncQueueState(INITIAL_CHAT_QUEUE_STATE);
        setPerms([]); setConnectRequests([]); resetQuestions(); resetPlans(); setUndoRequest(null);
        setTurns((t) => reduceTurns(t, "chat.done", {}));
        setItems((items) => items.map((i) => i.kind === "msg" && i.streaming ? { ...i, streaming: false } : i));
        setSessionId(null); setSessionTitle(null); setTainted(false); setTaintReasons([]);
        notice(`Connection lost. Reopen a saved conversation to continue it.${count ? ` ${count} queued message(s) were not sent.` : ""}`);
        break;
      }
      case "text.reset":
        setItems((items) => {
          const last = items.at(-1);
          return last?.kind === "msg" && last.streaming ? items.slice(0, -1) : items;
        });
        break;
      case "text.delta":
        batcher.current?.push(d?.turnId, String(d?.text ?? ""));
        break;
      case "text":
        setItems((p) => {
          const last = p[p.length - 1];
          if (last?.kind === "msg" && last.role === "model" && last.streaming) return [...p.slice(0, -1), { ...last, text: String(d?.text ?? last.text), streaming: false }];
          return [...p, { kind: "msg", id: nid(), role: "model", text: String(d?.text ?? ""), turnId: d?.turnId, ts: Date.now() }];
        });
        break;
      case "tool":
        setItems((p) => {
          const status = String(d?.status ?? "run");
          if (status !== "run") {
            for (let i = p.length - 1; i >= 0; i--) {
              const it = p[i]!;
              if (it.kind === "tool" && it.name === d.name && it.status === "run") return [...p.slice(0, i), { ...it, status }, ...p.slice(i + 1)];
            }
          }
          return [...p, { kind: "tool", id: nid(), name: String(d?.name ?? "tool"), status, args: d?.args, turnId: d?.turnId }];
        });
        break;
      case "todos": setTodos((prev) => reduceTodos(prev, d)); break;
      case "permission.request": if (d?.taskId) break; /* task approvals live on the Tasks page */ setPerms((p) => { const rest = p.filter((x) => !x.revised); return rest.some((x) => x.id === d.id) ? rest : [...rest, d]; }); break;
      case "permission.cancel": setPerms((p) => p.filter((x) => x.id !== d.id || x.revised)); break;
      case "composio.connect.request":
        if (d?.taskId || typeof d?.id !== "string" || typeof d?.toolkit !== "string") break;
        setConnectRequests((p) => (p.some((x) => x.id === d.id) ? p : [...p, { id: d.id, toolkit: d.toolkit, appName: String(d.appName ?? d.toolkit), turnId: d.turnId }]));
        break;
      case "composio.connect.cancel":
        setConnectRequests((p) => p.filter((x) => x.id !== d?.id));
        break;
      case "chat.user": {
        // The backend echoes what was typed plus what each @ mention resolved to (attached, refused, missing...).
        const mentions = Array.isArray(d?.mentions) ? d.mentions : [];
        const images = normalizeImages(d?.images);
        if (!mentions.length && !images.length) break;
        setItems((p) => {
          for (let i = p.length - 1; i >= 0; i--) {
            const it = p[i]!;
            if (it.kind === "msg" && it.role === "user") {
              // the picture just sent is already in memory: hand its bytes to the thumbnail cache under the stored id (no fetch back) and drop the local URL
              const merged = images.length ? images.map((im, k) => {
                const local = it.images?.[k];
                if (local?.localBlob) attachmentCache.seed(im.id!, local.localBlob);
                else if (local?.localUrl) return { ...im, localUrl: local.localUrl };
                if (local?.localUrl) URL.revokeObjectURL(local.localUrl);
                return im;
              }) : it.images;
              const next = { ...it, ...(mentions.length && !it.mentions ? { mentions } : {}), ...(images.length ? { images: merged } : {}) };
              return next.mentions === it.mentions && next.images === it.images ? p : [...p.slice(0, i), next, ...p.slice(i + 1)];
            }
          }
          return [...p, { kind: "msg", id: nid(), role: "user", text: String(d?.text ?? ""), via: "text", ts: Date.now(), ...(mentions.length ? { mentions } : {}), ...(images.length ? { images } : {}) }];
        });
        break;
      }
      case "notice":
        if (d?.taskId || !d?.message) break; /* task problems live on the Tasks page */
        setItems((p) => [...p, { kind: "notice", id: nid(), text: String(d.message), tone: d.level === "info" ? "info" : undefined }]);
        break;
      case "command.result": {
        // Built-in slash commands never reach the model: show the outcome as a system notice, not a chat message.
        const name = String(d?.name ?? "");
        if (d?.action === "confirm-undo" && d.checkpoint?.id) {
          const c = d.checkpoint;
          setUndoRequest({ id: String(c.id), label: String(c.label ?? ""), files: Number(c.files) || 0, paths: Array.isArray(c.paths) ? c.paths.map(String) : [] });
          break;
        }
        if (d?.ok && (name === "clear" || name === "new")) {
          resetRef.current(undefined, sessionRef.current.id, sessionRef.current.title, true);
          setItems((p) => [...p, { kind: "notice", id: nid(), text: "Started a new conversation.", tone: "info" }]);
          break;
        }
        setItems((p) => [...p, { kind: "notice", id: nid(), text: String(d?.message ?? (d?.ok ? "Done." : "Command failed.")), tone: d?.ok ? "info" : undefined }]);
        break;
      }
      case "taint":
        setTainted(!!d?.tainted);
        setTaintReasons(Array.isArray(d?.reasons) ? d.reasons.map(String).filter(Boolean) : []);
        break;
      case "session":
        setSessionId(d?.id ?? null);
        setSessionTitle(d?.title ?? null);
        if (typeof d?.tainted === "boolean") setTainted(d.tainted);
        if (Array.isArray(d?.taintReasons)) setTaintReasons(d.taintReasons.map(String).filter(Boolean));
        break;
      case "chat.done": {
        const res = finishTurn(qStateRef.current, { command: Boolean(d?.command) });
        syncQueueState(res.state);
        if (res.ignored) break;
        setPerms((p) => (p.some((x) => x.revised) ? p.filter((x) => !x.revised) : p));
        setItems((p) => p.map((i) => (i.kind === "msg" && i.streaming ? { ...i, streaming: false } : i)));
        if (res.next) void dispatchMessage(res.next, true);
        break;
      }
      case "error": {
        const error = toUiError(d);
        setItems((p) => [...p, { kind: "notice", id: nid(), text: `${error.title}: ${error.message}`, error }]);
        break;
      }
    }
  }), [tp, notice, dispatchMessage, syncQueueState, resetQuestions, resetPlans, releaseQueued]);

  /**
   * A message typed while a question is pending is sent as the free-text answer to the FIRST pending question when that
   * question allows free text; otherwise it is sent as a normal message. Voice mode: spoken transcripts never auto-answer
   * (they flow through addTranscript only); questions are answered by clicks or typing, which keeps behaviour predictable.
   */
  const pending = firstPending(questions.state);
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const send = useCallback(async (text: string, opts: { thinking?: boolean; voice?: boolean; images?: PendingImage[] } = {}): Promise<boolean> => {
    const q = pendingRef.current;
    const pics = opts.voice ? [] : (opts.images ?? []);
    if (q && q.req.allowFreeText && !q.sending && text.trim() && !pics.length) {
      const id = nid();
      setItems((p) => [...p, { kind: "msg", id, role: "user", text, via: "text", ts: Date.now() }]);
      const accepted = await answerQuestion(q.req.id, { text: text.trim() });
      if (!accepted) setItems((p) => p.filter((m) => m.id !== id));
      return accepted;
    }
    stopSpeaking();
    voiceGroup.current++;
    const builtin = isDesktopCommand(text);
    if (opts.voice && !builtin) {
      try { await tp.request("voice.text", { text }); return true; }
      catch (e: any) { notice(`Could not send: ${e?.message ?? e}`); return false; }
    }
    if (qStateRef.current.busy && !builtin) {
      const next: QueuedMessage = { id: nid(), text, thinking: opts.thinking, ...(pics.length ? { images: pics } : {}) };
      syncQueueState(enqueueMessage(qStateRef.current, next));
      return true;
    }
    return dispatchMessage({ text, thinking: opts.thinking, images: pics });
  }, [tp, answerQuestion, dispatchMessage, syncQueueState, notice]);

  const removeQueued = useCallback((id: string) => {
    releaseQueued(id);
    syncQueueState(removeQueuedMessage(qStateRef.current, id));
  }, [syncQueueState, releaseQueued]);

  const abort = useCallback(() => {
    batcher.current?.flush();
    releaseQueued();
    const { state, dropped } = abortQueue(qStateRef.current);
    syncQueueState(state);
    tp.call("chat.abort");
    setPerms((p) => p.filter((x) => !x.revised));
    setConnectRequests([]);
    setItems((p) => p.map((i) => (i.kind === "msg" && i.streaming ? { ...i, streaming: false } : i)));
    if (dropped > 0) notice(`Stopped. Cleared ${dropped} queued request${dropped === 1 ? "" : "s"}.`, "info");
  }, [tp, notice, syncQueueState, releaseQueued]);

  const replyConnect = useCallback((id: string, connected: boolean) => {
    void replyOnce(replying.current, tp, "composio.connect.reply", { id, connected, cancelled: !connected },
      () => setConnectRequests((p) => p.filter((x) => x.id !== id)), () => notice("Could not confirm your connection choice. Please try again."));
  }, [tp, notice]);

  const reply = useCallback((p: Perm, decision: string) => {
    void replyOnce(replying.current, tp, "permission.reply", { id: p.id, decision, ...(decision === "allow-prefix" && p.prefix ? { prefix: p.prefix } : {}) },
      () => setPerms((x) => x.filter((y) => y.id !== p.id)), () => notice("Could not confirm your approval choice. Please try again."));
  }, [tp, notice]);

  /** Instant, deterministic design preview. Resolves the new preview; rejects with the backend message. */
  const previewPerm = useCallback(async (id: string, patch: DesignPatch): Promise<unknown> => (await tp.request("permission.preview", { id, patch }))?.preview, [tp]);

  /** Ask the AI to regenerate. On success the card turns into a read-only summary until the next request replaces it. */
  const revisePerm = useCallback(async (p: Perm, feedback: Feedback) => {
    await tp.request("permission.reply", { id: p.id, decision: "revise", feedback });
    setBusy(true);
    setPerms((x) => x.map((y) => (y.id === p.id ? { ...y, revised: feedback.text } : y)));
  }, [tp]);

  /** Spoken turns arrive as fragments; merge adjacent ones from the same speaker. */
  const addTranscript = useCallback((role: "user" | "model", text: string) => {
    voiceGroup.current++;
    setItems((p) => {
      const last = p[p.length - 1];
      if (last?.kind === "msg" && last.via === "voice" && last.role === role) return [...p.slice(0, -1), { ...last, text: last.text + text }];
      return [...p, { kind: "msg", id: nid(), role, text, via: "voice", ts: Date.now() }];
    });
  }, []);

  const reset = useCallback((messages: { role: "user" | "model"; text: string; images?: unknown; via?: "voice" }[] = [], id: string | null = null, title: string | null = null, preserveQueue = false, protection?: { tainted?: boolean; taintReasons?: string[] }) => {
    batcher.current?.cancel();
    setUndoRequest(null);
    setItems(messages.map((m) => { const images = normalizeImages(m.images); return { kind: "msg", id: nid(), role: m.role === "user" ? "user" : "model", text: m.role === "user" && m.via !== "voice" ? stripAttachments(String(m.text)) : String(m.text), ...(m.via === "voice" ? { via: m.via } : {}), ...(images.length ? { images } : {}) }; }));
    if (!preserveQueue) {
      generation.current++;
      releaseQueued();
      setPerms([]); setConnectRequests([]); syncQueueState(INITIAL_CHAT_QUEUE_STATE); resetQuestions(); resetPlans();
    }
    setOutputs({}); planNoticed.current.clear(); setTodos([]); setTurns({}); known.current.clear(); setSessionId(id); setSessionTitle(title);
    setTainted(!!protection?.tainted); setTaintReasons(protection?.taintReasons ?? []);
  }, [resetQuestions, resetPlans, syncQueueState, releaseQueued]);

  resetRef.current = reset;
  const clearUndo = useCallback(() => setUndoRequest(null), []);

  /** Resend an earlier user message as a fresh turn. */
  const regenerate = useCallback((text: string) => { if (text.trim()) send(text); }, [send]);

  const firstUser = items.find((i) => i.kind === "msg" && i.role === "user");
  const title = sessionTitle || (firstUser?.kind === "msg" ? firstUser.text.replace(/\s+/g, " ").slice(0, 60) : "") || "New conversation";
  return { items, turns, outputs, plans: plans.state, pendingPlan: plans.pending, replyPlan: plans.reply, perms, connectRequests, replyConnect, queue, removeQueued, questions: questions.state, answerQuestion, pendingQuestion: pending, todos, busy, sessionId, title, tainted, taintReasons, send, regenerate, abort, reply, undoRequest, clearUndo, previewPerm, revisePerm, addTranscript, reset, notice, setBusy };
}
