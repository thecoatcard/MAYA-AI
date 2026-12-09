import { CloseIcon, AlertIcon } from "./Icons.js";
import { MentionIcon } from "./MentionIcon.js";
import { extractMentions, removeMention, type Edit, type MentionToken } from "../lib/mentions.js";
import { formatSize } from "../lib/format.js";
import type { MentionMeta } from "../lib/types.js";
import { openPreview } from "../lib/workbench/bus.js";

export function SlashIcon({ size = 16 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M16 4 8 20" /></svg>;
}

const baseName = (p: string) => { const t = p.replace(/\/$/, ""); return p.endsWith("/") ? `${t.slice(t.lastIndexOf("/") + 1)}/` : t.slice(t.lastIndexOf("/") + 1); };

/** Chips above the input mirroring the completed `@` tokens in the text; the x removes the token from the text. */
export function ComposeChips({ value, onEdit, activeStart = -1 }: { value: string; onEdit: (e: Edit) => void; /** Offset of the token being typed (popup open): not a chip yet. */ activeStart?: number }) {
  const tokens = extractMentions(value).filter((t) => t.start !== activeStart);
  if (!tokens.length) return null;
  return (
    <ul className="mention-chips" aria-label="Mentions in this message">
      {tokens.map((t: MentionToken) => (
        <li key={`${t.start}:${t.raw}`} className={`mchip kind-${t.kind}`} title={t.path}>
          <MentionIcon kind={t.kind} name={t.path} size={13} />
          <span className="mchip-name">{baseName(t.path)}</span>
          {t.lines && <span className="mchip-meta">{t.lines}</span>}
          <button type="button" className="mchip-x" aria-label={`Remove ${t.path}`} onClick={() => onEdit(removeMention(value, t))}><CloseIcon size={11} /></button>
        </li>
      ))}
    </ul>
  );
}

/** What the backend did with each mention of a sent message: attached (size, lines) or refused / missing / skipped with the reason. */
export function SentChips({ mentions }: { mentions: MentionMeta[] }) {
  // A click shows the file in the right panel's Preview tab (text, Markdown, image); the Open button there starts the desktop app.
  const open = (m: MentionMeta) => { if (m.kind === "file" && m.status === "attached") openPreview(m.path); };
  if (!mentions.length) return null;
  return (
    <ul className="msg-mentions" aria-label="Attached mentions">
      {mentions.map((m, i) => {
        const bad = m.status !== "attached";
        const clickable = m.kind === "file" && !bad;
        const range = m.range ? `L${m.range.start}${m.range.end !== m.range.start ? `-${m.range.end}` : ""}` : "";
        const body = (
          <>
            {bad ? <AlertIcon size={13} /> : <MentionIcon kind={m.kind} name={m.path} size={13} />}
            <span className="mchip-name">{baseName(m.path)}</span>
            {range && <span className="mchip-meta">{range}</span>}
            {!bad && m.kind === "file" && <span className="mchip-meta">{formatSize(m.bytes)}{m.truncated ? ", truncated" : ""}</span>}
            {bad && <span className="mchip-meta">{m.status}{m.reason ? `: ${m.reason}` : ""}</span>}
          </>
        );
        const title = `${m.path}${m.reason ? `\n${m.reason}` : ""}${clickable ? "\nClick to preview" : ""}`;
        return (
          <li key={`${m.path}:${i}`} className={`mchip sent${bad ? " bad" : ""}`}>
            {clickable ? <button type="button" className="mchip-btn" title={title} onClick={() => open(m)}>{body}</button> : <span className="mchip-btn static" title={title}>{body}</span>}
          </li>
        );
      })}
    </ul>
  );
}
