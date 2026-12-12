import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { RequestStatus } from "../../components/PageShell.js";
import { EmptyCard } from "../../components/EmptyCard.js";
import { ConfirmDialog } from "../../components/ConfirmDialog.js";
import { CheckIcon, PlugIcon, PlusIcon, RefreshIcon, ShieldAlertIcon, SpinnerIcon, TrashIcon } from "../../components/Icons.js";
import { useEvent, useTransport, type RequestState } from "../../hooks/useTransport.js";
import { Switch as UiSwitch, Table } from "../../ui/index.js";
import {
  MCP_STATUS_LABEL, MCP_STATUS_TONE, credentialVars, matchesQuery, mcpLogLines, mcpToolName, reduceMcpStatus,
  type McpDetail, type McpList, type McpServer, type McpTool,
} from "../../lib/extensions.js";
import { Banner, ChipEl, Drawer, InlineError, SearchBox, Section, Switch, shortHash, useAction } from "./helpers.js";
import { McpAddForm } from "./McpAddForm.js";
import { maskedSecret, redactMcpDetail } from "./security.js";

const sk = (s: Pick<McpServer, "name" | "scope">) => `${s.scope}:${s.name}`;
const isEnabled = (s: McpServer) => s.status === "connecting" || s.status === "ready" || s.status === "stopped" || (s.status === "error" && !!s.entry && (s.scope !== "project" || s.approved === true));
const needsReview = (s: McpServer) => s.scope === "project" && !!s.entry && !!s.sha256 && (!s.approved || !!s.changed || s.status === "needs-approval");

function StatusPill({ s }: { s: McpServer }) {
  return <ChipEl c={{ label: MCP_STATUS_LABEL[s.status], tone: MCP_STATUS_TONE[s.status] }} icon={s.status === "connecting" ? <SpinnerIcon size={12} className="spin" /> : undefined} />;
}

function KvTable({ title, rows }: { title: string; rows?: { name: string; value: string }[] }) {
  if (!rows?.length) return null;
  return (
    <>
      <h5 className="ext-sub">{title}</h5>
      <dl className="ext-meta">{rows.map((r) => <Fragment key={r.name}><dt className="mono">{r.name}</dt><dd className="mono">{maskedSecret(r.value)}</dd></Fragment>)}</dl>
    </>
  );
}

function ToolRow({ t, busy, onReadOnly }: { t: McpTool; busy: boolean; onReadOnly: (v: boolean) => void }) {
  const name = mcpToolName(t);
  return (
    <li className={`ext-tool${t.hidden ? " hidden" : ""}`}>
      <div className="ext-tool-head">
        <span className="mono ellipsis grow" title={name}>{t.name}</span>
        <ChipEl c={{ label: t.readOnly ? "read" : "external", tone: t.readOnly ? "ok" : "warn", title: t.readOnly ? "Marked read-only by you" : "Asks in Manual and Auto-edit" }} />
      </div>
      {t.description && <p className="muted small ext-clamp">{t.description}</p>}
      {t.hidden && <p className="small tone-text-warn">Hidden from the model: {t.hidden}</p>}
      {t.descriptionChanged && <p className="small tone-text-warn" role="status">Description changed. This tool is classified as external until you confirm the read-only choice again.</p>}
      <UiSwitch checked={t.readOnly} disabled={busy} loading={busy} onCheckedChange={onReadOnly} label="Read-only"
        description={t.readOnlyHint !== undefined ? `The server suggests this tool is ${t.readOnlyHint ? "read-only" : "not read-only"}. That is only its own claim.` : undefined} />
    </li>
  );
}

