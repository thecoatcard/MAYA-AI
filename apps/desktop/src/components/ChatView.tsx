import { useMemo, useRef, useState } from "react";
import { useWorkbench } from "../workbench/useWorkbench.js";
import { userHistory } from "../lib/mentions.js";
import { chooseEverydayStarter } from "../lib/everydayStarters.js";
import type { useChat } from "../hooks/useChat.js";
import type { useMode } from "../hooks/useMode.js";
import type { useJobs } from "../hooks/useJobs.js";
import { OutputsContext } from "../hooks/useToolOutput.js";
import { useTransport } from "../hooks/useTransport.js";
import { ComposioConnectCard } from "./ComposioConnectCard.js";
import { Composer } from "./Composer.js";
import { EmptyState } from "./EmptyState.js";
import { MessageList } from "./MessageList.js";
import { PageToolbar } from "./PageToolbar.js";
import { Button } from "../ui/index.js";
import { PlusIcon } from "./Icons.js";
import { ModeBar, usePanelAvailable } from "./ModeBar.js";
import { PermissionCard } from "./PermissionCard.js";
import { filePilotRecoveryMessage } from "../lib/filePilotRecovery.js";
import { PlanCard } from "./PlanCard.js";
import { TodoPanel } from "./TodoPanel.js";
import { revealPanel } from "../lib/workbench/bus.js";
import type { PendingImage } from "../lib/images.js";

interface Props {
  chat: ReturnType<typeof useChat>;
  mode: ReturnType<typeof useMode>;
  jobs: ReturnType<typeof useJobs>;
  workspaceName?: string; onManage: () => void;
  onNewConversation: () => void;
  voiceOn: boolean; voiceLive: boolean; voiceMicActive: boolean; voiceStatus: string; voiceCaption?: { text: string; role: "user" | "model" } | null; onToggleVoice: () => void; muted: boolean; onToggleMute: () => void;
  onRunTask: (text: string, images?: PendingImage[]) => Promise<boolean>;
  /** The Chat view stays mounted while another activity is shown. Hidden = no list updates (streaming text keeps accumulating in the store, it is just not rendered). */
  hidden?: boolean;
}

