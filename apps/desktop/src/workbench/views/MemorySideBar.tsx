import { useMemo } from "react";
import { BookIcon, BrainIcon } from "../../components/Icons.js";
import { useRequest } from "../../hooks/useTransport.js";
import { timeAgo } from "../../lib/format.js";
import { filterMemories, sortMemories, sourceLabel, type Memory } from "../../lib/memories.js";
import { intents, useDataRev, useIntents } from "../../lib/sidebar/intents.js";
import { useWorkbench } from "../useWorkbench.js";
import { Chips, EmptyNote, Highlight, SearchBox, SkeletonRows, ViewChrome, VirtualList, useViewState, type VRow } from "./parts.js";

const VIEW = "memory";
type Row = VRow & { m?: Memory; notes?: true };

export function MemorySideBar() {
  const wb = useWorkbench();
  const rev = useDataRev("memory");
  const r = useRequest<{ memories: Memory[] }>("memory.list", undefined, [rev]);
  const { memory: sel } = useIntents();
  const [q, setQ] = useViewState(VIEW, "q", "");
  const [tag, setTag] = useViewState(VIEW, "tag", "all", true);
  const all = useMemo(() => sortMemories(r.data?.memories ?? []), [r.data]);
  const tags = useMemo(() => { const c = new Map<string, number>(); for (const m of all) for (const t of m.tags ?? []) c.set(t, (c.get(t) ?? 0) + 1); return [...c].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])); }, [all]);
  const activeTag = tag === "all" || tags.some(([t]) => t === tag) ? tag : "all";
  const shown = useMemo(() => filterMemories(all, q).filter((m) => activeTag === "all" || (m.tags ?? []).includes(activeTag)), [all, q, activeTag]);
  const rows = useMemo<Row[]>(() => [{ key: "notes", header: false, notes: true }, { key: "h:mem", header: true }, ...shown.map((m) => ({ key: `m:${m.id}`, m }))], [shown]);

  const openMemory = (m: Memory) => { wb.navigate("memory"); intents.selectMemory(m.id); };
  const openNotes = () => { wb.navigate("memory"); intents.scrollTo("mem-notes"); };
  const loading = r.loading && !r.data;
  return (
    <ViewChrome id={VIEW} title="Memory" loading={loading}>
      <div className="sb-top">
        <SearchBox value={q} onChange={setQ} label="Search memories" />
        {tags.length > 0 && <Chips label="Filter by tag" value={activeTag} onChange={setTag} items={[{ id: "all", label: "All" }, ...tags.slice(0, 12).map(([t, n]) => ({ id: t, label: `#${t}`, count: n }))]} />}
        <div className="sb-count" role="status" aria-live="polite">{all.length === 0 ? "" : shown.length === all.length ? `${all.length} memor${all.length === 1 ? "y" : "ies"}` : `${shown.length} of ${all.length} memories`}</div>
      </div>
      {loading ? <SkeletonRows /> : r.unsupported ? <EmptyNote>Memory is not available in this backend version yet.</EmptyNote>
        : r.error && !r.data ? <EmptyNote>Could not load memories: {r.error}</EmptyNote>
        : (
          <VirtualList<Row> viewId={VIEW} rows={rows} label="Memories" selectedKey={sel ? `m:${sel.id}` : null}
            onActivate={(row) => { if (row.notes) openNotes(); else if (row.m) openMemory(row.m); }}
            renderRow={(row) => {
              if (row.notes) return <><span className="row-ic" aria-hidden="true"><BookIcon size={14} /></span><span className="row-title">Project notes (COATCARD.md)</span></>;
              if (row.header) return <><span className="vh-label">Things I remember</span><span className="vh-n">{shown.length}</span></>;
              const m = row.m!;
              return (
                <>
                  <span className="row-ic" aria-hidden="true" title={m.source === "user" ? "You added this" : "The assistant saved this"}><BrainIcon size={14} /></span>
                  <span className="row-title" title={m.text}><Highlight text={m.text.replace(/\s+/g, " ")} query={q} /></span>
                  <span className="row-meta" title={sourceLabel(m.source)}>{timeAgo(m.createdAt)}</span>
                </>
              );
            }} />
        )}
      {!loading && all.length === 0 && !r.error && <EmptyNote>Nothing remembered yet. Tell the assistant &ldquo;remember that &hellip;&rdquo; in chat.</EmptyNote>}
      {!loading && all.length > 0 && shown.length === 0 && <EmptyNote>No memories match.</EmptyNote>}
    </ViewChrome>
  );
}
