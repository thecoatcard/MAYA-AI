import { useMemo, useState } from "react";
import { feed, useFeed } from "../../lib/workbench/feed.js";
import { filterLog, logOwners, type LogEntry } from "../../lib/workbench/outputLog.js";
import { StepRow } from "../../components/StepRow.js";
import { TrashIcon } from "../../components/Icons.js";
import { useApp } from "../appContext.js";

import { BottomEmpty } from "./BottomEmpty.js";

/** A compact log of every step the assistant took, across chat turns and tasks. Filter by turn or task. */
export function OutputPanel() {
  const log = useFeed((s) => s.log);
  const { taskStore } = useApp();
  const [filter, setFilter] = useState("all");
  const owners = useMemo(() => logOwners(log), [log]);
  const titles = useMemo(() => new Map(taskStore.tasks.map((t) => [t.id, t.title])), [taskStore.tasks]);
  const label = (o: { id: string; source: "chat" | "task" }, i: number) => (o.source === "task" ? `Task: ${(titles.get(o.id) ?? o.id).slice(0, 40)}` : `Turn ${owners.filter((x) => x.source === "chat").findIndex((x) => x.id === o.id) + 1 || i + 1}`);
  const valid = filter === "all" || filter === "chat" || filter === "task" || owners.some((o) => `${o.source}:${o.id}` === filter);
  const entries = filterLog(log, valid ? filter : "all");
  // group consecutive entries of one owner under a small heading
  const groups: { key: string; owner: string; source: "chat" | "task"; items: LogEntry[] }[] = [];
  for (const e of entries) {
    const last = groups[groups.length - 1];
    if (last && last.owner === e.owner && last.source === e.source) last.items.push(e);
    else groups.push({ key: `${e.source}:${e.owner}:${groups.length}`, owner: e.owner, source: e.source, items: [e] });
  }
  return (
    <div className="pn" data-testid="output-panel">
      <div className="pn-toolbar" role="toolbar" aria-label="Output actions">
        <label className="pn-sel-label">Show
          <select className="pn-select" value={valid ? filter : "all"} onChange={(e) => setFilter(e.target.value)} aria-label="Filter steps by turn or task">
            <option value="all">All steps</option>
            <option value="chat">Chat turns</option>
            <option value="task">Tasks</option>
            {owners.map((o, i) => <option key={`${o.source}:${o.id}`} value={`${o.source}:${o.id}`}>{label(o, i)} ({o.count})</option>)}
          </select>
        </label>
        <span className="grow" />
        <span className="bottom-badge">{entries.length} step{entries.length === 1 ? "" : "s"}</span>
        <button type="button" className="icon-btn small" aria-label="Clear the step log" title="Clear" disabled={!log.entries.length} onClick={() => feed.clearLog()}><TrashIcon size={14} /></button>
      </div>
      <div className="pn-scroll">
        {groups.length === 0
          ? <BottomEmpty title={log.entries.length ? "No matching steps" : "No steps yet"} description={log.entries.length ? "Choose a different filter to see more steps." : "Tool calls from chat and tasks appear here as they happen."} />
          : groups.map((g) => {
            const o = owners.find((x) => x.id === g.owner && x.source === g.source);
            return (
              <section key={g.key} className="ol-group" aria-label={o ? label(o, 0) : g.owner}>
                <h4 className="ol-head">{o ? label(o, 0) : g.owner}{o?.failed ? <span className="ol-fail"> · {o.failed} failed</span> : null}</h4>
                <ul className="steps ol-steps">{g.items.map((e) => <StepRow key={e.key} step={e.step} turnId={e.source === "chat" ? e.owner : undefined} compact />)}</ul>
              </section>
            );
          })}
      </div>
    </div>
  );
}