export function ChatView({ chat, mode, jobs, workspaceName, onManage, onNewConversation, voiceOn, voiceLive, voiceMicActive, voiceStatus, voiceCaption, onToggleVoice, muted, onToggleMute, onRunTask, hidden = false }: Props) {
  const { draftScope, conversationSwitching, conversationNavigationError, sideBarShown } = useWorkbench();
  const tp = useTransport();
  const needsConnection = !hidden && !conversationSwitching ? chat.connectionRequired : null;
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draft = drafts[draftScope] ?? "";
  const setDraft = (value: string) => setDrafts(current => ({ ...current, [draftScope]: value }));
  const composerDock = useRef<HTMLDivElement>(null);
  const pickStarter = (id: string) => {
    if (draft.length > 0) return;
    const choice = chooseEverydayStarter(id, draft);
    if (choice.status === "filled") setDraft(choice.draft);
    composerDock.current?.querySelector<HTMLTextAreaElement>(".composer textarea")?.focus();
  };
  const history = useMemo(() => userHistory(chat.items.flatMap((i) => (i.kind === "msg" && i.role === "user" && i.via !== "voice" && !i.pending ? [i.text] : []))), [chat.items]);
  // While hidden the thread renders the last visible snapshot, so streaming does not re-render a display:none list.
  const snap = useRef({ items: chat.items, turns: chat.turns, questions: chat.questions });
  if (!hidden) snap.current = { items: chat.items, turns: chat.turns, questions: chat.questions };
  const shown = snap.current;
  const empty = shown.items.length === 0 && shown.questions.entries.length === 0;
  const plan = chat.pendingPlan;
  const planInPanel = usePanelAvailable("rightPanel", "plan");
  const interrupts = !!plan || chat.perms.length > 0;
  const recovery = chat.filePilotRecovery && filePilotRecoveryMessage(chat.filePilotRecovery);
  const toolbar = (
    <ModeBar mode={mode.mode} pending={mode.pending} onSet={(m) => void mode.setMode(m)} modeSupported={!mode.unsupported}
      jobs={jobs} />
  );
  return (
    <OutputsContext.Provider value={chat.outputs}>
      <section className="chat" aria-label="Chat" data-mode={mode.mode}>
        <PageToolbar title={chat.title} actions={<>
          {voiceOn && <span className="mode live-indicator" role="status" data-muted={muted}>
            {voiceLive ? muted ? "Muted" : "Live voice" : "Connecting"}
          </span>}
          <Button variant="ghost" size="sm" className="chat-new" aria-label="New conversation" title="New conversation" iconLeading={<PlusIcon size={16} />} onClick={onNewConversation}>New conversation</Button>
        </>} />
        {empty ? <EmptyState onPick={pickStarter} hasDraft={draft.length > 0} workspaceName={workspaceName} onManage={onManage} /> : <MessageList items={shown.items} turns={shown.turns} busy={chat.busy} onRegenerate={conversationSwitching ? undefined : chat.regenerate} questions={shown.questions} onAnswerQuestion={chat.answerQuestion}
          planWaiting={!!plan} planTurnId={plan?.req.turnId} permissionWaiting={chat.perms.some((permission) => !permission.revised)} />}
        <div className="dock" ref={composerDock}>
          {needsConnection && <ComposioConnectCard key={JSON.stringify([draftScope, needsConnection.sessionId, needsConnection.turnId, needsConnection.toolkit])} request={needsConnection} tp={tp} isCurrent={chat.isCurrentConnection} onDismiss={chat.clearConnectionRequired} onContinue={() => {
            chat.clearConnectionRequired();
            composerDock.current?.querySelector<HTMLTextAreaElement>(".composer textarea")?.focus();
          }} />}
          {conversationNavigationError && !sideBarShown && <p role="alert" className="hint">{conversationNavigationError}</p>}
          {recovery && <div className="dock-blocks" role="status" aria-live="polite">
            <div className="int">
              <strong>{recovery.title}</strong>
              <p>{recovery.message}</p>
            </div>
          </div>}
          {interrupts && (
            <div className="dock-blocks approval-dock" role="region" aria-label="Pending decisions" tabIndex={0}>
              {plan && <PlanCard key={plan.req.id} entry={plan} onReply={chat.replyPlan} onOpenPanel={() => revealPanel("rightPanel", "plan")} />}
              {chat.perms.map((p) => {
                const delivery = chat.permissionDelivery?.[p.id];
                return <div key={p.id} aria-busy={delivery === "sending" || undefined}>
                  <fieldset disabled={delivery === "sending"} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
                    <PermissionCard perm={p} onReply={chat.reply} onPreview={chat.previewPerm} onRevise={chat.revisePerm} />
                  </fieldset>
                  {delivery === "sending" && <p role="status" className="hint">Waiting for confirmation of your decision…</p>}
                  {delivery === "uncertain" && <p role="alert" className="hint">Could not confirm your decision. It was not retried; check the result before choosing again.</p>}
                </div>;
              })}
            </div>
          )}
          {chat.filePilotReceipt && <div className="dock-blocks">
            <span>Edited {chat.filePilotReceipt.path}</span>
          </div>}
          {voiceLive && voiceCaption && <div className="dock-blocks" aria-label="Live caption, not yet final">
            <p className="hint"><strong>{voiceCaption.role === "user" ? "You, live: " : "Assistant, live: "}</strong>{voiceCaption.text}</p>
          </div>}
          <TodoPanel todos={chat.todos} inPanel={planInPanel} activity={chat.todoActivity} />
          <Composer draftScope={draftScope} submissionBlocked={conversationSwitching} value={draft} onChange={setDraft} workspaceName={workspaceName} onManage={onManage}
            busy={chat.busy} waitingForAnswer={!!chat.pendingQuestion || !!plan} answering={!!chat.pendingQuestion?.req.allowFreeText} voiceOn={voiceOn} voiceLive={voiceLive} voiceMicActive={voiceMicActive} voiceStatus={voiceStatus} onToggleVoice={onToggleVoice} muted={muted} onToggleMute={onToggleMute}
            history={history} toolbar={toolbar} stopping={chat.stopping}
            imagesBlocked={voiceLive ? "Pictures are not sent in voice mode. Turn voice off to attach one." : null}
            onSend={(text, thinking, images) => chat.send(text, { thinking, voice: voiceLive, images })} onRunTask={onRunTask} onAbort={chat.abort} onNotice={chat.notice} />
        </div>
      </section>
    </OutputsContext.Provider>
  );
}
