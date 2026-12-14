import { useId } from "react";
import { ChevronRight } from "./Icons.js";
import { EmptyState as EmptyBlock } from "../ui/index.js";
import { everydayStarterOptions } from "../lib/everydayStarters.js";

const starters = everydayStarterOptions();
type StarterId = (typeof starters)[number]["id"];

/** First-use shortcuts fill the empty composer; they never submit a turn. */
export function EmptyState({ onPick, hasDraft, workspaceName, onManage }: { onPick: (id: StarterId) => void; hasDraft: boolean; workspaceName?: string; onManage?: () => void }) {
  const helpId = useId();
  return (
    <div className="empty">
      <div className="chat-empty">
        <EmptyBlock title="Start a conversation" text="Type a message, or use the microphone to talk. Typed and spoken turns stay in this one thread." />
        <p className="muted small" id={helpId}><strong>Draft only.</strong> {hasDraft ? "Your current draft is kept. Clear it to use a starter." : "Fill the message box, then edit it or send it yourself."}</p>
        <ul className="suggest" aria-label="Draft starters" aria-describedby={helpId}>
          {starters.map(({ id, title }) => (
            <li key={id}><button type="button" className="suggest-row" onClick={() => onPick(id)} disabled={hasDraft}><span>{title}</span><ChevronRight size={14} /></button></li>
          ))}
        </ul>
        <p className="empty-ws">
          Working folder: {workspaceName ?? "none"}. Files and task outputs go here.{onManage && <> <button type="button" className="link" onClick={onManage}>Manage</button></>}
        </p>
      </div>
    </div>
  );
}