function McpDetailDrawer({ server, live, onClose, onChanged, onRemoved }: { server: McpServer; live: McpServer; onClose: () => void; onChanged: () => void; onRemoved: () => void }) {
  const tp = useTransport();
  const [d, setD] = useState<McpDetail | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const act = useAction();
  const [tick, setTick] = useState(0);
  const fetched = useRef("");
  // Reload the detail when the server changes, and again whenever its live status / tool count moves.
  useEffect(() => {
    let alive = true;
    const id = `${server.name}|${server.scope}`;
    if (fetched.current !== id) { setD(null); fetched.current = id; }
    setLoadErr(null);
    tp.request<{ server: McpDetail }>("mcp.get", { server: server.name }).then((r) => { if (alive) setD(r.server); }, (e) => { if (alive) setLoadErr(String(e?.message ?? e)); });
    return () => { alive = false; };
  }, [tp, server.name, server.scope, live.status, live.toolCount, tick]);

  const s: McpServer = d ?? live;
  const status = live.status;
  const review = needsReview(s);
  const creds = d ? credentialVars(d) : [];
  const done = () => { setTick((n) => n + 1); onChanged(); };
  const approve = () => act.run("enable", async () => { await tp.request("mcp.enable", { server: s.name, ...(review && d ? { sha256: d.sha256 } : {}) }); done(); });
  const setRO = (t: McpTool, v: boolean) => act.run(`ro:${t.name}`, async () => {
    await tp.request("mcp.setReadOnly", { server: s.name, tool: t.name, readOnly: v });
    setD((p) => (p ? { ...p, tools: p.tools.map((x) => (x.name === t.name ? { ...x, readOnly: v, risk: v ? "read" : "external", descriptionChanged: false } : x)) } : p));
  });
  const log = d ? mcpLogLines(d) : [];

  return (
    <Drawer title={s.name} onClose={onClose} subtitle={<span className="ext-chips"><StatusPill s={{ ...s, status }} /><span className="status-chip tone-dim">{s.scope}</span><span className="status-chip tone-dim">{s.transport}</span></span>}
      actions={d && (
        <>
          {review && d.entry && <button type="button" className="btn primary" disabled={!!act.busy} onClick={() => void approve()}><CheckIcon size={16} /> Approve & enable</button>}
          {!review && d.entry && !isEnabled({ ...s, status }) && <button type="button" className="btn primary" disabled={!!act.busy} onClick={() => void approve()}>Enable</button>}
          {!review && isEnabled({ ...s, status }) && <button type="button" className="btn" disabled={!!act.busy} onClick={() => void act.run("disable", async () => { await tp.request("mcp.disable", { server: s.name }); done(); })}>Disable</button>}
          <button type="button" className="btn" disabled={!!act.busy || review || status === "disabled" || !d.entry} onClick={() => void act.run("restart", async () => { await tp.request("mcp.restart", { server: s.name }); done(); })}><RefreshIcon size={15} /> {act.busy === "restart" ? "Restarting..." : "Restart"}</button>
          <span className="grow" />
          <button type="button" className="btn danger" disabled={!!act.busy || s.source === "project-compat"} title={s.source === "project-compat" ? "Entries from .mcp.json are read-only here" : undefined} onClick={() => setConfirm(true)}><TrashIcon size={15} /> Remove</button>
        </>
      )}>
      <InlineError message={loadErr ?? act.error ? redactMcpDetail((loadErr ?? act.error)!) : null} />
      {!d && !loadErr && <span className="skeleton-lines wide" role="status" aria-label="Loading server"><i /><i /><i /></span>}
      {review && (
        <Banner tone="warn">{s.changed ? "This server entry changed since you approved it. " : ""}A project server is repository content and never starts until you approve it. Read the command and variables below: approving pins exactly this entry{s.sha256 ? ` (${shortHash(s.sha256)})` : ""}, and any edit asks again.</Banner>
      )}
      {(status === "error" || status === "stopped") && live.error && <p className="inline-err" role="alert"><span>{redactMcpDetail(live.error)}</span></p>}
      {d && (
        <>
          {creds.length > 0 && (
            <div className="ext-cred" role="note">
              <ShieldAlertIcon size={18} />
              <div><b>Credentials</b><ul className="ext-list">{creds.map((n) => <li key={n}>This server will receive your <b className="mono">{n}</b>.</li>)}</ul></div>
            </div>
          )}
          <Section title={d.transport === "http" ? "Endpoint" : "Command line"}>
            {d.transport === "http" ? <p className="mono">{redactMcpDetail(String(d.entry?.url ?? "(no endpoint configured)"))}</p> : <p className="mono">{redactMcpDetail([String(d.entry?.command ?? ""), ...((d.entry?.args as string[] | undefined) ?? [])].filter(Boolean).join(" ") || "(no command configured)")}</p>}
            <KvTable title="Environment variables" rows={d.entry?.env} />
            <KvTable title="Headers" rows={d.entry?.headers} />
            <p className="muted small">Values are never shown. A value like <span className="mono">${"{VAR}"}</span> is read from your environment when the server starts.</p>
          </Section>
          {(d.changes?.length ?? 0) > 0 && <Section title="Changes"><ul className="ext-list">{d.changes!.map((c, i) => <li key={i}>{c}</li>)}</ul></Section>}
          <Section title={`Tools (${d.tools?.length ?? 0})`} hint="External tools ask in Manual and Auto-edit, run automatically in Allow all, and are blocked in Plan. Mark tools read-only only after reviewing what they do.">
            {d.tools?.length ? <ul className="ext-tools">{d.tools.map((t) => <ToolRow key={t.name} t={t} busy={act.busy === `ro:${t.name}`} onReadOnly={(v) => void setRO(t, v)} />)}</ul>
              : <p className="muted small">{status === "ready" ? "This server exposes no tools." : "The tool list appears after the server has started."}</p>}
          </Section>
          <Section title="Recent log (stderr)">
            {log.length ? <pre className="mono ext-log">{redactMcpDetail(log.join("\n"))}</pre> : <p className="muted small">Nothing logged.</p>}
          </Section>
        </>
      )}
      {confirm && (
        <ConfirmDialog title="Remove this server?" confirmLabel="Remove server" busy={act.busy === "remove"} onCancel={() => setConfirm(false)}
          onConfirm={() => void act.run("remove", async () => { await tp.request("mcp.remove", { scope: s.scope, name: s.name }); setConfirm(false); onRemoved(); })}>
          <p><b>{s.name}</b> will be stopped and deleted from the {s.scope} configuration. Its approval is forgotten.</p>
        </ConfirmDialog>
      )}
    </Drawer>
  );
}

