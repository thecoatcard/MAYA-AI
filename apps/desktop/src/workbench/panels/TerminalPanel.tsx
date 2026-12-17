import { ProgressGlyph } from "../../components/ProgressGlyph.js";
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { feed, useFeed } from "../../lib/workbench/feed.js";
import { selectTerminalView, useTerminalView } from "../../lib/workbench/bus.js";
import { commandAsText, followOutput, isAtBottom, runningCommands, searchLines, splitMatches, type TermCommand } from "../../lib/workbench/terminal.js";
import { notify } from "../../lib/workbench/notify.js";
import { copyText } from "../../lib/clipboard.js";
import { fmtDuration } from "../../lib/format.js";
import { useNow } from "../../hooks/useNow.js";
import { useProjectInfo } from "../../hooks/useProjectInfo.js";
import { ArrowDownIcon, CheckCircleIcon, ChevronRight, CopyIcon, SearchIcon, TrashIcon, XCircleIcon } from "../../components/Icons.js";
import { Button } from "../../ui/index.js";
import "./interactiveTerminal.css";

import { BottomEmpty } from "./BottomEmpty.js";

const InteractiveTerminal = lazy(() => import("./InteractiveTerminal.js"));

export function TerminalPanel() {
  const view = useTerminalView();
  const api = window.coatcard?.terminal;
  if (!api) return <AssistantOutput />;
  return (
    <div className="terminal-views">
      <div className="terminal-view-switch" role="group" aria-label="Terminal view">
        <Button size="sm" variant="ghost" aria-pressed={view === "shells"} onClick={() => selectTerminalView("shells")} title="Open and manage your own shell sessions">Interactive terminals</Button>
        <Button size="sm" variant="ghost" aria-pressed={view === "output"} onClick={() => selectTerminalView("output")} title="Read command output from Maya chat and tasks">Maya output</Button>
      </div>
      {view === "output" ? <AssistantOutput /> : (
        <Suspense fallback={<p className="pn-empty" role="status">Loading terminal…</p>}>
          <InteractiveTerminal api={api} />
        </Suspense>
      )}
    </div>
  );
}

function Lines({ text, query }: { text: string; query: string }) {
  if (!query.trim()) return <>{text}</>;
  return <>{text.split("\n").map((line, i, all) => (
    <span key={i}>{splitMatches(line, query).map((p, k) => (p.hit ? <mark key={k} className="pn-hit">{p.text}</mark> : p.text))}{i < all.length - 1 ? "\n" : ""}</span>
  ))}</>;
}

const STATUS_LABEL = { running: "running", done: "done", error: "failed", unreported: "outcome not reported" } as const;

function Command({ c, now, closed, onToggle, query }: { c: TermCommand; now: number; closed: boolean; onToggle: () => void; query: string }) {
  const elapsed = fmtDuration((c.endedAt ?? now) - c.startedAt);
  const lines = c.text ? c.text.replace(/\n$/, "").split("\n").length : 0;
  const copy = async () => { notify.push({ text: (await copyText(commandAsText(c))) ? "Output copied." : "Could not copy the output.", tone: "ok", key: "copy-output" }); };
  const name = c.command || "command";
  return (
    <section className={`pn-cmd ${c.status}${c.hasErr ? " has-err" : ""}`} data-cmd={c.id} data-status={c.status} aria-label={`Command ${name}, ${STATUS_LABEL[c.status]}`}>
      <header className="pn-cmd-head">
        <button type="button" className="pn-cmd-toggle" aria-expanded={!closed} onClick={onToggle} title={closed ? "Show output" : "Hide output"}>
          <ChevronRight size={14} className="pn-chev" />
          <span className={`pn-status ${c.status}`} role="img" aria-label={STATUS_LABEL[c.status]}>
            {c.status === "running" ? <ProgressGlyph /> : c.status === "error" ? <XCircleIcon size={14} /> : c.status === "done" ? <CheckCircleIcon size={14} /> : <span aria-hidden="true">?</span>}
          </span>
          <code className="pn-cmd-text mono" title={c.command}><span className="pn-prompt" aria-hidden="true">$</span> {c.command || "(command)"}</code>
        </button>
        <span className="pn-cmd-meta">{c.taskId ? "task · " : ""}{STATUS_LABEL[c.status]} · {elapsed}{lines ? ` · ${lines} line${lines === 1 ? "" : "s"}` : ""}</span>
        <button type="button" className="icon-btn small" aria-label={`Copy output of ${name}`} title="Copy output" onClick={() => void copy()}><CopyIcon size={14} /></button>
      </header>
      {!closed && (
        <pre className="pn-out mono" role="log" aria-label={`Output of ${name}`} aria-live="off" tabIndex={0}>
          {c.truncated && <span className="pn-trim">… earlier output trimmed</span>}
          {c.text ? <Lines text={c.text} query={query} /> : <span className="pn-dim">{c.status === "running" ? "Waiting for output…" : "No output."}</span>}
        </pre>
      )}
    </section>
  );
}

