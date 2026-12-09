import { useMemo } from "react";
import { ChevronDown, CodeIcon, DocIcon, FileIcon, ImageIcon, ListIcon, MarkdownIcon, PdfIcon, SlidesIcon, TableIcon } from "../../components/Icons.js";
import { ChevronRightIcon, CollapseAllIcon, ExpandAllIcon } from "../icons.js";
import { useRequest } from "../../hooks/useTransport.js";
import { ART_COLOR, ART_LABEL, ART_TYPES, artType, filterByTypes, searchArtifacts, sortArtifacts, typeCounts, type ArtType, type SortKey } from "../../lib/artifacts.js";
import { buildTree, dirPaths, flattenTree, hasFolders } from "../../lib/sidebar/artifactTree.js";
import { intents, useDataRev, useIntents } from "../../lib/sidebar/intents.js";
import type { ArtifactInfo } from "../../lib/types.js";
import { useApp } from "../appContext.js";
import { useArtifactTypes } from "../artifactFilter.js";
import { useWorkbench } from "../useWorkbench.js";
import { EmptyNote, Highlight, SearchBox, SkeletonRows, ViewChrome, VirtualList, useViewState, type VRow } from "./parts.js";

const VIEW = "artifacts";
const ICON = { doc: DocIcon, slides: SlidesIcon, sheet: TableIcon, pdf: PdfIcon, image: ImageIcon, code: CodeIcon, md: MarkdownIcon, other: FileIcon } as const;

type Row = VRow & { depth: number } & ({ dir: { path: string; name: string; count: number; open: boolean }; file?: undefined } | { file: ArtifactInfo; dir?: undefined });

