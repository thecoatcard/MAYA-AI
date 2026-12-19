import { useId } from "react";
import { MayaMark } from "./MayaMark.js";
import { ChevronRight, DocIcon, FolderIcon, ListIcon, MailIcon } from "./Icons.js";
import { EmptyState as EmptyBlock } from "../ui/index.js";
import { everydayStarterOptions } from "../lib/everydayStarters.js";

const starters = everydayStarterOptions();
type StarterId = (typeof starters)[number]["id"];

const starterIcons = { "notes-checklist": ListIcon, "weekly-brief": DocIcon, "follow-up-draft": MailIcon, "file-preview": FolderIcon };

/** First-use shortcuts fill the empty composer; they never submit a turn. */
export function EmptyState({ onPick, hasDraft, workspaceName, onManage }: { onPick: (id: StarterId) => void; hasDraft: boolean; workspaceName?: string; onManage?: () => void }) {
  const helpId = useId();
  return (
    <div className="empty">
      <div className="chat-empty">
        <MayaMark size={42} />
        <EmptyBlock title="Start a conversation" text="Message Maya or talk hands-free in this chat." />
        <p className="muted small" id={helpId}><strong>Draft only.</strong> {hasDraft ? "Your current draft is kept. Clear it to use a starter." : "Choose a starter to edit before sending."}</p>
        <ul className="suggest" aria-label="Draft starters" aria-describedby={helpId}>
          {starters.map(({ id, title }) => {
            const Icon = starterIcons[id];
            return (
            <li key={id}><button type="button" className="suggest-row" onClick={() => onPick(id)} disabled={hasDraft}><Icon size={16} /><span>{title}</span><ChevronRight size={14} /></button></li>
            );
          })}
        </ul>
        <p className="empty-ws">
          <FolderIcon size={14} /><span>Working folder: {workspaceName ?? "none"}</span>{onManage && <> <button type="button" className="link" onClick={onManage}>Manage</button></>}
        </p>
      </div>
    </div>
  );
}
