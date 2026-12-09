import { useId, useState } from "react";
import { PlusIcon, CloseIcon } from "../../components/Icons.js";
import { useTransport } from "../../hooks/useTransport.js";
import { Checkbox, FormField, Input, Segmented } from "../../ui/index.js";
import { EMPTY_MCP_FORM, buildMcpEntry, type McpForm, type McpKvRow } from "../../lib/extensions.js";
import { Banner, Drawer, InlineError, useAction } from "./helpers.js";

function KvRows({ label, rows, onChange, keyPh, valPh }: { label: string; rows: McpKvRow[]; onChange: (r: McpKvRow[]) => void; keyPh: string; valPh: string }) {
  const set = (i: number, patch: Partial<McpKvRow>) => onChange(rows.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  return (
    <fieldset className="ext-fs">
      <legend>{label}</legend>
      {rows.map((r, i) => (
        <div className="ext-kv" key={i}>
          <Input className="mono" aria-label={`${label} name ${i + 1}`} placeholder={keyPh} value={r.key} autoComplete="off" spellCheck={false} onChange={(e) => set(i, { key: e.target.value })} />
          <Input className="mono" aria-label={`${label} value ${i + 1}`} placeholder={valPh} value={r.value} type="password" autoComplete="new-password" spellCheck={false} onChange={(e) => set(i, { value: e.target.value })} />
          <button type="button" className="icon-btn sm danger" aria-label={`Remove ${label.toLowerCase()} row ${i + 1}`} title="Remove" onClick={() => onChange(rows.filter((_, k) => k !== i))}><CloseIcon size={15} /></button>
        </div>
      ))}
      <button type="button" className="btn small ghost ext-add-row" onClick={() => onChange([...rows, { key: "", value: "" }])}><PlusIcon size={14} /> Add {label.toLowerCase().replace(/s$/, "")}</button>
    </fieldset>
  );
}

export function McpAddForm({ onClose, onAdded }: { onClose: () => void; onAdded: (name: string, scope: "project" | "user") => void }) {
  const tp = useTransport();
  const [f, setF] = useState<McpForm>(EMPTY_MCP_FORM);
  const [errors, setErrors] = useState<string[]>([]);
  const [replace, setReplace] = useState(false);
  const [exists, setExists] = useState(false);
  const act = useAction();
  const id = useId();
  const set = <K extends keyof McpForm>(k: K, v: McpForm[K]) => setF((p) => ({ ...p, [k]: v }));

  const submit = async () => {
    const r = buildMcpEntry(f);
    setErrors(r.errors);
    if (!r.entry) return;
    const out = await act.run("add", () => tp.request("mcp.add", { scope: f.scope, name: f.name.trim(), entry: r.entry!, ...(replace ? { replace: true } : {}) }));
    if (out) onAdded(f.name.trim(), f.scope);
  };
  // Inspect duplicate-name errors without rendering backend text that might echo credentials.
  const backendErr = act.error;
  if (backendErr && !exists && /already|exists|replace/i.test(backendErr)) setExists(true);

  return (
    <Drawer title="Add MCP server" subtitle="Saved to your configuration" onClose={onClose}
      actions={<><button type="button" className="btn primary" disabled={!!act.busy} onClick={() => void submit()}>{act.busy ? "Adding..." : "Add server"}</button><button type="button" className="btn ghost" onClick={onClose}>Cancel</button></>}>
      <form className="ext-form" onSubmit={(e) => { e.preventDefault(); void submit(); }} noValidate>
        <FormField label="Name" hint="Lowercase letters, digits, - and _. Tools appear as mcp__name__tool." id={`${id}-name`}>
          {(a) => <Input {...a} className="mono" value={f.name} placeholder="my-server" autoComplete="off" spellCheck={false} maxLength={32} onChange={(e) => set("name", e.target.value)} />}
        </FormField>
        <div className="ext-field"><Segmented label="Scope" value={f.scope} onChange={(s) => set("scope", s)} items={[{ id: "user", label: "User (this computer)" }, { id: "project", label: "Project (shared in repo)" }]} /></div>
        {f.scope === "project" && <Banner tone="warn">Project scope is stored in the repository and shared with everyone who clones it, so it cannot contain literal secrets. Reference variables instead, for example <span className="mono">{"${GITHUB_TOKEN}"}</span>.</Banner>}
        <div className="ext-field"><Segmented label="Transport" value={f.transport} onChange={(t) => set("transport", t)} items={[{ id: "stdio", label: "Command (stdio)" }, { id: "http", label: "HTTP URL" }]} /></div>
        {f.transport === "stdio" ? (
          <>
            <FormField label="Command">{(a) => <Input {...a} className="mono" value={f.command} placeholder="npx" autoComplete="off" spellCheck={false} onChange={(e) => set("command", e.target.value)} />}</FormField>
            <FormField label="Arguments" hint="Separated by spaces. Use quotes to keep a value together.">{(a) => <Input {...a} className="mono" value={f.args} placeholder={'-y @scope/server --flag "a value"'} autoComplete="off" spellCheck={false} onChange={(e) => set("args", e.target.value)} />}</FormField>
            <KvRows label="Environment variables" rows={f.env} onChange={(r) => set("env", r)} keyPh="NAME" valPh="value or ${NAME}" />
          </>
        ) : (
          <>
            <FormField label="URL">{(a) => <Input {...a} className="mono" type="url" value={f.url} placeholder="https://example.com/mcp" autoComplete="off" spellCheck={false} onChange={(e) => set("url", e.target.value)} />}</FormField>
            <KvRows label="Headers" rows={f.headers} onChange={(r) => set("headers", r)} keyPh="Authorization" valPh="Bearer ${TOKEN}" />
          </>
        )}
        {errors.length > 0 && <ul className="inline-err ext-errs" role="alert">{errors.map((e, i) => <li key={i}>{e}</li>)}</ul>}
        <InlineError message={act.error ? "Could not add this server. Check the settings and try again." : null} />
        {exists && <Checkbox checked={replace} onChange={(e) => setReplace(e.target.checked)} label="Replace the existing server with this name" />}
        <p className="muted small">Tools from enabled servers are auto-approved in Allow all mode.</p>
      </form>
    </Drawer>
  );
}
