import { useEffect, useMemo, useState } from "react";
import { RequestStatus } from "../../components/PageShell.js";
import { EmptyCard } from "../../components/EmptyCard.js";
import { BookIcon, CheckIcon, LockIcon } from "../../components/Icons.js";
import { Markdown } from "../../lib/markdown.js";
import { formatSize } from "../../lib/format.js";
import { useTransport, type RequestState } from "../../hooks/useTransport.js";
import { Dialog, Table } from "../../ui/index.js";
import {
  SKILL_STATUS_TONE, filterSkills, isClaudeFolderSkill, skillCanToggle, splitSkillGroups, skillNeedsReview, skillScopeChips, skillWarningChips,
  type SkillDetail, type SkillInfo, type SkillsList,
} from "../../lib/extensions.js";
import { Banner, ChipEl, Chips, Drawer, InlineError, SearchBox, Section, Switch, shortHash, useAction } from "./helpers.js";

const key = (s: Pick<SkillInfo, "name" | "source">) => `${s.source}:${s.name}`;

function SkillReview({ target, onClose, onDone }: { target: SkillInfo; onClose: () => void; onDone: () => void }) {
  const tp = useTransport();
  const [d, setD] = useState<SkillDetail | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const act = useAction();
  useEffect(() => {
    let alive = true;
    setD(null); setLoadErr(null);
    tp.request<{ skill: SkillDetail }>("skills.get", { name: target.name, source: target.source }).then(
      (r) => { if (alive) setD(r.skill); }, (e) => { if (alive) setLoadErr(String(e?.message ?? e)); });
    return () => { alive = false; };
  }, [tp, target.name, target.source]);

  const s = d ?? target;
  const review = skillNeedsReview(s);
  const can = skillCanToggle(s);
  const enable = () => act.run("enable", async () => { await tp.request("skills.enable", { name: s.name, ...(review && d ? { sha256: d.sha256 } : {}) }); onDone(); });
  const disable = () => act.run("disable", async () => { await tp.request("skills.disable", { name: s.name }); onDone(); });
  const warns = skillWarningChips(s);

  return (
    <Drawer title={s.name} onClose={onClose} subtitle={review ? "Review before enabling" : "Skill details"} managed busy={!!act.busy}
      actions={(
        <>
          {d && can && s.status === "disabled" && <button type="button" className="btn primary" disabled={!!act.busy} onClick={() => void enable()}><CheckIcon size={16} /> {review ? "Approve & enable" : "Enable"}</button>}
          {d && can && s.status === "enabled" && <button type="button" className="btn" disabled={!!act.busy} onClick={() => void disable()}>Disable</button>}
          <button type="button" className="btn ghost" disabled={!!act.busy} onClick={onClose}>Close</button>
        </>
      )}>
      <div className="ext-chips">
        <ChipEl c={{ label: s.status, tone: SKILL_STATUS_TONE[s.status], title: s.reason }} />
        <Chips chips={skillScopeChips(s)} />
        <Chips chips={warns} />
      </div>
      <InlineError message={loadErr ?? act.error} />
      {!d && !loadErr && <span className="skeleton-lines wide" role="status" aria-label="Loading skill"><i /><i /><i /></span>}
      {s.description && <p className="ext-desc">{s.description}</p>}
      {s.reason && <p className="muted small">{s.reason}</p>}
      {s.shadowedBy && <p className="muted small">Hidden by the skill of the same name in {s.shadowedBy}. It cannot be enabled.</p>}
      {review && s.status === "disabled" && (
        <Banner tone="warn">{s.overridesBuiltin ? "This skill overrides a built-in skill, so it is off until reviewed." : isClaudeFolderSkill(s) ? "This skill comes from a Claude Code folder and is off by default." : "This skill comes from the project folder, so it is shared repository content."} Read the whole SKILL.md below. Approving pins this exact file: if it changes later, the skill turns off again.</Banner>
      )}
      {s.changed && <Banner tone="warn">SKILL.md changed since you approved it. Review the current text before enabling it again.</Banner>}
      {d && (
        <>
          {(d.warnings?.length || d.unsupported?.length) ? (
            <Section title="Warnings">
              <ul className="ext-list">
                {d.warnings?.map((w, i) => <li key={`w${i}`}>{w}</li>)}
                {d.unsupported?.length ? <li>Ignored by this app: <span className="mono">{d.unsupported.join(", ")}</span></li> : null}
              </ul>
            </Section>
          ) : null}
          <Section title="Where it lives">
            <dl className="ext-meta">
              <dt>Folder</dt><dd className="mono">{d.dir ?? d.file ?? ""}</dd>
              <dt>SKILL.md</dt><dd>{formatSize(d.sizeBytes)}</dd>
              <dt>sha256</dt><dd className="mono" title={d.sha256}>{shortHash(d.sha256)}</dd>
            </dl>
          </Section>
          <Section title={`Files (${d.files?.length ?? 0})`} hint="Only listed here. Their contents are never read until the model asks for one.">
            {d.files?.length ? <ul className="ext-files">{d.files.map((f) => <li key={f.path}><span className="mono ellipsis">{f.path}</span><span className="muted small">{formatSize(f.size)}</span></li>)}</ul> : <p className="muted small">No other files.</p>}
          </Section>
          <Section title="SKILL.md">
            <div className="ext-body" tabIndex={0} role="region" aria-label="SKILL.md text"><Markdown text={d.body || "(empty)"} /></div>
          </Section>
        </>
      )}
    </Drawer>
  );
}

