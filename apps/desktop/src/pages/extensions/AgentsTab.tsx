import { Fragment, useEffect, useMemo, useState } from "react";
import { RequestStatus } from "../../components/PageShell.js";
import { EmptyCard } from "../../components/EmptyCard.js";
import { ConfirmDialog } from "../../components/ConfirmDialog.js";
import { CheckIcon, PlusIcon, SparkleIcon, TrashIcon } from "../../components/Icons.js";
import { useTransport, type RequestState } from "../../hooks/useTransport.js";
import {
  AGENT_STATUS_TONE, agentNeedsReview, agentRunPrompt, agentToolsSummary, ceilingLabel, ceilingTone, matchesQuery,
  type AgentDetail, type AgentInfo, type AgentsList, type McpList,
} from "../../lib/extensions.js";
import { Banner, ChipEl, Drawer, InlineError, SearchBox, Section, Switch, shortHash, useAction } from "./helpers.js";
import { Table } from "../../ui/index.js";
import { AgentForm } from "./AgentForm.js";

const ak = (a: Pick<AgentInfo, "name" | "scope">) => `${a.scope}:${a.name}`;

function AgentReview({ target, onClose, onDone }: { target: AgentInfo; onClose: () => void; onDone: () => void }) {
  const tp = useTransport();
  const [d, setD] = useState<AgentDetail | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const act = useAction();
  useEffect(() => {
    let alive = true;
    setD(null); setLoadErr(null);
    tp.request<AgentDetail>("agents.get", { name: target.name, scope: target.scope }).then((r) => { if (alive) setD(r); }, (e) => { if (alive) setLoadErr(String(e?.message ?? e)); });
    return () => { alive = false; };
  }, [tp, target.name, target.scope]);
  const a = d?.agent ?? target;
  const review = agentNeedsReview(a);
  const canEnable = a.status === "disabled";
  return (
    <Drawer title={a.name} onClose={onClose} subtitle={review ? "Review before enabling" : "Agent file"} managed busy={!!act.busy}
      actions={(
        <>
          {d && canEnable && <button type="button" className="btn primary" disabled={!!act.busy} onClick={() => void act.run("enable", async () => { await tp.request("agents.enable", { name: a.name, ...(review ? { sha256: a.sha256 } : {}) }); onDone(); })}><CheckIcon size={16} /> {review ? "Approve & enable" : "Enable"}</button>}
          {d && a.status === "enabled" && <button type="button" className="btn" disabled={!!act.busy} onClick={() => void act.run("disable", async () => { await tp.request("agents.disable", { name: a.name }); onDone(); })}>Disable</button>}
          <button type="button" className="btn ghost" disabled={!!act.busy} onClick={onClose}>Close</button>
        </>
      )}>
      <div className="ext-chips">
        <ChipEl c={{ label: a.status, tone: AGENT_STATUS_TONE[a.status], title: a.reason }} />
        <ChipEl c={{ label: a.scope, tone: a.scope === "project" ? "accent" : "dim" }} />
        <ChipEl c={{ label: `ceiling: ${ceilingLabel(String(a.ceiling))}`, tone: ceilingTone(String(a.ceiling)) }} />
        {a.changed && <ChipEl c={{ label: "Changed since approved", tone: "warn" }} />}
      </div>
      <InlineError message={loadErr ?? act.error} />
      {!d && !loadErr && <span className="skeleton-lines wide" role="status" aria-label="Loading agent"><i /><i /><i /></span>}
      {review && canEnable && <Banner tone="warn">This agent file comes from the project folder. Read it all: its prompt and tool list decide what it can do. Approving pins this exact file{a.sha256 ? ` (${shortHash(a.sha256)})` : ""}; if it changes, it turns off again.</Banner>}
      {a.reason && <p className="muted small">{a.reason}</p>}
      {d && (
        <>
          {a.warnings?.length ? <Section title="Warnings"><ul className="ext-list warn">{a.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul></Section> : null}
          <Section title="Tools"><p className="small">{a.tools ? (a.tools.length ? <span className="mono">{a.tools.join(", ")}</span> : "No tools") : "Every read-only built-in tool"}</p></Section>
          <Section title="File text"><pre className="drawer-pre" tabIndex={0} aria-label="Agent file text">{d.file}</pre></Section>
        </>
      )}
    </Drawer>
  );
}

function RunBox({ name, onRun, onCancel }: { name: string; onRun: (prompt: string) => Promise<string | null>; onCancel: () => void }) {
  const [text, setText] = useState("");
  const act = useAction();
  const go = async () => { if (!text.trim()) return; const err = await act.run("run", () => onRun(agentRunPrompt(name, text))); if (err) act.setError(err); };
  return (
    <div className="ext-run">
      <label className="tc-label" htmlFor={`run-${name}`}>Use the {name} agent to:</label>
      <div className="ext-run-bar">
        <input id={`run-${name}`} className="field grow" autoFocus value={text} maxLength={2000} placeholder="Describe the job" onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); void go(); } if (e.key === "Escape") onCancel(); }} />
        <button type="button" className="btn primary" disabled={!text.trim() || !!act.busy} onClick={() => void go()}>{act.busy ? "Starting..." : "Start as task"}</button>
        <button type="button" className="btn ghost" onClick={onCancel}>Cancel</button>
      </div>
      <InlineError message={act.error} />
    </div>
  );
}

