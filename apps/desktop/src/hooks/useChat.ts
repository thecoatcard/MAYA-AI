import { useCallback, useEffect, useRef, useState } from "react";
import { independentRequest } from "../../shared/independent.js";
import { getAuthApi } from "../lib/auth.js";
import { readComposioConnectionRequired, type ComposioConnectionRequired } from "../lib/composioChatConnection.js";
import { useFilePilotRecovery } from "./useFilePilotRecovery.js";
import type { Transport } from "../transport.js";
import type { ChatItem, ChatMsg, FilePilotReceipt, ImageRef, Perm } from "../lib/types.js";
import { MAX_IMAGES, toWire, type PendingImage } from "../lib/images.js";
import { attachmentCache } from "../lib/attachmentCache.js";
import type { DesignPatch, Feedback } from "../lib/emailRevise.js";
import { stopSpeaking } from "../lib/speech.js";
import { isVoiceTurn, reduceTurns, type TurnsState } from "./useTurns.js";
import { isPlanBlock, reduceOutputs, type OutputsState } from "./useToolOutput.js";
import { DECISION_LABEL, usePlans } from "./usePlans.js";
import { firstPending, useQuestions } from "./useQuestions.js";
import { toUiError } from "../lib/errors.js";
import { emptyChecklist, reduceChecklist, reduceTodos } from "../lib/todos.js";
import { createDeltaBatcher, type DeltaBatcher } from "../lib/streaming.js";
import { regenerationNeedsContext, splitAttachments } from "../lib/message.js";