export function McpTab({ r, onChanged }: { r: RequestState<McpList>; onChanged: () => void }) {
  const tp = useTransport();
  const [q, setQ] = useState("");
  const [panel, setPanel] = useState<{ kind: "detail"; id: string } | { kind: "add" } | null>(null);
  const act = useAction();
  useEvent("mcp.status", (e) => r.setData((p) => reduceLive(p, e)));
  const servers = r.data?.servers ?? [];
  const list = useMemo(() => servers.filter((s) => matchesQuery(q, s.name, s.transport, s.scope, s.error)), [servers, q]);
  const selected = panel?.kind === "detail" ? servers.find((s) => sk(s) === panel.id) : undefined;

  const toggle = (s: McpServer) => {
    if (isEnabled(s)) void act.run(sk(s), async () => { await tp.request("mcp.disable", { server: s.name }); onChanged(); });
    else if (needsReview(s)) setPanel({ kind: "detail", id: sk(s) });
    else void act.run(sk(s), async () => { await tp.request("mcp.enable", { server: s.name }); onChanged(); });
  };

  return (
    <div className="ext-tab">
      <Banner>Allow all auto-approves tools from enabled servers. Use Manual for individual approvals.</Banner>
      {!r.data && r.loading && <RequestStatus r={r} what="MCP servers" />}
      {!r.data && !r.loading && r.unsupported && <RequestStatus r={r} what="MCP servers" />}
      {!r.data && !r.loading && !r.unsupported && <InlineError message="Could not load MCP servers. Check the backend connection and try again." />}
      {r.data && (
        <div className={`art-layout${panel ? " has-drawer" : ""}`}>
          <div className="art-main">
            <div className="art-toolbar">
              <SearchBox value={q} onChange={setQ} label="Search MCP servers" placeholder="Search servers" />
              <button type="button" className="btn primary" onClick={() => setPanel({ kind: "add" })}><PlusIcon size={16} /> Add server</button>
            </div>
            <InlineError message={act.error} />
            {servers.length === 0
              ? <EmptyCard icon={PlugIcon} title="No MCP servers">Add a server to give the assistant extra tools.</EmptyCard>
              : list.length === 0 ? <p className="empty-note">No server matches “{q}”.</p>
              : (
                <Table caption="MCP servers" className="ext-table">
                  <thead><tr><th scope="col">Server</th><th scope="col">Transport</th><th scope="col">Status</th><th scope="col">Enabled</th></tr></thead>
                  <tbody>{list.map((s) => <tr key={sk(s)} aria-selected={selected ? sk(selected) === sk(s) : undefined}>
                    <td><button type="button" className="task-open" onClick={() => setPanel({ kind: "detail", id: sk(s) })} aria-label={(needsReview(s) ? "Review" : "Details for") + " " + s.name}><span className="card-title">{s.name}</span><span className="muted small">{s.scope} | {s.toolCount} tool{s.toolCount === 1 ? "" : "s"}</span>{s.status === "needs-approval" && <span className="muted small">{s.changed ? "Entry changed. Open details to review and approve." : "Needs approval before starting."}</span>}{s.status !== "needs-approval" && s.error && <span className="muted small">{s.status === "error" ? "Server error. Open details to review status." : "Stopped after error. Open details to review status."}</span>}</button></td>
                    <td>{s.transport === "http" ? "HTTP" : "Command"}</td><td><StatusPill s={s} /></td>
                    <td><Switch on={isEnabled(s)} disabled={act.busy === sk(s) || (s.status === "error" && !s.entry)} label={(s.status === "error" && !s.entry ? "Unavailable" : isEnabled(s) ? "Disable" : needsReview(s) ? "Review and enable" : "Enable") + " " + s.name} title={s.status === "error" && !s.entry ? (s.error ?? "This server entry is invalid or unsupported") : needsReview(s) ? "Opens the review first" : undefined} onChange={() => toggle(s)} /></td>
                  </tr>)}</tbody>
                </Table>
              )}
            {r.data.warnings.length > 0 && <details className="ext-more"><summary>{r.data.warnings.length} warning{r.data.warnings.length === 1 ? "" : "s"}</summary><ul className="ext-list warn">{r.data.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul></details>}
          </div>
          {panel?.kind === "add" && <McpAddForm onClose={() => setPanel(null)} onAdded={(name, scope) => { onChanged(); setPanel({ kind: "detail", id: `${scope}:${name}` }); }} />}
          {selected && <McpDetailDrawer server={selected} live={selected} onClose={() => setPanel(null)} onChanged={onChanged} onRemoved={() => { setPanel(null); onChanged(); }} />}
        </div>
      )}
    </div>
  );
}

const reduceLive = (p: McpList | undefined, e: unknown): McpList => reduceMcpStatus(p, e) ?? (p as McpList);
