import { useMemo, useRef, useState } from "react";
import { ConfirmDialog } from "./ConfirmDialog.js";
import { userHistory } from "../lib/mentions.js";
import type { useChat } from "../hooks/useChat.js";
import type { useMode } from "../hooks/useMode.js";
import type { useJobs } from "../hooks/useJobs.js";
import type { useCheckpoints } from "../hooks/useCheckpoints.js";
import { OutputsContext } from "../hooks/useToolOutput.js";
import { nextMode } from "../lib/modes.js";
import { Composer } from "./Composer.js";
import { EmptyState } from "./EmptyState.js";
import { MessageList } from "./MessageList.js";
import { PageToolbar } from "./PageToolbar.js";
import { Button } from "../ui/index.js";
import { PlusIcon } from "./Icons.js";
import { ModeBar, usePanelAvailable } from "./ModeBar.js";
import { PermissionCard } from "./PermissionCard.js";
import { PlanCard } from "./PlanCard.js";
import { ComposioConnectCard } from "./ComposioConnectCard.js";
import { SpinnerIcon } from "./Icons.js";
import { TodoPanel } from "./TodoPanel.js";
import { revealPanel } from "../lib/workbench/bus.js";
import type { PendingImage } from "../lib/images.js";

interface Props {
  chat: ReturnType<typeof useChat>;
  mode: ReturnType<typeof useMode>;
  jobs: ReturnType<typeof useJobs>;
  checkpoints: ReturnType<typeof useCheckpoints>;
  workspaceName?: string; workspaceTrusted?: boolean; onToggleTrust?: (trusted: boolean) => void; onManage: () => void;
  onNewConversation: () => void;
  voiceOn: boolean; voiceLive: boolean; voiceTalking: boolean; onToggleVoice: () => void; muted: boolean; onToggleMute: () => void;
  onRunTask: (text: string, images?: PendingImage[]) => Promise<boolean>;
  /** The Chat view stays mounted while another activity is shown. Hidden = no list updates (streaming text keeps accumulating in the store, it is just not rendered). */
  hidden?: boolean;
}