function SkillList({ items, label, sel, busy, onOpen, onToggle }: { items: SkillInfo[]; label: string; sel: SkillInfo | null; busy: string | null; onOpen: (s: SkillInfo) => void; onToggle: (s: SkillInfo) => void }) {
  return (
    <Table caption={label} className="ext-table">
      <thead><tr><th scope="col">Skill</th><th scope="col">Scope and review</th><th scope="col">Status</th><th scope="col">Enabled</th></tr></thead>
      <tbody>{items.map((s) => {
        const toggleable = skillCanToggle(s);
        const review = skillNeedsReview(s);
        return <tr key={key(s)} aria-selected={sel ? key(sel) === key(s) : undefined}>
          <td><button type="button" className="task-open" onClick={() => onOpen(s)} aria-label={`${review ? "Review" : "Details for"} ${s.name}`}><span className="card-title">{s.name}</span><span className="muted small ext-clamp">{s.description}</span>{s.status === "disabled" && s.reason && <span className="muted small">{s.reason}</span>}</button></td>
          <td><div className="ext-chips"><Chips chips={skillScopeChips(s)} /><Chips chips={skillWarningChips(s)} /></div></td>
          <td><ChipEl c={{ label: s.status, tone: SKILL_STATUS_TONE[s.status], title: s.reason }} icon={review && s.status === "disabled" ? <LockIcon size={12} /> : undefined} /></td>
          <td>{toggleable && review && s.status === "disabled" ? <button type="button" className="btn small" aria-label={`Review and enable ${s.name}`} onClick={() => onOpen(s)}>Review &amp; enable</button> : <Switch on={s.status === "enabled"} disabled={!toggleable || busy === key(s)} label={`${s.status === "enabled" ? "Disable" : "Enable"} ${s.name}`} title={!toggleable ? (s.reason ?? `This skill is ${s.status}`) : undefined} onChange={() => onToggle(s)} />}</td>
        </tr>;
      })}</tbody>
    </Table>
  );
}

export function SkillsTab({ r, onChanged }: { r: RequestState<SkillsList>; onChanged: () => void }) {
  const tp = useTransport();
  const [q, setQ] = useState("");
  const [adding, setAdding] = useState(false);
  const [sel, setSel] = useState<SkillInfo | null>(null);
  const act = useAction();
  const list = useMemo(() => filterSkills(r.data?.skills ?? [], q), [r.data, q]);
  const groups = useMemo(() => splitSkillGroups(list), [list]);

  const toggle = (s: SkillInfo) => {
    if (s.status === "enabled") void act.run(key(s), async () => { await tp.request("skills.disable", { name: s.name }); onChanged(); });
    else if (skillNeedsReview(s)) setSel(s);
    else void act.run(key(s), async () => { await tp.request("skills.enable", { name: s.name }); onChanged(); });
  };

  return (
    <div className="ext-tab">
      <Banner>Project skills are off until you approve them. Skills can only run scripts through the normal, permission-gated terminal.</Banner>
      <Dialog open={adding} title="Add a project skill" onClose={() => setAdding(false)} className="ext-managed-dialog"
        description="Project skills are created as files in your workspace."
        footer={<button type="button" className="btn primary" onClick={() => setAdding(false)}>Done</button>}>
        <ol className="ext-list">
          <li>Write its goal and reusable instructions in <code>.coatcard/skills/&lt;name&gt;/SKILL.md</code>. Add <code>name</code> and <code>description</code> in the front matter.</li>
          <li>Refresh Extensions, open the skill, and review the file and warnings before enabling. Approval is tied to the reviewed file, not a tool grant.</li>
          <li>When enabled and available for manual use, choose <code>/skill:&lt;name&gt;</code> in Chat. Normal tool permissions still apply.</li>
        </ol>
      </Dialog>
      <RequestStatus r={r} what="skills" />
      {r.data && (
        <div className={`art-layout${sel ? " has-drawer" : ""}`}>
          <div className="art-main">
            <div className="art-toolbar ext-list-toolbar"><SearchBox value={q} onChange={setQ} label="Search skills" placeholder="Search skills by name or description" /><button type="button" className="btn" onClick={() => setAdding(true)}>Add a skill</button></div>
            <InlineError message={act.error} />
            {r.data.skills.length === 0
              ? <EmptyCard icon={BookIcon} title="No skills found">Add a folder with a SKILL.md to .coatcard/skills in your project, or to your user skills folder, then refresh.</EmptyCard>
              : list.length === 0 ? <p className="empty-note">No skill matches “{q}”.</p>
              : (
                <>
                  {groups.main.length > 0 && <SkillList items={groups.main} label="Skills" sel={sel} busy={act.busy} onOpen={setSel} onToggle={toggle} />}
                  {groups.claude.length > 0 && (
                    <section className="ext-group" aria-labelledby="ext-claude-h">
                      <h3 id="ext-claude-h" className="ext-group-h">From Claude Code folders (off by default)</h3>
                      <p className="muted small">Skills found in .claude/skills folders. They stay off until you read and approve each one, the same as project skills.</p>
                      <SkillList items={groups.claude} label="Skills from Claude Code folders" sel={sel} busy={act.busy} onOpen={setSel} onToggle={toggle} />
                    </section>
                  )}
                </>
              )}
            <details className="ext-more">
              <summary>Folders{r.data.warnings.length ? ` and ${r.data.warnings.length} warning${r.data.warnings.length === 1 ? "" : "s"}` : ""}</summary>
              {r.data.roots.length > 0 && <ul className="ext-list">{r.data.roots.map((x) => <li key={x.source}><b>{x.source}</b> <span className="mono muted">{x.dir}</span></li>)}</ul>}
              {r.data.warnings.length > 0 && <ul className="ext-list warn">{r.data.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>}
            </details>
          </div>
          {sel && <SkillReview target={sel} onClose={() => setSel(null)} onDone={() => { setSel(null); onChanged(); }} />}
        </div>
      )}
    </div>
  );
}
