import { ChevronRight } from "./Icons.js";
import { EmptyState as EmptyBlock } from "../ui/index.js";

export const SUGGESTIONS = ["Make a 10-page PDF", "Research and summarise", "Write notes in Notion", "Check my mail"];

/** First-use state of a conversation: what this is, four things to try (each fills the message box), and the working folder once. No motion. */
export function EmptyState({ onPick, workspaceName, onManage }: { onPick: (text: string) => void; workspaceName?: string; onManage?: () => void }) {
  return (
    <div className="empty">
      <div className="chat-empty">
        <EmptyBlock title="Start a conversation" text="Type a message, or use the microphone to talk. Typed and spoken turns stay in this one thread." />
        <ul className="suggest" aria-label="Suggestions">
          {SUGGESTIONS.map((s) => (
            <li key={s}><button type="button" className="suggest-row" onClick={() => onPick(s)}><span>{s}</span><ChevronRight size={14} /></button></li>
          ))}
        </ul>
        <p className="empty-ws">
          Working folder: {workspaceName ?? "none"}. Files and task outputs go here.{onManage && <> <button type="button" className="link" onClick={onManage}>Manage</button></>}
        </p>
      </div>
    </div>
  );
}
