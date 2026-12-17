import { useState } from "react";
import { feed, useFeed } from "../../lib/workbench/feed.js";
import { problemCounts, visibleProblems, type Problem, type ProblemFilter } from "../../lib/workbench/problems.js";
import { scrollToChatTarget } from "../../lib/workbench/bus.js";
import { intents } from "../../lib/sidebar/intents.js";
import { revealPanel } from "../../lib/workbench/bus.js";
import { timeAgo } from "../../lib/format.js";
import { AlertIcon, CloseIcon, TrashIcon, XCircleIcon } from "../../components/Icons.js";
import type { PanelBadge } from "../registry.js";
import { useWorkbench } from "../useWorkbench.js";

import { BottomEmpty } from "./BottomEmpty.js";

export function useProblemsBadge(): PanelBadge | null {
  const c = problemCounts(useFeed((s) => s.problems));
  if (!c.total) return null;
  return c.errors ? { count: c.errors, tone: "bad", label: `${c.errors} error${c.errors === 1 ? "" : "s"}` } : { count: c.warnings, tone: "warn", label: `${c.warnings} warning${c.warnings === 1 ? "" : "s"}` };
}

const FILTERS: { id: ProblemFilter; label: string }[] = [{ id: "all", label: "All" }, { id: "error", label: "Errors" }, { id: "warning", label: "Warnings" }];
const SOURCE: Record<Problem["source"], string> = { tool: "Tool", permission: "Permission", notice: "Notice", error: "Error", mcp: "MCP", task: "Task" };

/** Errors and warnings from tools, permissions, chat notices, MCP servers and tasks. Click one to jump to where it happened. */
export function ProblemsPanel() {
  const problems = useFeed((s) => s.problems);
  const wb = useWorkbench();
  const [filter, setFilter] = useState<ProblemFilter>("all");
  const counts = problemCounts(problems);
  const list = visibleProblems(problems, filter);

  const jump = (p: Problem) => {
    const t = p.target;
    if (!t) return;
    if (t.kind === "chat") { wb.navigate("chat"); scrollToChatTarget(t); }
    else if (t.kind === "task") { intents.selectTask(t.id); wb.navigate("tasks"); revealPanel("rightPanel", "task"); }
    else { intents.setExtTab("mcp"); wb.navigate("extensions"); }
  };

  return (
    <div className="pn" data-testid="problems-panel">
      <div className="pn-toolbar" role="toolbar" aria-label="Problems actions">
        <span className="pn-filters" role="group" aria-label="Filter problems">
          {FILTERS.map((f) => (
            <button key={f.id} type="button" className={`pn-chip${filter === f.id ? " on" : ""}`} aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
              {f.label} <span className="bottom-filter-count">{f.id === "all" ? counts.total : f.id === "error" ? counts.errors : counts.warnings}</span>
            </button>
          ))}
        </span>
        <span className="grow" />
        <button type="button" className="icon-btn small" aria-label="Clear all problems" title="Clear all" disabled={!counts.total} onClick={() => feed.problem({ type: "clear" })}><TrashIcon size={14} /></button>
      </div>
      <div className="pn-scroll">
        {list.length === 0
          ? <BottomEmpty title={counts.total ? "No matching problems" : "No problems reported"} description={counts.total ? "Select All to see problems outside this filter." : "Errors, warnings and denied permissions from Maya, tasks and MCP appear here."} />
          : (
            <ul className="pb-list" aria-label="Problems">
              {list.map((p) => (
                <li key={p.key} className={`pb-row ${p.severity}`} data-problem={p.key}>
                  <button type="button" className="pb-main" onClick={() => jump(p)} disabled={!p.target} title={p.target ? "Go to the source" : undefined}>
                    <span className={`pb-ic ${p.severity}`} role="img" aria-label={p.severity}>{p.severity === "error" ? <XCircleIcon size={16} /> : <AlertIcon size={16} />}</span>
                    <span className="pb-text"><span className="pb-title">{p.title}</span><span className="pb-msg">{p.message}</span></span>
                    <span className="pb-meta"><span className="pb-src">{SOURCE[p.source]}</span><span>{timeAgo(p.ts)}</span></span>
                  </button>
                  <button type="button" className="icon-btn small" aria-label={`Dismiss ${p.title}`} title="Dismiss" onClick={() => feed.problem({ type: "dismiss", key: p.key })}><CloseIcon size={12} /></button>
                </li>
              ))}
            </ul>
          )}
      </div>
    </div>
  );
}
