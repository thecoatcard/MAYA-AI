import { useEffect, useId, useRef, useState } from "react";
import type { ToolOutput } from "../hooks/useToolOutput.js";
import { ChevronRight } from "./Icons.js";
import { useCollapse } from "../hooks/useMotion.js";

/** Live terminal output for a shell step: monospace, follows the end while you are at the bottom, collapsible. */
export function TerminalOutput({ output, running }: { output: ToolOutput; running: boolean }) {
  const [open, setOpen] = useState(running);
  const touched = useRef(false);
  const id = useId();
  const box = useCollapse<HTMLDivElement>(open);
  const pre = useRef<HTMLPreElement>(null);
  const stick = useRef(true);

  // Collapse by default once the command finished, unless the user has opened/closed it themselves.
  useEffect(() => { if (!running && !touched.current) setOpen(false); }, [running]);
  useEffect(() => {
    const el = pre.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [output.text, open, box.mounted]);

  const lines = output.text.split("\n").length;
  return (
    <div className={`term${output.hasErr ? " has-err" : ""}`}>
      <button type="button" className="term-head" aria-expanded={open} aria-controls={id} onClick={() => { touched.current = true; setOpen((o) => !o); }}>
        <ChevronRight size={14} className="term-chev" />
        <span>{running ? "Live output" : "Output"}</span>
        <span className="term-meta">{lines} line{lines === 1 ? "" : "s"}{output.truncated ? " · earlier output trimmed" : ""}</span>
      </button>
      {box.mounted && (
        <div ref={box.ref} id={id}>
          <pre ref={pre} className="term-body mono" tabIndex={0} role="log" aria-label="Command output" aria-live="off"
            onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24; }}>
            {output.text}
          </pre>
        </div>
      )}
    </div>
  );
}