type TextSubmission = { id: string; revision: number; text: string; echo?: { mentions: ChatMsg["mentions"]; images: ImageRef[] } };
type RestoredMsg = { files?: ChatMsg['files']; role: "user" | "model"; text: string; images?: unknown; via?: "voice"; createdAt?: unknown; attachmentNames?: unknown };
export function restoreChatMessage(m: RestoredMsg, id: string): ChatMsg {
  const images = normalizeImages(m.images);
  const raw = String(m.text);
  const fromUser = m.role === "user" && m.via !== "voice";
  const split = fromUser ? splitAttachments(raw) : { files: [], body: raw };
  const names = Array.isArray(m.attachmentNames) ? m.attachmentNames.filter((n): n is string => typeof n === "string" && !!n && n.length <= 512 && !/[\u0000-\u001f\u007f/\\]/.test(n)).slice(0, 100) : [];
  const attachmentNames = [...new Set([...names, ...split.files])];
  const ts = typeof m.createdAt === "number" && Number.isFinite(m.createdAt) && m.createdAt > 0 ? m.createdAt : undefined;
  return { kind: "msg", id, role: m.role, ...(m.files?.length ? { files:m.files } : {}), text: fromUser ? stripAttachments(split.body) : split.body, ...(m.via ? { via: m.via } : {}), ...(images.length ? { images } : {}),
    ...(attachmentNames.length ? { attachmentNames } : {}), ...(ts !== undefined ? { ts } : {}) };
}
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
  const [connectionRequired, setConnectionRequired] = useState<ComposioConnectionRequired | null>(null);
  const connectionRef = useRef<ComposioConnectionRequired | null>(null);
  const shownConnectionTurns = useRef(new Set<string>());
  const eligibleConnectionTurns = useRef(new Set<string>());
  const isCurrentConnection = useCallback((required: ComposioConnectionRequired) => connectionRef.current === required, []);
  const clearConnectionRequired = useCallback(() => { connectionRef.current = null; setConnectionRequired(null); }, []);
  useEffect(() => getAuthApi()?.onSessionChanged(() => { eligibleConnectionTurns.current.clear(); clearConnectionRequired(); }), [clearConnectionRequired]);
  const [filePilotReceipt, setFilePilotReceipt] = useState<FilePilotReceipt | null>(null);
  const [checklist, setChecklist] = useState(emptyChecklist);
  const [turns, setTurns] = useState<TurnsState>({});
  const known = useRef(new Set<string>());
  const runningTurns = useRef(new Set<string>());
  const endedTurns = useRef(new Set<string>());
  const voiceGroup = useRef(0);
  const conversationRevision = useRef(0);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  busyRef.current = busy;
  const [stopping, setStopping] = useState(false);
  const stoppingRef = useRef<{ turnId?: string } | null>(null);
  const submission = useRef<TextSubmission | null>(null);
  const voiceDispatch = useRef<{ revision: number } | null>(null);
  const replies = useRef(new Map<string, symbol>());
  const permissionTurns = useRef(new Map<string, string | undefined>());
  const [permissionDelivery, setPermissionDelivery] = useState<Record<string, "sending" | "uncertain">>({});
  const questions = useQuestions(tp);
  const answerQuestion = questions.answer;
  const resetQuestions = questions.reset;
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessionTitle, setSessionTitle] = useState<string | null>(null);
  const sessionRef = useRef<{ id: string | null; title: string | null }>({ id: null, title: null });
  sessionRef.current = { id: sessionId, title: sessionTitle };
  const resetRef = useRef<(m?: RestoredMsg[], id?: string | null, title?: string | null) => void>(() => {});
  const counter = useRef(0);
  const nid = () => `i${++counter.current}`;

  /** text.delta updates are coalesced to at most one state update per animation frame. */
  const batcher = useRef<DeltaBatcher<string | undefined> | null>(null);
  if (!batcher.current) {
    batcher.current = createDeltaBatcher<string | undefined>((turnId, text) => {
      setItems((p) => {
        const i = p.findLastIndex(m => m.kind === "msg" && m.streaming && m.turnId === turnId);
        const last = p[i];
        if (last?.kind === "msg") return [...p.slice(0, i), { ...last, text: last.text + text }, ...p.slice(i + 1)];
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
    const turn = typeof d?.turnId === "string" && d.turnId ? d.turnId as string : undefined;
    if (typeof d?.sessionId === "string" && sessionRef.current.id !== null && d.sessionId !== sessionRef.current.id &&
        ["turn.start", "turn.progress", "turn.end", "chat.done", "step", "tool", "text", "text.delta", "text.reset", "todos", "error"].includes(ev)) return;
    if (turn && !isVoiceTurn(turn)) {
      if (ev === "turn.start") {
        if (endedTurns.current.has(turn)) return;
        runningTurns.current.add(turn);
        if (sessionRef.current.id && d?.sessionId === sessionRef.current.id) eligibleConnectionTurns.current.add(turn);
      }
      if (ev === "chat.done" || ev === "turn.end") {
        if (!known.current.has(turn)) return; // late completion from a conversation no longer active
        endedTurns.current.add(turn);
        eligibleConnectionTurns.current.delete(turn);
        if (ev === "chat.done") runningTurns.current.delete(turn);
      }
      if (endedTurns.current.has(turn) && ["text.delta", "text", "text.reset", "turn.progress", "todos"].includes(ev)) return;
    }
    if (["turn.start", "turn.end", "chat.done", "todos", "sidecar.disconnected"].includes(ev)) setChecklist((state) => reduceChecklist(state, ev, d));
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
    if (ev === "turn.start" || ev === "turn.progress" || ev === "step" || ev === "agent.step" || ev === "turn.end" || ev === "chat.done" || (ev === "error" && turn && !d?.taskId)) setTurns((t) => reduceTurns(t, ev, d));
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
      case "text.reset":
        setItems(p => p.filter(m => m.kind !== "msg" || !m.streaming || m.turnId !== turn));
        break;
      case "text":
        setItems((p) => {
          const i = p.findLastIndex(m => m.kind === "msg" && m.streaming && m.turnId === d?.turnId);
          const last = p[i];
          if (last?.kind === "msg") return [...p.slice(0, i), { ...last, text: String(d?.text ?? last.text), streaming: false }, ...p.slice(i + 1)];
          return [...p, { kind: "msg", id: nid(), role: "model", text: String(d?.text ?? ""), turnId: d?.turnId, ts: Date.now() }];
        });
        break;
      case "tool":
        setItems((p) => {
          const status = String(d?.status ?? "run");
          if (turn && !isVoiceTurn(turn) && endedTurns.current.has(turn) && status === "run") return p;
          if (status !== "run") {
            for (let i = p.length - 1; i >= 0; i--) {
              const it = p[i]!;
              if (it.kind === "tool" && it.name === d.name && (it.turnId === d.turnId || !it.turnId && !d.turnId) && it.status === "run") return [...p.slice(0, i), { ...it, status }, ...p.slice(i + 1)];
            }
          }
          return [...p, { kind: "tool", id: nid(), name: String(d?.name ?? "tool"), status, args: d?.args, turnId: d?.turnId }];
        });
        break;

      case "chat.connection-required": {
        const required = readComposioConnectionRequired(d);
        const id = required?.turnId;
        if (!required || !id || required.sessionId !== sessionRef.current.id || !known.current.has(id) ||
          !runningTurns.current.has(id) || !eligibleConnectionTurns.current.has(id) || endedTurns.current.has(id) || shownConnectionTurns.current.has(id)) break;
        if (shownConnectionTurns.current.size >= 64) shownConnectionTurns.current.delete(shownConnectionTurns.current.values().next().value!);
        shownConnectionTurns.current.add(id);
        connectionRef.current = required;
        setConnectionRequired(required);
        break;
      }
      case "chat.filePilot.receipt": if (d && typeof d.id === "string" && typeof d.path === "string") setFilePilotReceipt({ id: d.id, path: d.path }); break;
      case "permission.request":
        if (d?.taskId || typeof d?.id !== "string" || (turn && endedTurns.current.has(turn))) break;
        permissionTurns.current.set(d.id, turn);
        setPerms((p) => { const rest = p.filter((x) => !x.revised); return rest.some((x) => x.id === d.id) ? rest : [...rest, d]; });
        break;
      case "permission.cancel":
        replies.current.delete(d.id);
        permissionTurns.current.delete(d.id);
        setPermissionDelivery((p) => { const next = { ...p }; delete next[d.id]; return next; });
        setPerms((p) => p.filter((x) => x.id !== d.id || x.revised));
        break;
      case "voice.work": busyRef.current = true; setBusy(true); break;
      case "chat.user": {
        // The sidecar echoes previews before its receipt. Buffer them against the exact pending turn.
        const owned = submission.current;
        if (!owned || owned.revision !== conversationRevision.current) break;
        if (d?.submissionId !== undefined ? d.submissionId !== owned.id : d?.text !== owned.text) break; // compatible with older sidecars
        owned.echo = { mentions: Array.isArray(d?.mentions) ? d.mentions : [], images: normalizeImages(d?.images).slice(0, MAX_IMAGES) };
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
      case "session":
        if ((d?.id ?? null) !== sessionRef.current.id) { clearConnectionRequired(); shownConnectionTurns.current.clear(); eligibleConnectionTurns.current.clear(); }
        sessionRef.current = { id: d?.id ?? null, title: d?.title ?? null };
        setSessionId(sessionRef.current.id);
        setSessionTitle(sessionRef.current.title);
        break;
      case "sidecar.disconnected":
        clearConnectionRequired();
        shownConnectionTurns.current.clear();
        eligibleConnectionTurns.current.clear();
        batcher.current?.cancel();
        stoppingRef.current = null;
        setStopping(false);
        replies.current.clear();
        permissionTurns.current.clear();
        setPermissionDelivery({});
        busyRef.current = false;
        setBusy(false);
        setPerms([]);
        questions.finish();
        plans.finish();
        runningTurns.current.clear();
        setTurns((t) => reduceTurns(t, "sidecar.disconnected", {}));
        setItems((p) => p.map((i) => {
          if (i.kind === "msg" && i.streaming) return { ...i, streaming: false };
          if (i.kind === "tool" && i.status === "run") return { ...i, status: "unreported" };
          return i;
        }));
        break;
      case "chat.done": {
        if (!turn && !d?.command) runningTurns.current.clear(); // legacy terminal event
        const moreRunning = runningTurns.current.size > 0;
        if (!moreRunning || (turn && stoppingRef.current?.turnId === turn)) {
          stoppingRef.current = null;
          setStopping(false);
        }
        if (!moreRunning) {
          busyRef.current = false;
          setBusy(false);
        }
        if (d?.command) break;
        const owns = (entryTurn?: string) => turn ? entryTurn === turn || (!entryTurn && !moreRunning) : !entryTurn || !isVoiceTurn(entryTurn);
        questions.finish(turn, !moreRunning);
        plans.finish(turn, !moreRunning);
        const closed = new Set<string>();
        for (const [id, permissionTurn] of permissionTurns.current) {
          if (owns(permissionTurn)) { closed.add(id); replies.current.delete(id); permissionTurns.current.delete(id); }
        }
        if (closed.size) setPermissionDelivery((prev) => Object.fromEntries(Object.entries(prev).filter(([id]) => !closed.has(id))));
        setPerms((p) => p.filter((permission) => !closed.has(permission.id) && !owns(permission.turnId)));
        setItems((p) => p.map((i) => {
          if (i.kind === "msg" && i.streaming && owns(i.turnId)) return { ...i, streaming: false };
          if (i.kind === "tool" && i.status === "run" && owns(i.turnId)) return { ...i, status: "unreported" };
          return i;
        }));
        break;
      }
      case "error": {
        if (d?.taskId) break;
        const error = toUiError(d);
        setItems((p) => [...p, { kind: "notice", id: nid(), turnId: turn, text: `${error.title}: ${error.message}`, error }]);
        break;
      }
    }
  }), [tp, notice, questions.finish, plans.finish, clearConnectionRequired]);

  /**
   * A message typed while a question is pending is sent as the free-text answer to the FIRST pending question when that
   * question allows free text; otherwise it is sent as a normal message. Voice mode: spoken transcripts never auto-answer
   * (they flow through addTranscript only); questions are answered by clicks or typing, which keeps behaviour predictable.
   */
  const pending = firstPending(questions.state);
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const send = useCallback((text: string, opts: { thinking?: boolean; voice?: boolean; images?: PendingImage[] } = {}) => {
    if (isRetiredDesktopCommand(text)) { notice(RETIRED_FILE_UNDO_NOTICE, "info"); return Promise.resolve(false); }
    const q = pendingRef.current;
    const pics = opts.images ?? [];
    if (q) {
      if (q.sending) return Promise.resolve(false);
      if (!q.req.allowFreeText) { notice("Use the question card to answer. Your draft was kept."); return Promise.resolve(false); }
      if (pics.length || splitAttachments(text).files.length) { notice("That question accepts text only. Remove attachments before answering; your draft was kept."); return Promise.resolve(false); }
      if (!text.trim()) return Promise.resolve(false);
      const revision = conversationRevision.current;
      return answerQuestion(q.req.id, { text: text.trim() }).then((confirmed) => {
        if (!confirmed || revision !== conversationRevision.current) return false;
        setItems((p) => [...p, { kind: "msg", id: nid(), role: "user", text, via: "text", isClarification: true, ts: Date.now() }]);
        return true;
      });
    }
    if (opts.voice && pics.length) { notice("Pictures cannot be sent in Live Voice. Turn voice off or remove them first."); return Promise.resolve(false); }
    const independent = !pics.length && !!independentRequest(text);
    if (submission.current || (busyRef.current && !independent)) return Promise.resolve(false);
    stopSpeaking();
    voiceGroup.current++;
    const builtin = isDesktopCommand(text); // /mode /clear /new: handled by the sidecar, no user bubble, no model turn
    const refs: ImageRef[] = pics.map((i) => ({ name: i.name, mime: i.mime, bytes: i.bytes, localUrl: i.previewUrl, localBlob: i.blob }));
    if (opts.voice && !builtin && (splitAttachments(text).files.length || /(^|\s)@|^\s*\//.test(text) || text.length > 10000)) {
      notice("This message needs text chat. Turn Live Voice off to send it; your draft was kept.");
      return Promise.resolve(false);
    }
    if (opts.voice && !builtin && !independent) {
      const revision = conversationRevision.current;
      if (voiceDispatch.current?.revision === revision) return Promise.resolve(false);
      const owned = { revision };
      voiceDispatch.current = owned;
      const current = () => revision === conversationRevision.current && voiceDispatch.current === owned;
      return tp.request("voice.text", { text }).then((receipt) => {
        if (!current()) return false;
        if (receipt?.ok === true) {
          // This receipt confirms only local socket queueing, not acceptance of a gateway turn.
          notice("Queued for Live Voice, but delivery is not confirmed. Your draft was kept. Wait for a reply before sending again.", "info");
        } else if (receipt?.code === "too_large") {
          notice("Live Voice did not send this message. Shorten the draft and try again.");
        } else {
          notice("Live Voice could not confirm delivery. Your draft was kept. Check for a reply before sending again.");
        }
        return false;
      }).catch(() => {
        if (current()) notice("Live Voice could not confirm delivery. Your draft was kept. Check for a reply before sending again.");
        return false;
      }).finally(() => {
        if (voiceDispatch.current === owned) voiceDispatch.current = null;
      });
    }
    setBusy(true);
    busyRef.current = true;
    const id = nid();
    const owned: TextSubmission = { id, revision: conversationRevision.current, text };
    submission.current = owned;
    const presented = splitAttachments(text);
    if (!builtin) setItems((p) => [...p, {
      kind: "msg", id, role: "user", text: presented.body, via: "text", pending: true, thinking: opts.thinking,
      ...(presented.files.length ? { attachmentNames: presented.files } : {}), ...(refs.length ? { images: refs } : {}),
    }]);
    const params: Record<string, unknown> = { text, submissionId: id };
    if (opts.thinking) params.thinking = true;
    if (pics.length) params.images = toWire(pics);
    const stillOurs = () => conversationRevision.current === owned.revision && submission.current === owned;
    return tp.request("chat.send", params).then((receipt) => {
      if (!stillOurs()) return false;
      if (receipt?.ok !== true || receipt.command?.ok === false) throw new Error("The send was not confirmed.");
      const echo = owned.echo;
      const merged = echo?.images.length ? echo.images.map((image, index) => {
        const local = refs[index];
        if (local?.localBlob) attachmentCache.seed(image.id!, local.localBlob);
        else if (local?.localUrl) return { ...image, localUrl: local.localUrl };
        if (local?.localUrl) URL.revokeObjectURL(local.localUrl);
        return image;
      }) : refs;
      const ts = Date.now();
      setItems((p) => p.map((m) => m.kind === "msg" && m.id === id ? { ...m, pending: false, ts, replayable: true,
        ...(echo?.mentions?.length ? { mentions: echo.mentions } : {}), ...(merged.length ? { images: merged } : {}) } : m));
      return true;
    }).catch((e) => {
      if (stillOurs()) {
        busyRef.current = runningTurns.current.size > 0;
        setBusy(busyRef.current);
        setItems((p) => p.filter((m) => m.id !== id));
        notice(`Could not confirm the send: ${e?.message ?? e}. Your draft was kept. Check the conversation before retrying.`);
      }
      return false;
    }).finally(() => { if (submission.current === owned) submission.current = null; });
  }, [tp, notice, answerQuestion]);

  const abort = useCallback(() => {
    if (!busyRef.current || stoppingRef.current) return;
    if (submission.current) { notice("The send is still being confirmed. Stop the reply once it starts."); return; }
    batcher.current?.flush();
    const token = { turnId: [...runningTurns.current].at(-1) };
    stoppingRef.current = token;
    setStopping(true);
    const stopped = token.turnId ? tp.request("chat.abort", token) : tp.request("chat.abort");
    void stopped.then((r) => {
      if (r?.ok !== true) throw new Error("The stop request was not confirmed.");
      // Acknowledgment is not completion. Only chat.done/disconnect owns the terminal state.
    }).catch(() => {
      if (stoppingRef.current === token) {
        stoppingRef.current = null;
        setStopping(false);
        notice("Could not confirm the stop request. The reply may still be running.");
      }
    });
  }, [tp, notice]);

  const reply = useCallback((p: Perm, decision: string) => {
    if (replies.current.has(p.id)) return;
    const token = Symbol();
    replies.current.set(p.id, token);
    setPermissionDelivery((prev) => ({ ...prev, [p.id]: "sending" }));
    const params = decision === "allow-prefix" && p.prefix ? { id: p.id, decision, prefix: p.prefix } : { id: p.id, decision };
    void tp.request("permission.reply", params).then((receipt) => {
      if (replies.current.get(p.id) !== token) return;
      if (receipt?.ok !== true) throw new Error("The decision was not confirmed.");
      permissionTurns.current.delete(p.id);
      setPerms((list) => list.filter((item) => item.id !== p.id));
      setPermissionDelivery((prev) => { const next = { ...prev }; delete next[p.id]; return next; });
    }).catch(() => {
      if (replies.current.get(p.id) === token) setPermissionDelivery((prev) => ({ ...prev, [p.id]: "uncertain" }));
    }).finally(() => { if (replies.current.get(p.id) === token) replies.current.delete(p.id); });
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

  const reset = useCallback((messages: RestoredMsg[] = [], id: string | null = null, title: string | null = null, todos: unknown = []) => {
    conversationRevision.current++;
    clearConnectionRequired();
    shownConnectionTurns.current.clear();
    eligibleConnectionTurns.current.clear();
    batcher.current?.cancel();
    submission.current = null;
    stoppingRef.current = null;
    setStopping(false);
    busyRef.current = false;
    replies.current.clear();
    permissionTurns.current.clear();
    setPermissionDelivery({});
    setItems(messages.map((m) => restoreChatMessage(m, nid())));
    setPerms([]); setFilePilotReceipt(null); resetQuestions(); resetPlans(); setOutputs({}); planNoticed.current.clear();
    setChecklist({ ...emptyChecklist(), todos: reduceTodos([], { todos }) });
    setTurns({}); known.current.clear(); endedTurns.current.clear(); runningTurns.current.clear();
    sessionRef.current = { id, title };
    setBusy(false); setSessionId(id); setSessionTitle(title);
  }, [resetQuestions, resetPlans, clearConnectionRequired]);

  resetRef.current = reset;

  /** Resend an earlier user message as a fresh turn. */
  const regenerate = useCallback((message: ChatMsg) => {
    if (busyRef.current || submission.current) { notice("Wait for the current reply before regenerating."); return; }
    if (!message.replayable || message.pending || regenerationNeedsContext(message)) {
      notice("The original context is not safe to replay automatically. Reattach any files or images and send the prompt again.");
      return;
    }
    if (pendingRef.current) { notice("Answer the pending question before regenerating."); return; }
    void send(message.text, { thinking: message.thinking });
  }, [send, notice]);

  const firstUser = items.find((i) => i.kind === "msg" && i.role === "user");
  const title = sessionTitle || (firstUser?.kind === "msg" ? firstUser.text.replace(/\s+/g, " ").slice(0, 60) : "") || "New conversation";
  return { connectionRequired, isCurrentConnection, clearConnectionRequired, items, turns, outputs, plans: plans.state, pendingPlan: plans.pending, replyPlan: plans.reply, perms, permissionDelivery, questions: questions.state, answerQuestion, pendingQuestion: pending, todos: checklist.todos, todoActivity: checklist.activity, busy, stopping, sessionId, title, send, regenerate, abort, reply, filePilotReceipt, filePilotRecovery, previewPerm, revisePerm, addTranscript, reset, notice, setBusy };
}