export function ArtifactsSideBar() {
  const { ws } = useApp();
  const wb = useWorkbench();
  const { selArtifact } = useIntents();
  const rev = useDataRev("artifacts");
  const r = useRequest<ArtifactInfo[]>("artifacts.list", undefined, [rev]);
  const [q, setQ] = useViewState(VIEW, "q", "");
  const [sort, setSort] = useViewState<SortKey>(VIEW, "sort", "newest", true);
  const [tree, setTree] = useViewState(VIEW, "tree", true, true);
  const [typesOpen, setTypesOpen] = useViewState(VIEW, "typesOpen", true, true);
  const [collapsed, setCollapsed] = useViewState<string[]>(VIEW, "collapsed", []);
  const [types, setTypes] = useArtifactTypes();

  const all = r.data ?? [];
  const counts = useMemo(() => typeCounts(all), [all]);
  const shown = useMemo(() => sortArtifacts(filterByTypes(searchArtifacts(all, q), types), sort), [all, q, types, sort]);
  const nodes = useMemo(() => buildTree(shown, ws.workspace?.cwd), [shown, ws.workspace?.cwd]);
  const useTree = tree && hasFolders(nodes);
  const collapsedSet = useMemo(() => new Set(q.trim() ? [] : collapsed), [collapsed, q]);
  const rows = useMemo<Row[]>(() => {
    if (!useTree) return shown.map((a) => ({ key: `f:${a.path}`, depth: 0, file: a }));
    return flattenTree(nodes, collapsedSet).map(({ node, depth }): Row => node.kind === "dir"
      ? { key: `d:${node.path}`, depth, dir: { path: node.path, name: node.name, count: node.count, open: !collapsedSet.has(node.path) } }
      : { key: `f:${node.path}`, depth, file: node.artifact });
  }, [useTree, shown, nodes, collapsedSet]);

  const open = (a: ArtifactInfo, preview = true) => { wb.navigate("artifacts"); intents.selectArtifact(a.path, preview); };
  const toggleDir = (path: string, want?: boolean) => setCollapsed((c) => { const has = c.includes(path); const close = want === undefined ? !has : !want; return close === has ? c : close ? [...c, path] : c.filter((x) => x !== path); });
  const toggleType = (t: ArtType) => setTypes((s) => { const n = new Set(s); if (n.has(t)) n.delete(t); else n.add(t); return n; });
  const present = ART_TYPES.filter((t) => counts[t]);
  const allDirs = useMemo(() => dirPaths(nodes), [nodes]);

  return (
    <ViewChrome id={VIEW} title="Artifacts" loading={r.loading && !r.data}
      actions={[
        { id: "tree", label: tree ? "Show as flat list" : "Group by folder", icon: <ListIcon size={16} />, pressed: tree, onClick: () => setTree(!tree) },
        ...(useTree ? [
          { id: "expand", label: "Expand all folders", icon: <ExpandAllIcon size={16} />, onClick: () => setCollapsed([]) },
          { id: "collapse", label: "Collapse all folders", icon: <CollapseAllIcon size={16} />, onClick: () => setCollapsed(allDirs) },
        ] : []),
      ]}>
      <div className="sb-top">
        <SearchBox value={q} onChange={setQ} label="Search artifacts" placeholder="Search files" />
        <label className="sb-select"><span>Sort</span>
          <select aria-label="Sort artifacts" value={sort} onChange={(e) => setSort(e.target.value as SortKey)}>
            <option value="newest">Newest</option><option value="name">Name</option><option value="size">Size</option>
          </select>
        </label>
        {present.length > 0 && (
          <div className="sb-types">
            <div className="sb-disclose-row">
              <button type="button" className="sb-disclose" aria-expanded={typesOpen} onClick={() => setTypesOpen(!typesOpen)}>
                {typesOpen ? <ChevronDown size={14} /> : <ChevronRightIcon size={14} />}<span>Types</span>
              </button>
              {types.size > 0 && <button type="button" className="sb-link" onClick={() => setTypes(new Set())}>Clear ({types.size})</button>}
            </div>
            {typesOpen && (
              <ul className="sb-checks" aria-label="Filter by type">
                {present.map((t) => (
                  <li key={t}>
                    <label className="sb-check" style={{ ["--art" as string]: ART_COLOR[t] }}>
                      <input type="checkbox" checked={types.has(t)} onChange={() => toggleType(t)} />
                      <span className="sb-swatch" aria-hidden="true" /><span className="grow ellipsis">{ART_LABEL[t]}</span><span className="sb-count">{counts[t]}</span>
                    </label>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        <div className="sb-count" role="status" aria-live="polite">{all.length === 0 ? "" : shown.length === all.length ? `${all.length} file${all.length === 1 ? "" : "s"}` : `${shown.length} of ${all.length} files`}</div>
      </div>
      {r.loading && !r.data ? <SkeletonRows />
        : r.unsupported ? <EmptyNote>Artifacts are not available in this backend version yet.</EmptyNote>
        : r.error && !r.data ? <EmptyNote>Could not load artifacts: {r.error}</EmptyNote>
        : all.length === 0 ? <EmptyNote>No artifacts yet. Ask for a PDF, deck, spreadsheet or document and it will show up here.</EmptyNote>
        : shown.length === 0 ? <EmptyNote>No files match the search or type filters.</EmptyNote>
        : (
          <VirtualList<Row> viewId={VIEW} rows={rows} label="Artifacts" role={useTree ? "tree" : "listbox"} selectedKey={selArtifact ? `f:${selArtifact}` : null}
            onActivate={(row) => { if (row.dir) toggleDir(row.dir.path); else if (row.file) open(row.file); }}
            onRowKey={(e, row) => {
              if (row.dir) {
                if (e.key === "ArrowRight") { toggleDir(row.dir.path, true); return true; }
                if (e.key === "ArrowLeft") { toggleDir(row.dir.path, false); return true; }
                return false;
              }
              return false;
            }}
            renderRow={(row) => {
              const pad = { paddingLeft: `calc(var(--s-2) + ${row.depth} * var(--s-3))` };
              if (row.dir) {
                const d = row.dir;
                return (
                  <span className="row-inner" style={pad} aria-expanded={d.open}>
                    <span className="row-chev">{d.open ? <ChevronDown size={14} /> : <ChevronRightIcon size={14} />}</span>
                    <span className="row-title"><Highlight text={d.name} query={q} /></span>
                    <span className="row-meta">{d.count}</span>
                  </span>
                );
              }
              const a = row.file!;
              const t = artType(a), Icon = ICON[t];
              return (
                <span className="row-inner" style={pad}>
                  <span className="row-ic" style={{ color: ART_COLOR[t] }} aria-hidden="true"><Icon size={14} /></span>
                  <span className="row-title" title={a.path}><Highlight text={a.name} query={q} /></span>
                </span>
              );
            }} />
        )}
    </ViewChrome>
  );
}