/** Live output of the shell commands the assistant runs (chat and tasks), newest at the bottom. */
function AssistantOutput() {
  const term = useFeed((s) => s.term);
  const info = useProjectInfo();
  const [closed, setClosed] = useState<Record<string, boolean>>({});
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [cur, setCur] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const stick = useRef(true);
  const [atEnd, setAtEnd] = useState(true);
  const running = runningCommands(term);
  const now = useNow(running > 0);
  const sig = `${term.items.length}:${term.items.reduce((n, c) => n + c.text.length, 0)}`;

  // Stay on the newest output unless the user scrolled up.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const r = followOutput(stick.current, el.scrollHeight, el.clientHeight);
    if (r.scrollTo !== null) el.scrollTop = r.scrollTo;
  }, [sig, closed]);

  const hits = useMemo(() => term.items.reduce((n, c) => n + searchLines(c.text, query).hits, 0), [term, query]);
  // Mark the current match and bring it into view.
  useEffect(() => {
    const marks = root.current?.querySelectorAll<HTMLElement>("mark.pn-hit");
    if (!marks?.length) return;
    const i = Math.min(cur, marks.length - 1);
    marks.forEach((m, k) => m.classList.toggle("cur", k === i));
    if (query.trim()) { stick.current = false; marks[i]?.scrollIntoView({ block: "nearest" }); }
  }, [cur, query, sig, closed]);

  const openSearch = () => { setSearching(true); requestAnimationFrame(() => { input.current?.focus(); input.current?.select(); }); };
  const closeSearch = () => { setSearching(false); setQuery(""); setCur(0); };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "f") { e.preventDefault(); e.stopPropagation(); openSearch(); }
  };
  const step = (d: number) => { if (hits > 0) setCur((c) => (c + d + hits) % hits); };

  const copyAll = async () => {
    const text = term.items.map(commandAsText).join("\n\n");
    notify.push({ text: (await copyText(text)) ? "All terminal output copied." : "Could not copy the output.", tone: "ok", key: "copy-output" });
  };
  const jump = () => { const el = scroller.current; if (el) { stick.current = true; el.scrollTop = el.scrollHeight; setAtEnd(true); } };
  const place = [info?.shell, info?.cwd].filter(Boolean).join("  ·  ");

  return (
    <div ref={root} tabIndex={-1} className="pn pn-term" onKeyDown={onKeyDown} data-testid="terminal-panel">
      <div className="pn-toolbar" role="toolbar" aria-label="Terminal actions">
        <span className="bottom-status"><strong>Maya command log</strong>{running > 0 && <span className="bottom-badge" data-tone="accent">{running} running</span>}</span>
        {place && <span className="pn-place mono bottom-path" title={place}>{place}</span>}
        {searching && (
          <span className="pn-search" role="search">
            <SearchIcon size={14} />
            <input ref={input} type="search" value={query} placeholder="Find in output" aria-label="Find in output"
              onChange={(e) => { setQuery(e.target.value); setCur(0); }}
              onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); closeSearch(); root.current?.focus(); } else if (e.key === "Enter") { e.preventDefault(); step(e.shiftKey ? -1 : 1); } }} />
            <span className="pn-count" aria-live="polite">{query.trim() ? (hits ? `${Math.min(cur + 1, hits)}/${hits}` : "No matches") : ""}</span>
            <button type="button" className="icon-btn small" aria-label="Close search" onClick={closeSearch}>×</button>
          </span>
        )}
        <span className="grow" />
        <button type="button" className="icon-btn small" aria-label="Find in output (Ctrl+F)" title="Find in output (Ctrl+F)" aria-pressed={searching} onClick={() => (searching ? closeSearch() : openSearch())}><SearchIcon size={14} /></button>
        <button type="button" className="icon-btn small" aria-label="Copy all output" title="Copy all output" disabled={!term.items.length} onClick={() => void copyAll()}><CopyIcon size={14} /></button>
        <button type="button" className="icon-btn small" aria-label="Clear finished commands" title="Clear finished commands" disabled={!term.items.some((c) => c.status !== "running")} onClick={() => feed.clearTerminal()}><TrashIcon size={14} /></button>
      </div>
      <div ref={scroller} className="pn-scroll pn-term-list" tabIndex={-1} onScroll={(e) => { const el = e.currentTarget; const at = isAtBottom(el.scrollHeight, el.scrollTop, el.clientHeight); stick.current = at; setAtEnd((p) => (p === at ? p : at)); }}>
        {term.items.length === 0
          ? <BottomEmpty title="No command output yet" description="When Maya runs a shell command in chat or a task, its output streams here. Use Interactive terminals for your own shell sessions." />
          : term.items.map((c) => <Command key={c.id} c={c} now={now} closed={!!closed[c.id]} query={query} onToggle={() => setClosed((m) => ({ ...m, [c.id]: !m[c.id] }))} />)}
      </div>
      {!atEnd && term.items.length > 0 && <button type="button" className="pn-jump" onClick={jump} aria-label="Jump to the latest output"><ArrowDownIcon size={14} /> Latest</button>}
    </div>
  );
}
