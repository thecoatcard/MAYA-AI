import { useEffect, useId, useRef, useState } from "react";
import { useTransport } from "../hooks/useTransport.js";
import { checkTaskHelper, parseHelperName, recheckHelperNote, type HelperMatch } from "../lib/taskHelperPreview.js";

type Result = "idle" | "checking" | "no-match" | "unavailable" | "changed" | HelperMatch;

export function TaskHelperPreview() {
  const tp = useTransport();
  const id = useId();
  const epoch = useRef(0);
  const [name, setName] = useState("");
  const [result, setResult] = useState<Result>("idle");
  const [note, setNote] = useState<HelperMatch | null>(null);
  useEffect(() => {
    const off = tp.onEvent((event) => {
      if (event !== "workspace") return;
      epoch.current++;
      setName(""); setResult("idle"); setNote(null);
    });
    return () => { epoch.current++; off(); };
  }, [tp]);
  const target = parseHelperName(name);
  const check = async () => {
    if (!target) return;
    const token = ++epoch.current;
    const current = () => epoch.current === token;
    setResult("checking");
    try {
      const match = await checkTaskHelper(tp, target, current);
      if (current()) setResult(match === undefined ? "unavailable" : match ?? "no-match");
    } catch { if (current()) setResult("unavailable"); }
  };
  const addNote = async (choice: HelperMatch) => {
    const token = ++epoch.current;
    const current = () => epoch.current === token;
    setResult("checking");
    try {
      const fresh = await recheckHelperNote(tp, choice, current);
      if (!current()) return;
      if (!fresh) { setResult("changed"); return; }
      setNote(fresh);
      setResult(fresh);
    } catch { if (current()) setResult("unavailable"); }
  };
  const removeNote = () => { epoch.current++; setNote(null); if (result === "checking") setResult("idle"); };
  const alreadyNoted = typeof result === "object" && note?.kind === result.kind
    && note.name === result.name && note.scope === result.scope && note.sha256 === result.sha256;
  const tab = target?.kind === "agent" ? "Agents" : target?.kind === "skill" ? "Skills" : "Agents or Skills";
  return (
    <details>
      <summary>Check a named agent or skill{note ? " · Draft note added" : ""}</summary>
      <label htmlFor={id} className="small">Helper name (separate from your task)</label>
      <div className="tc-bar">
        <input id={id} className="field grow" maxLength={70} value={name} placeholder="agent:code-reviewer or skill:release-notes" aria-describedby={`${id}-help`}
          onChange={(e) => { epoch.current++; setName(e.target.value); setResult("idle"); }}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); if (result !== "checking") void check(); } }} />
        <button type="button" className="btn small" disabled={!target || result === "checking"} onClick={() => void check()}>Check helper</button>
      </div>
      <p id={`${id}-help`} className="muted small">Checks the local catalog by exact name. It never runs a helper or changes the task.</p>
      <div className="muted small" role="status">
        {result === "checking" && "Checking the current workspace…"}
        {result === "no-match" && `No eligible exact match. Review the name, scope and status in Extensions → ${tab}, or continue without a helper.`}
        {result === "changed" && "That definition changed or is no longer eligible. Check again before adding a note."}
        {result === "unavailable" && "Couldn’t verify a helper for the current workspace. Check again or continue without a helper."}
        {typeof result === "object" && <>
          <strong>{result.name}</strong> was an enabled {result.scope} {result.kind} at the time of this check.{" "}
          {result.kind === "agent" ? "It matched the exact name and declares Plan mode with local file readers only." : "It matched the exact name and is available for manual use."}{" "}
          Review it in Extensions → {tab}. No helper has been assigned or run.
        </>}
      </div>
      {typeof result === "object" && !alreadyNoted &&
        <button type="button" className="btn small" onClick={() => void addNote(result)}>{note ? "Replace draft note" : "Add draft note"}</button>}
      {note && <div className="tc-bar">
        <span className="muted small" role="status">Draft note: <strong>{note.name}</strong> ({note.scope} {note.kind}). This is not sent or run when you start the task.</span>
        <button type="button" className="btn small" onClick={removeNote}>Remove draft note</button>
      </div>}
    </details>
  );
}
