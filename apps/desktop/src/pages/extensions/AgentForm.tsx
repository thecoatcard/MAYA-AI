import { useEffect, useId, useMemo, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog.js";
import { Checkbox, FormField, Input, Segmented, Select, Textarea } from "../../ui/index.js";
import { Dialog } from "../../ui/index.js";
import { AlertIcon, SparkleIcon } from "../../components/Icons.js";
import { useTransport } from "../../hooks/useTransport.js";
import {
  AGENT_CEILINGS, AGENT_MODELS, EMPTY_AGENT_FORM, RISK_LABEL, RISK_TONE, agentFileText, agentSaveLabel, agentSaveParams, fillAgentTextDraft, groupTools, mergeToolCatalogue, readyServers, toggleIn, validateAgentForm,
  type AgentForm as Form, type AgentGenerated, type AgentInfo, type Ceiling, type McpDetail, type McpList, type ToolEntry,
} from "../../lib/extensions.js";
import { Banner, ChipEl, InlineError, Section, errMsg, useAction } from "./helpers.js";

function ToolBox({ t, on, asked, onToggle }: { t: ToolEntry; on: boolean; asked: boolean; onToggle: () => void }) {
  const ask = asked && !on;
  return (
    <div className={`ext-tool-opt${ask ? " asked" : ""}`}>
      <Checkbox checked={on} onChange={onToggle} label={<span className="mono ellipsis" title={t.name}>{t.name}</span>} />
      {ask && <span className="status-chip tone-warn">requested, not granted</span>}
      {t.description && <span className="muted small ellipsis grow" title={t.description}>{t.description}</span>}
    </div>
  );
}

export function AgentForm({ agents, mcp, limits, onClose, onSaved }: {
  agents: AgentInfo[]; mcp?: McpList; limits?: { body: number; description: number };
  onClose: () => void; onSaved: (name: string) => void;
}) {
  const tp = useTransport();
  const id = useId();
  const formId = `${id}-form`;
  const [f, setF] = useState<Form>(() => ({ ...EMPTY_AGENT_FORM, ceiling: "plan" }));
  const [tools, setTools] = useState<ToolEntry[] | null>(null);
  const [toolsErr, setToolsErr] = useState<string | null>(null);
  const [prompt, setPrompt] = useState("");
  const [requested, setRequested] = useState<string[]>([]);
  const [genWarn, setGenWarn] = useState<string[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [confirm, setConfirm] = useState(false);
  const gen = useAction();
  const save = useAction();
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setF((p) => ({ ...p, [k]: v }));

  const ready = useMemo(() => readyServers(mcp).map((s) => s.name).join("|"), [mcp]);
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const base = (await tp.request<{ tools: ToolEntry[] }>("agents.tools", {})).tools ?? [];
        const details: McpDetail[] = [];
        for (const name of ready ? ready.split("|") : []) {
          try { details.push((await tp.request<{ server: McpDetail }>("mcp.get", { server: name })).server); } catch { /* a server that fails to load just adds no tools */ }
        }
        if (alive) setTools(mergeToolCatalogue(base, details));
      } catch (e) { if (alive) { setToolsErr(errMsg(e)); setTools([]); } }
    })();
    return () => { alive = false; };
  }, [tp, ready]);

  const groups = useMemo(() => groupTools(tools ?? []), [tools]);
  const pending = requested.filter((n) => !f.tools.includes(n));
  const file = useMemo(() => agentFileText(f), [f]);
  const where = f.scope === "project" ? `.coatcard/agents/${f.name.trim() || "name"}.md` : `agents/${f.name.trim() || "name"}.md (user folder)`;

  const generate = async () => {
    const r = await gen.run("gen", () => tp.request<AgentGenerated>("agents.generate", { description: prompt.trim() }));
    if (!r) return;
    setF((p) => fillAgentTextDraft(p, r.draft, limits?.description));
    setRequested([...new Set([...(r.draft.tools ?? []), ...(r.requestedNotGranted ?? [])])]);
    setGenWarn(r.warnings ?? []);
  };

  const useGoal = () => setF((p) => fillAgentTextDraft(p, { description: prompt, body: prompt }, limits?.description));

  const doSave = async (overwrite: boolean) => {
    const out = await save.run("save", () => tp.request("agents.save", agentSaveParams(f, overwrite)));
    setConfirm(false);
    if (out) onSaved(f.name.trim());
  };
  const submit = () => {
    const e = validateAgentForm(f, limits);
    setErrors(e);
    if (e.length) return;
    if (agents.some((a) => a.name === f.name.trim() && a.scope === f.scope)) setConfirm(true);
    else void doSave(false);
  };

  const box = (t: ToolEntry) => <ToolBox key={t.name} t={t} on={f.tools.includes(t.name)} asked={requested.includes(t.name)} onToggle={() => set("tools", toggleIn(f.tools, t.name))} />;

  return (
    <Dialog open title="New agent" onClose={onClose} size="lg" className="ext-managed-dialog ext-agent-dialog" busy={!!save.busy}
      footer={<>
        {errors.length > 0 && <ul className="inline-err ext-errs ext-footer-error" role="alert">{errors.map((e, i) => <li key={i}>{e}</li>)}</ul>}
        {save.error && <div className="ext-footer-error"><InlineError message={save.error} /></div>}
        <button type="button" className="btn ghost" disabled={!!save.busy} onClick={onClose}>Cancel</button>
        <button type="submit" form={formId} className="btn primary" disabled={!!save.busy}>{save.busy ? "Saving..." : agentSaveLabel(f)}</button>
      </>}>
      <section className="ext-agent-form">

      <div className="ext-gen">
        <label className="tc-label" htmlFor={`${id}-gen`}>What should this agent do?</label>
        <Textarea id={`${id}-gen`} className="field" rows={2} maxLength={2000} value={prompt} placeholder="Example: Read my project notes and list unresolved questions."
          onChange={(e) => setPrompt(e.target.value)} />
        <div className="ext-gen-bar">
          <button type="button" className="btn" disabled={!prompt.trim() || !!gen.busy} onClick={useGoal}>Fill draft locally</button>
          <button type="button" className="btn ghost" disabled={!prompt.trim() || !!gen.busy} onClick={() => void generate()}><SparkleIcon size={16} /> {gen.busy ? "Drafting…" : "Draft with AI"}</button>
          <span className="muted small grow">Either option fills blank text without replacing edits. Give the agent a name, then review its access. Only Draft with AI uses your configured model.</span>
        </div>
        <Banner tone="warn">Tool suggestions do not change your access settings. Review the suggested names and choose any access yourself.</Banner>
        <InlineError message={gen.error} />
        {genWarn.length > 0 && <ul className="ext-list warn">{genWarn.map((w, i) => <li key={i}>{w}</li>)}</ul>}
      </div>

      <div className="ext-form-grid">
        <form id={formId} className="ext-form" onSubmit={(e) => { e.preventDefault(); submit(); }} noValidate>
          <FormField label="Name">{(a) => <Input {...a} className="mono" value={f.name} maxLength={64} placeholder="code-reviewer" autoComplete="off" spellCheck={false} onChange={(e) => set("name", e.target.value)} />}</FormField>
          <FormField label="Description" hint={`${f.description.length}/${limits?.description ?? 300}. The assistant reads this to decide when to call the agent.`}>{(a) => <Input {...a} value={f.description} maxLength={limits?.description ?? 300} placeholder="When should the assistant use this agent?" onChange={(e) => set("description", e.target.value)} />}</FormField>
          <div className="ext-field"><Segmented label="Scope" value={f.scope} onChange={(s) => setF((p) => ({ ...p, scope: s, enableNow: false }))} items={[{ id: "project", label: "Project" }, { id: "user", label: "User" }]} /></div>
          <div className="ext-row2">
            <label className="ext-field"><span>Permission ceiling</span>
              <Select value={f.ceiling} onChange={(e) => set("ceiling", e.target.value as Ceiling)}>
                {AGENT_CEILINGS.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
              </Select>
              <small className="muted">{AGENT_CEILINGS.find((c) => c.id === f.ceiling)?.hint} It also never exceeds the mode you are in, and never runs in Allow all.</small>
            </label>
            <label className="ext-field"><span>Model</span>
              <Select value={f.model} onChange={(e) => set("model", e.target.value)}>{AGENT_MODELS.map((m) => <option key={m} value={m}>{m}</option>)}</Select>
            </label>
          </div>

          <Section title="Tools" hint="No boxes ticked means every read-only built-in tool. Tick boxes to choose exactly which tools it gets.">
            {tools === null && <span className="skeleton-lines wide" role="status" aria-label="Loading tools"><i /><i /></span>}
            {toolsErr && <InlineError message="Could not load the available tools. Try again after checking the backend connection." />}
            {pending.length > 0 && (
              <div className="ext-asked" role="status"><AlertIcon size={16} />
                <div><b>Suggestions not selected</b>
                  <p className="small">The draft suggested these. Access only changes when you select tools yourself.</p>
                  <div className="ext-asked-list">{pending.map((n) => {
                    const known = tools?.find((t) => t.name === n);
                    return known ? box(known) : <span key={n} className="muted small">{n} (not in the tool list)</span>;
                  })}</div>
                </div>
              </div>
            )}
            {groups.map((g) => (
              <fieldset key={g.id} className="ext-fs">
                <legend>{g.id in RISK_LABEL ? <ChipEl c={{ label: g.label, tone: RISK_TONE[g.id as keyof typeof RISK_TONE] }} /> : g.label}{g.id === "read" && <button type="button" className="btn small ghost" onClick={() => set("tools", [...new Set([...f.tools, ...g.tools.map((t) => t.name)])])}>Tick all</button>}</legend>
                <div className="ext-tool-opts">{g.tools.map(box)}</div>
              </fieldset>
            ))}
          </Section>

          <label className="ext-field"><span>System prompt</span>
            <Textarea className="mono ext-prompt" rows={8} value={f.body} placeholder="You are a careful code reviewer. Look for..." onChange={(e) => set("body", e.target.value)} />
          </label>
          {f.scope === "project" && (
            <Checkbox checked={f.enableNow} onChange={(e) => set("enableNow", e.target.checked)} label="Enable now. Otherwise it starts disabled and you approve it from the list." />
          )}
          {f.scope === "user" && <p className="muted small">A new user agent becomes available across projects when saved. Choose Project to save it disabled for review first.</p>}
        </form>

        <div className="ext-preview">
          <h4>Access preview</h4>
          <p className="small"><strong>Scope:</strong> {f.scope === "project" ? "This project" : "User (across projects)"}</p>
          <p className="small"><strong>Permission ceiling:</strong> {AGENT_CEILINGS.find((c) => c.id === f.ceiling)?.label}</p>
          <p className="small"><strong>Tools:</strong> {f.tools.length ? f.tools.join(", ") : "Default read-only built-in tools (not zero tools)."}</p>
          <p className="muted small">{f.scope === "project" && !f.enableNow ? "Saved disabled. Review and enable the file from Agents when you are ready." : "Saving makes a new profile available; it does not run it."} Permission checks still apply.</p>
          <h4>File preview</h4>
          <p className="muted small mono ellipsis" title={where}>{where}</p>
          <pre className="drawer-pre" tabIndex={0} aria-label="Generated agent file">{file}</pre>
        </div>
      </div>

      {confirm && (
        <ConfirmDialog title="Replace this agent?" confirmLabel={f.scope === "project" && f.enableNow ? "Replace and enable" : "Replace agent"} busy={!!save.busy} onCancel={() => setConfirm(false)} onConfirm={() => void doSave(true)}>
          <p>A {f.scope} agent named <b>{f.name.trim()}</b> already exists. Saving overwrites its file.{f.scope === "project" ? " Changed instructions need fresh approval unless you explicitly chose to enable this replacement." : ""}</p>
        </ConfirmDialog>
      )}
      </section>
    </Dialog>
  );
}