export function AgentsTab({ r, mcp, onChanged, onRun }: { r: RequestState<AgentsList>; mcp: RequestState<McpList>; onChanged: () => void; onRun: (prompt: string) => Promise<string | null> }) {
  const tp = useTransport();
  const [q, setQ] = useState("");
  const [sel, setSel] = useState<AgentInfo | null>(null);
  const [creating, setCreating] = useState(false);
  const [running, setRunning] = useState<string | null>(null);
  const [del, setDel] = useState<AgentInfo | null>(null);
  const act = useAction();
  const agents = r.data?.agents ?? [];
  const list = useMemo(() => agents.filter((a) => matchesQuery(q, a.name, a.description)), [agents, q]);

  const toggle = (a: AgentInfo) => {
    if (a.status === "enabled") void act.run(ak(a), async () => { await tp.request("agents.disable", { name: a.name }); onChanged(); });
    else if (agentNeedsReview(a)) setSel(a);
    else void act.run(ak(a), async () => { await tp.request("agents.enable", { name: a.name }); onChanged(); });
  };

  return (
    <div className="ext-tab">
      <Banner>Start a new agent with one goal. Fill a draft locally or with AI, then review its instructions and access. New project agents save disabled unless you choose to enable them.</Banner>
      <RequestStatus r={r} what="agents" />
      {r.data && (
        <>
          <div className="art-toolbar ext-list-toolbar">
            <SearchBox value={q} onChange={setQ} label="Search agents" placeholder="Search agents" />
            <button type="button" className="btn primary" onClick={() => { setCreating(true); setSel(null); }}><PlusIcon size={16} /> New agent</button>
          </div>
          {creating && <AgentForm agents={agents} mcp={mcp.data} limits={r.data.limits} onClose={() => setCreating(false)} onSaved={() => { setCreating(false); onChanged(); }} />}
          <InlineError message={act.error} />
          <div className={`art-layout${sel ? " has-drawer" : ""}`}>
            <div className="art-main">
              {agents.length === 0
                ? <EmptyCard icon={SparkleIcon} title="No agents yet">Choose New agent. Start with a plain-language goal and review its access before saving.</EmptyCard>
                : list.length === 0 ? <p className="empty-note">No agent matches “{q}”.</p>
                : (
                  <Table caption="Agents" className="ext-table">
                    <thead><tr><th scope="col">Agent</th><th scope="col">Scope and permissions</th><th scope="col">Enabled</th><th scope="col">Actions</th></tr></thead>
                    <tbody>{list.map((a) => {
                      const review = agentNeedsReview(a);
                      const toggleable = a.status === "enabled" || a.status === "disabled";
                      return <Fragment key={ak(a)}>
                        <tr aria-selected={sel ? ak(sel) === ak(a) : undefined}>
                          <td><button type="button" className="task-open" onClick={() => setSel(a)} aria-label={(review ? "Review" : "Details for") + " " + a.name}><span className="card-title">{a.name}</span><span className="muted small ext-clamp">{a.description}</span></button></td>
                          <td><div className="ext-chips"><ChipEl c={{ label: a.scope, tone: a.scope === "project" ? "accent" : "dim" }} /><ChipEl c={{ label: "ceiling: " + ceilingLabel(String(a.ceiling)), tone: ceilingTone(String(a.ceiling)), title: "The most permission this agent can ever use" }} />{a.changed && <ChipEl c={{ label: "Changed since approved", tone: "warn" }} />}<span className="muted small">{agentToolsSummary(a)}</span></div></td>
                          <td><ChipEl c={{ label: a.status, tone: AGENT_STATUS_TONE[a.status], title: a.reason }} />{review && a.status === "disabled" ? <button type="button" className="btn small" aria-label={`Review and enable ${a.name}`} onClick={() => setSel(a)}>Review &amp; enable</button> : <Switch on={a.status === "enabled"} disabled={!toggleable || act.busy === ak(a)} label={(a.status === "enabled" ? "Disable" : "Enable") + " " + a.name} title={!toggleable ? (a.reason ?? "This agent is " + a.status) : undefined} onChange={() => toggle(a)} />}</td>
                          <td><div className="ext-actions">{a.status === "enabled" && <button type="button" className="btn small" onClick={() => setRunning(running === ak(a) ? null : ak(a))} aria-expanded={running === ak(a)}><SparkleIcon size={14} /> Run</button>}<button type="button" className="icon-btn sm danger" aria-label={"Delete " + a.name} title="Delete" onClick={() => setDel(a)}><TrashIcon size={15} /></button></div></td>
                        </tr>
                        {running === ak(a) && <tr><td colSpan={4}><RunBox name={a.name} onCancel={() => setRunning(null)} onRun={async (p) => { const err = await onRun(p); if (!err) setRunning(null); return err; }} /></td></tr>}
                      </Fragment>;
                    })}</tbody>
                  </Table>
                )}
              {(r.data.warnings?.length ?? 0) > 0 && <details className="ext-more"><summary>{r.data.warnings.length} warning{r.data.warnings.length === 1 ? "" : "s"}</summary><ul className="ext-list warn">{r.data.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul></details>}
            </div>
            {sel && <AgentReview target={sel} onClose={() => setSel(null)} onDone={() => { setSel(null); onChanged(); }} />}
          </div>
        </>
      )}
      {del && (
        <ConfirmDialog title="Delete this agent?" confirmLabel="Delete agent" busy={act.busy === "delete"} onCancel={() => setDel(null)}
          onConfirm={() => void act.run("delete", async () => { await tp.request("agents.delete", { name: del.name, scope: del.scope }); setDel(null); if (sel && ak(sel) === ak(del)) setSel(null); onChanged(); })}>
          <p><b>{del.name}</b> ({del.scope}) is moved to <span className="mono">.coatcard/trash</span> in your folder, so you can get it back. It stops being available right away.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
