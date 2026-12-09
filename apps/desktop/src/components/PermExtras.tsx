import { useState } from "react";
import { showArgs } from "../lib/format.js";

export const NOTE_MAX = 4000;
const ARGS_CLAMP_CHARS = 700;
const ARGS_CLAMP_LINES = 12;

/** Approval text supplied by the tool (e.g. create_agent listing what it will grant). Plain text, line breaks kept, capped, scrollable. */
export function PermNote({ note }: { note?: unknown }) {
  if (typeof note !== "string" || !note.trim()) return null;
  const text = note.length > NOTE_MAX ? `${note.slice(0, NOTE_MAX)}\n... (${note.length - NOTE_MAX} more characters not shown)` : note;
  return <div className="perm-note" role="region" aria-label="What this approval grants" tabIndex={0}>{text}</div>;
}

/** Tool arguments, verbatim. Long values (instructions, prompts) start clamped with a Show more toggle instead of being clipped. */
export function PermArgs({ args }: { args: unknown }) {
  const [open, setOpen] = useState(false);
  const text = showArgs(args);
  const long = text.length > ARGS_CLAMP_CHARS || text.split("\n").length > ARGS_CLAMP_LINES;
  return (
    <>
      <pre className={long && !open ? "perm-args clamp" : "perm-args"}>{text}</pre>
      {long && <button type="button" className="linkish perm-more" aria-expanded={open} onClick={() => setOpen((o) => !o)}>{open ? "Show less" : "Show all"}</button>}
    </>
  );
}
