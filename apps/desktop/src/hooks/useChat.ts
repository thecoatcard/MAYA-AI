import { useCallback, useEffect, useRef, useState } from "react";
import { useFilePilotRecovery } from "./useFilePilotRecovery.js";
import type { Transport } from "../transport.js";
import type { ChatItem, FilePilotReceipt, ImageRef, Perm, Todo } from "../lib/types.js";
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
import { isDesktopCommand, isRetiredDesktopCommand, stripAttachments, RETIRED_FILE_UNDO_NOTICE } from "../lib/mentions.js";

/** Backend image references ({id,name,mime,bytes}) -> UI refs; anything malformed is dropped. */
export function normalizeImages(v: unknown): ImageRef[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((x: any) => (x && typeof x.id === "string" && x.id ? [{ id: x.id, name: String(x.name ?? "image"), mime: String(x.mime ?? "image/png"), bytes: Number(x.bytes) || 0 }] : []));
}

/** Conversation state: streaming assistant text, tool chips, todos, permission cards. */
export function useChat(tp: Transport) {
  const filePilotRecovery = useFilePilotRecovery(tp);
  const [items, setItems] = useState<ChatItem[]>([]);
  const [perms, setPerms] = useState<Perm[]>([]);
  const [filePilotReceipt, setFilePilotReceipt] = useState<FilePilotReceipt | null>(null);
  const [todos, setTodos] = useState<Todo[]>([]);
  const [turns, setTurns] = useState<TurnsState>({});
  const known = useRef(new Set<string>());
  const voiceGroup = useRef(0);
  const conversationRevision = useRef(0);
  const [busy, setBusy] = useState(false);
  const questions = useQuestions(tp);
  const answerQuestion = questions.answer;
  const resetQuestions = questions.reset;
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessionTitle, setSessionTitle] = useState<string | null>(null);
  const sessionRef = useRef<{ id: string | null; title: string | null }>({ id: null, title: null });
  sessionRef.current = { id: sessionId, title: sessionTitle };
  const resetRef = useRef<(m?: { role: "user" | "model"; text: string; images?: unknown; via?: "voice" }[], id?: string | null, title?: string | null) => void>(() => {});
  const counter = useRef(0);
  const nid = () => `i${++counter.current}`;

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

  const notice = useCallback((text: string, tone?: "info") => setItems((p) => [...p, { kind: "notice", id: nid(), text, tone }]), []);
  const [outputs, setOutputs] = useState<OutputsState>({});
  const planNoticed = useRef(new Set<string>());
  const plans = usePlans(tp, (e) => notice(e.decision ? DECISION_LABEL[e.decision] : "Plan answered.", "info"));
  const resetPlans = plans.reset;

  useEffect(() => () => batcher.current?.cancel(), []);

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
      case "chat.filePilot.receipt": if (d && typeof d.id === "string" && typeof d.path === "string") setFilePilotReceipt({ id: d.id, path: d.path }); break;
      case "permission.request": if (d?.taskId) break; /* task approvals live on the Tasks page */ setPerms((p) => { const rest = p.filter((x) => !x.revised); return rest.some((x) => x.id === d.id) ? rest : [...rest, d]; }); break;
      case "permission.cancel": setPerms((p) => p.filter((x) => x.id !== d.id || x.revised)); break;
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
        if (d?.action === "confirm-undo") break; // Ignore retired requests from older sidecars.
        if (d?.ok && (name === "clear" || name === "new")) {
          resetRef.current(undefined, sessionRef.current.id, sessionRef.current.title);
          setItems((p) => [...p, { kind: "notice", id: nid(), text: "Started a new conversation.", tone: "info" }]);
          break;
        }
        setItems((p) => [...p, { kind: "notice", id: nid(), text: String(d?.message ?? (d?.ok ? "Done." : "Command failed.")), tone: d?.ok ? "info" : undefined }]);
        break;
      }
      case "session": setSessionId(d?.id ?? null); setSessionTitle(d?.title ?? null); break;
      case "sidecar.disconnected":
        batcher.current?.cancel();
        setBusy(false);
        setPerms([]);
        resetQuestions();
        resetPlans();
        setTurns((t) => reduceTurns(t, "sidecar.disconnected", {}));
        setItems((p) => p.map((i) => (i.kind === "msg" && i.streaming ? { ...i, streaming: false } : i)));
        break;
      case "chat.done":
        setBusy(false);
        setPerms((p) => (p.some((x) => x.revised) ? p.filter((x) => !x.revised) : p));
        setItems((p) => p.map((i) => (i.kind === "msg" && i.streaming ? { ...i, streaming: false } : i)));
        break;
      case "error": {
        const error = toUiError(d);
        setItems((p) => [...p, { kind: "notice", id: nid(), text: `${error.title}: ${error.message}`, error }]);
        break;
      }
    }
  }), [tp, notice, resetQuestions, resetPlans]);

  /**
   * A message typed while a question is pending is sent as the free-text answer to the FIRST pending question when that
   * question allows free text; otherwise it is sent as a normal message. Voice mode: spoken transcripts never auto-answer
   * (they flow through addTranscript only); questions are answered by clicks or typing, which keeps behaviour predictable.
   */
  const pending = firstPending(questions.state);
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const send = useCallback((text: string, opts: { thinking?: boolean; voice?: boolean; images?: PendingImage[] } = {}) => {
    if (isRetiredDesktopCommand(text)) { notice(RETIRED_FILE_UNDO_NOTICE, "info"); return; }
    const q = pendingRef.current;
    const pics = opts.voice ? [] : (opts.images ?? []);
    if (q && q.req.allowFreeText && !q.sending && text.trim() && !pics.length) {
      setItems((p) => [...p, { kind: "msg", id: nid(), role: "user", text, via: "text", ts: Date.now() }]);
      answerQuestion(q.req.id, { text: text.trim() });
      return;
    }
    stopSpeaking();
    voiceGroup.current++;
    const builtin = isDesktopCommand(text); // /mode /clear /new: handled by the sidecar, no user bubble, no model turn
    const refs: ImageRef[] = pics.map((i) => ({ name: i.name, mime: i.mime, bytes: i.bytes, localUrl: i.previewUrl, localBlob: i.blob }));
    if (opts.voice && !builtin) {
      const revision = conversationRevision.current;
      return tp.request("voice.text", { text }).then((receipt) => {
        if (revision !== conversationRevision.current) return false;
        if (receipt?.ok !== true) {
          notice(receipt?.code === "too_large" ? "Live Voice did not send this message. Shorten the draft and retry." : "Live Voice did not send this message. Reconnect and retry, or send it as text.");
          return false;
        }
        setItems((p) => [...p, { kind: "msg", id: nid(), role: "user", text, via: "text", ts: Date.now() }]);
        return true;
      }).catch(() => {
        if (revision === conversationRevision.current) notice("Live Voice could not confirm the send. Your draft is unchanged.");
        return false;
      });
    }
    if (!builtin) setItems((p) => [...p, { kind: "msg", id: nid(), role: "user", text, via: "text", ts: Date.now(), ...(refs.length ? { images: refs } : {}) }]);
    setBusy(true);
    const params: Record<string, unknown> = { text };
    if (opts.thinking) params.thinking = true;
    if (pics.length) params.images = toWire(pics);
    tp.request("chat.send", params).catch((e) => { setBusy(false); notice(`Could not send: ${e?.message ?? e}`); });
  }, [tp, notice, answerQuestion]);

  const abort = useCallback(() => {
    batcher.current?.flush();
    tp.call("chat.abort");
    setBusy(false);
    setPerms((p) => p.filter((x) => !x.revised));
    setItems((p) => p.map((i) => (i.kind === "msg" && i.streaming ? { ...i, streaming: false } : i)));
  }, [tp]);

  const reply = useCallback((p: Perm, decision: string) => {
    tp.call("permission.reply", decision === "allow-prefix" && p.prefix ? { id: p.id, decision, prefix: p.prefix } : { id: p.id, decision });
    setPerms((x) => x.filter((y) => y.id !== p.id));
  }, [tp]);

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

  const reset = useCallback((messages: { role: "user" | "model"; text: string; images?: unknown; via?: "voice" }[] = [], id: string | null = null, title: string | null = null) => {
    conversationRevision.current++;
    batcher.current?.cancel();
    setItems(messages.map((m) => { const images = normalizeImages(m.images); return { kind: "msg", id: nid(), role: m.role === "user" ? "user" : "model", text: m.role === "user" && m.via !== "voice" ? stripAttachments(String(m.text)) : String(m.text), ...(m.via === "voice" ? { via: m.via } : {}), ...(images.length ? { images } : {}) }; }));
    setPerms([]); setFilePilotReceipt(null); resetQuestions(); resetPlans(); setOutputs({}); planNoticed.current.clear(); setTodos([]); setTurns({}); known.current.clear(); setBusy(false); setSessionId(id); setSessionTitle(title);
  }, [resetQuestions, resetPlans]);

  resetRef.current = reset;

  /** Resend an earlier user message as a fresh turn. */
  const regenerate = useCallback((text: string) => { if (text.trim()) send(text); }, [send]);

  const firstUser = items.find((i) => i.kind === "msg" && i.role === "user");
  const title = sessionTitle || (firstUser?.kind === "msg" ? firstUser.text.replace(/\s+/g, " ").slice(0, 60) : "") || "New conversation";
  return { items, turns, outputs, plans: plans.state, pendingPlan: plans.pending, replyPlan: plans.reply, perms, questions: questions.state, answerQuestion, pendingQuestion: pending, todos, busy, sessionId, title, send, regenerate, abort, reply, filePilotReceipt, filePilotRecovery, previewPerm, revisePerm, addTranscript, reset, notice, setBusy };
}