export function ChatView({ chat, mode, jobs, checkpoints, workspaceName, workspaceTrusted, onToggleTrust, onManage, onNewConversation, voiceOn, voiceLive, voiceTalking, onToggleVoice, muted, onToggleMute, onRunTask, hidden = false }: Props) {
  const [draft, setDraft] = useState("");
  const [undoing, setUndoing] = useState(false);
  const history = useMemo(() => userHistory(chat.items.flatMap((i) => (i.kind === "msg" && i.role === "user" && i.via !== "voice" ? [i.text] : []))), [chat.items]);
  const confirmUndo = async () => {
    const req = chat.undoRequest;
    if (!req) return;
    setUndoing(true);
    try {
      const restored = await checkpoints.restore(req.id);
      chat.notice(`Restored ${restored.length} file${restored.length === 1 ? "" : "s"} to before: ${req.label}`, "info");
    } catch (e: any) { chat.notice(`Could not undo: ${e?.message ?? e}`); }
    setUndoing(false); chat.clearUndo();
  };
  // While hidden the thread renders the last visible snapshot, so streaming does not re-render a display:none list.
  const snap = useRef({ items: chat.items, turns: chat.turns, questions: chat.questions });
  if (!hidden) snap.current = { items: chat.items, turns: chat.turns, questions: chat.questions };
  const shown = snap.current;
  const empty = shown.items.length === 0;
  const plan = chat.pendingPlan;
  const planInPanel = usePanelAvailable("rightPanel", "plan");
  const interrupts = !!plan || chat.perms.length > 0 || chat.connectRequests.length > 0;
  const toolbar = (
    <ModeBar mode={mode.mode} pending={mode.pending} onSet={(m) => void mode.setMode(m)} modeSupported={!mode.unsupported}
      workspaceTrusted={workspaceTrusted} onToggleTrust={onToggleTrust}
      jobs={jobs} cps={checkpoints} busy={chat.busy} onNotice={chat.notice} />
  );
  const taintLabel = chat.taintReasons.length ? `Protected · ${chat.taintReasons.join(", ")}` : "Protected";
  return (
    <OutputsContext.Provider value={chat.outputs}>
      <section className="chat" aria-label="Chat" data-mode={mode.mode}>
        <PageToolbar title={chat.title} actions={<>{chat.tainted && <span className="mode" role="status" aria-label="Session protection status" title={taintLabel}>{taintLabel}</span>}<span className="mode" aria-label="Mode">{voiceOn ? "Voice" : "Text"}</span><Button variant="primary" size="sm" onClick={onNewConversation}><PlusIcon size={16} /> New conversation</Button></>} />
        {empty ? <EmptyState onPick={(t) => setDraft(t)} workspaceName={workspaceName} onManage={onManage} /> : <MessageList items={shown.items} turns={shown.turns} busy={chat.busy} onRegenerate={chat.regenerate} questions={shown.questions} onAnswerQuestion={chat.answerQuestion} />}
        <div className="dock">
          {interrupts && (
            <div className="dock-blocks">
              {plan && <PlanCard key={plan.req.id} entry={plan} onReply={chat.replyPlan} onOpenPanel={() => revealPanel("rightPanel", "plan")} />}
              {chat.perms.map((p) => <PermissionCard key={p.id} perm={p} onReply={chat.reply} onPreview={chat.previewPerm} onRevise={chat.revisePerm} />)}
              {chat.connectRequests.map((req) => <ComposioConnectCard key={req.id} req={req} onReply={chat.replyConnect} />)}
            </div>
          )}
          {(chat.busy || chat.queue.length > 0) && (
            <div className="queue-bar" role="status" aria-live="polite">
              <div className="queue-bar-head">
                {chat.busy && <span className="queue-status"><SpinnerIcon size={12} className="spin" /> Running</span>}
                {chat.queue.length > 0 && <span className="queue-count">{chat.queue.length} queued</span>}
              </div>
              {chat.queue.length > 0 && (
                <ul className="queue-list" aria-label="Queued requests">
                  {chat.queue.map((q, idx) => (
                    <li key={q.id} className="queue-item">
                      <span className="queue-item-text">{idx + 1}. {q.text.trim() || "Attached image"}</span>
                      <button type="button" className="queue-item-cancel" aria-label={`Cancel queued request ${idx + 1}`} onClick={() => chat.removeQueued(q.id)}>×</button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <TodoPanel todos={chat.todos} inPanel={planInPanel} />
          <Composer value={draft} onChange={setDraft} workspaceName={workspaceName} onManage={onManage}
            busy={chat.busy} waitingForAnswer={!!chat.pendingQuestion || !!plan} answering={!!chat.pendingQuestion?.req.allowFreeText} voiceOn={voiceOn} voiceConnecting={voiceOn && !voiceLive} voiceTalking={voiceTalking} onToggleVoice={onToggleVoice} muted={muted} onToggleMute={onToggleMute}
            history={history} toolbar={toolbar} onCycleMode={mode.unsupported ? undefined : () => void mode.setMode(nextMode(mode.mode))}
            imagesBlocked={voiceLive ? "Pictures are not sent in voice mode. Turn voice off to attach one." : null}
            onSend={(text, thinking, images) => chat.send(text, { thinking, voice: voiceLive, images })} onRunTask={onRunTask} onAbort={chat.abort} onNotice={chat.notice} />
        </div>
        {chat.undoRequest && (
          <ConfirmDialog title="Undo the last agent turn?" confirmLabel="Restore files" busy={undoing} onConfirm={() => void confirmUndo()} onCancel={chat.clearUndo}>
            <p>Restore {chat.undoRequest.files} file{chat.undoRequest.files === 1 ? "" : "s"} to how they were before: <b>{chat.undoRequest.label || "the last turn"}</b>.</p>
            {chat.undoRequest.paths.length > 0 && (
              <ul className="undo-paths">{chat.undoRequest.paths.slice(0, 8).map((x) => <li key={x} className="mono small">{x}</li>)}{chat.undoRequest.paths.length > 8 && <li className="muted small">and {chat.undoRequest.paths.length - 8} more</li>}</ul>
            )}
          </ConfirmDialog>
        )}
      </section>
    </OutputsContext.Provider>
  );
}
