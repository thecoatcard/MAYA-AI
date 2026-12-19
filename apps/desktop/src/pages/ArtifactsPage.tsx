import { useArtifactTypes } from "../workbench/artifactFilter.js";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { PageShell, RefreshButton, RequestStatus } from "../components/PageShell.js";
import { AlertIcon, CodeIcon, DocIcon, ExternalIcon, EyeIcon, FileIcon, GridIcon, ImageIcon, InboxIcon, ListIcon, MarkdownIcon, PdfIcon, PencilIcon, SearchIcon, SlidesIcon, TableIcon, TrashIcon } from "../components/Icons.js";
import { ConfirmDialog } from "../components/ConfirmDialog.js";
import { formatSize, timeAgo } from "../lib/format.js";
import { getFlip, gsap, prefersReducedMotion } from "../lib/motion.js";
import { startPathDrag } from "../lib/dragPath.js";
import { ART_COLOR, ART_KIND, ART_LABEL, ART_TYPES, artType, artifactRowShortcut, ownsArtifactRename, filterByTypes, renamedPath, searchArtifacts, sortArtifacts, trashNote, typeCounts, validateName, withRenamed, withoutPath, type ArtType, type SortKey } from "../lib/artifacts.js";
import { useRequest, useTransport } from "../hooks/useTransport.js";
import type { ArtifactInfo } from "../lib/types.js";
import { bumpData, intents, useDataRev, useIntents } from "../lib/sidebar/intents.js";
import { flash as flashEl } from "../workbench/usePageIntents.js";
import { notify } from "../lib/workbench/notify.js";
import { artifactScope, openPreview, updateArtifactPath } from "../lib/workbench/bus.js";
import { Button, EmptyState, IconButton, Input, Select, Table } from "../ui/index.js";

const ICON = { doc: DocIcon, slides: SlidesIcon, sheet: TableIcon, pdf: PdfIcon, image: ImageIcon, code: CodeIcon, md: MarkdownIcon, other: FileIcon } as const;
const msg = (e: unknown) => String((e as any)?.message ?? e ?? "Something went wrong.");

/** FLIP helper: call capture() right before a list change; the next layout pass animates the remaining items into place. */
function useFlipList(ref: React.RefObject<HTMLElement | null>, dep: unknown) {
  const state = useRef<unknown>(null);
  const capture = useCallback(() => {
    const F = getFlip(), el = ref.current;
    state.current = F && el && !prefersReducedMotion() ? F.getState(Array.from(el.children) as HTMLElement[]) : null;
  }, [ref]);
  useLayoutEffect(() => {
    const F = getFlip(), el = ref.current, s = state.current;
    state.current = null;
    if (!F || !el || !s) return;
    F.from(s as never, { targets: Array.from(el.children), duration: 0.38, ease: "power2.out", scale: false, nested: false } as never);
  }, [dep, ref]);
  return capture;
}

function ArtifactItem({ a, view, editing, error, onPreview, onOpen, onStartRename, onRename, onCancelRename, onDelete, canOpen, selected }: {
  a: ArtifactInfo; view: "grid" | "list"; editing: boolean; error: string | null; canOpen: boolean; selected: boolean;
  onPreview: () => void; onOpen: () => void; onStartRename: () => void; onRename: (name: string) => void; onCancelRename: () => void; onDelete: () => void;
}) {
  const t = artType(a);
  const Icon = ICON[t];
  const [name, setName] = useState(a.name);
  const input = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    if (!editing) return;
    done.current = false; setName(a.name);
    const el = input.current;
    if (el) { el.focus(); const dot = a.name.lastIndexOf("."); el.setSelectionRange(0, dot > 0 ? dot : a.name.length); }
  }, [editing, a.name]);
  const commit = () => { if (!done.current) onRename(name); };
  const key = (e: KeyboardEvent<HTMLLIElement>) => {
    const action = artifactRowShortcut(e.key, editing, e.target as HTMLElement);
    if (!action) return;
    e.preventDefault();
    if (action === "rename") onStartRename(); else onDelete();
  };
  return (
    <li className={`card artifact art-${view}${selected ? " selected" : ""}`} data-path={a.path} style={{ ["--art" as string]: ART_COLOR[t] }} onKeyDown={key} draggable={!editing} onDragStart={(e) => startPathDrag(e, a.path)}>
      <span className="art-icon" aria-hidden="true"><Icon size={view === "grid" ? 26 : 20} /></span>
      <div className="art-text">
        {editing ? (
          <>
            <input ref={input} className="art-rename" aria-label={`New name for ${a.name}`} aria-invalid={!!error} aria-describedby={error ? `err-${a.path}` : undefined} value={name} maxLength={200}
              onChange={(e) => setName(e.target.value)} onBlur={() => { if (!error) commit(); }}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); commit(); } if (e.key === "Escape") { e.stopPropagation(); done.current = true; onCancelRename(); } }} />
            {error && <span id={`err-${a.path}`} className="art-err" role="alert">{error}</span>}
          </>
        ) : (
          <button type="button" className="art-name" onClick={onPreview} title={`${a.path}\nClick to preview`}>{a.name}</button>
        )}
        <span className="art-meta muted small"><span className="art-kind">{ART_KIND[t]}</span>{a.size !== undefined ? ` · ${formatSize(a.size)}` : ""}{a.modifiedAt ? ` · ${timeAgo(a.modifiedAt)}` : ""}</span>
      </div>
      <div className="art-actions" role="group" aria-label={`Actions for ${a.name}`}>
        <IconButton size="sm" icon={<ExternalIcon size={15} />} onClick={onOpen} disabled={!canOpen} aria-label={`Open ${a.name}`} />
        <IconButton size="sm" icon={<EyeIcon size={15} />} onClick={onPreview} aria-label={`Preview ${a.name}`} />
        <IconButton size="sm" icon={<PencilIcon size={15} />} onClick={onStartRename} aria-label={`Rename ${a.name}`} shortcut={["F2"]} />
        <IconButton size="sm" variant="danger-ghost" icon={<TrashIcon size={15} />} onClick={onDelete} aria-label={`Delete ${a.name}`} shortcut={["Del"]} />
      </div>
    </li>
  );
}

function ArtifactTableRow({ a, editing, error, onPreview, onOpen, onStartRename, onRename, onCancelRename, onDelete, canOpen, selected }: {
  a: ArtifactInfo; editing: boolean; error: string | null; canOpen: boolean; selected: boolean;
  onPreview: () => void; onOpen: () => void; onStartRename: () => void; onRename: (name: string) => void; onCancelRename: () => void; onDelete: () => void;
}) {
  const t = artType(a), Icon = ICON[t];
  const [name, setName] = useState(a.name);
  const input = useRef<HTMLInputElement>(null);
  const cancelled = useRef(false);
  useEffect(() => { if (editing) { cancelled.current = false; setName(a.name); input.current?.focus(); } }, [editing, a.name]);
  const commit = () => { if (cancelled.current) return; if (name.trim() === a.name) onCancelRename(); else onRename(name); };
  return (
    <tr data-path={a.path} className={selected ? "selected" : undefined} style={{ ["--art" as string]: ART_COLOR[t] }} onKeyDown={(e) => { const action = artifactRowShortcut(e.key, editing, e.target as HTMLElement); if (!action) return; e.preventDefault(); if (action === "rename") onStartRename(); else onDelete(); }}>
      <td><div className="art-table-name"><Icon size={16} aria-hidden="true" />{editing
        ? <span><Input ref={input} aria-label={`New name for ${a.name}`} value={name} maxLength={200} invalid={!!error} onChange={(e) => setName(e.target.value)} onBlur={() => { if (!error) commit(); }} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); commit(); } if (e.key === "Escape") { e.stopPropagation(); cancelled.current = true; onCancelRename(); } }} />{error && <span className="art-err" role="alert">{error}</span>}</span>
        : <button type="button" className="art-name" onClick={onPreview}>{a.name}</button>}</div></td>
      <td>{ART_KIND[t]}</td>
      <td className="ui-num">{a.size === undefined ? "—" : formatSize(a.size)}</td>
      <td>{a.modifiedAt ? timeAgo(a.modifiedAt) : "—"}</td>
      <td><div className="art-actions" role="group" aria-label={`Actions for ${a.name}`}>
        <IconButton size="sm" icon={<ExternalIcon size={15} />} onClick={onOpen} disabled={!canOpen} aria-label={`Open ${a.name}`} />
        <IconButton size="sm" icon={<EyeIcon size={15} />} onClick={onPreview} aria-label={`Preview ${a.name}`} />
        <IconButton size="sm" icon={<PencilIcon size={15} />} onClick={onStartRename} aria-label={`Rename ${a.name}`} shortcut={["F2"]} />
        <IconButton size="sm" variant="danger-ghost" icon={<TrashIcon size={15} />} onClick={onDelete} aria-label={`Delete ${a.name}`} shortcut={["Del"]} />
      </div></td>
    </tr>
  );
}

export function ArtifactsPage() {
  const tp = useTransport();
  const rev = useDataRev("artifacts"); // the side bar renames / deletes too
  const r = useRequest<ArtifactInfo[]>("artifacts.list", undefined, [rev]);
  const canOpen = typeof window !== "undefined" && !!window.coatcard?.openPath;
  const [view, setView] = useState<"grid" | "list">(() => { try { return localStorage.getItem("coatcard.artView") === "list" ? "list" : "grid"; } catch { return "grid"; } });
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<SortKey>("newest");
  const [types, setTypes] = useArtifactTypes();
  const [editing, setEditing] = useState<string | null>(null);
  const [editErr, setEditErr] = useState<string | null>(null);
  const editOwner = useRef<symbol | null>(null);
  const startRename = (path: string) => { editOwner.current = Symbol(path); setEditErr(null); setEditing(path); };
  const cancelRename = () => { editOwner.current = null; setEditing(null); setEditErr(null); };
  const [confirm, setConfirm] = useState<ArtifactInfo | null>(null);
  const [note, setNote] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const main = useRef<HTMLDivElement>(null);
  const pending = useRef(new Set<string>());
  const all = r.data ?? [];
  // The side bar asked for a file: preview it (when asked) and bring its card into view.
  const { artifact: artIntent, selArtifact } = useIntents();
  const handledIntent = useRef(0);
  useEffect(() => {
    if (!artIntent || !r.data || handledIntent.current === artIntent.nonce) return;
    const a = r.data.find((x) => x.path === artIntent.path);
    if (!a) return;
    handledIntent.current = artIntent.nonce;
    if (artIntent.preview) openPreview(a.path);
    const row = Array.from(main.current?.querySelectorAll<HTMLElement>("[data-path]") ?? []).find((el) => el.dataset.path === a.path);
    row?.scrollIntoView?.({ block: "nearest" });
    flashEl(row);
  }, [artIntent, r.data]);
  const counts = useMemo(() => typeCounts(all), [all]);
  const filtered = useMemo(() => sortArtifacts(filterByTypes(searchArtifacts(all, q), types), sort), [all, q, types, sort]);
  const pinned = artIntent?.path === selArtifact && !filtered.some((file) => file.path === selArtifact)
    ? all.find((file) => file.path === selArtifact) : undefined;
  const shown = pinned ? [pinned, ...filtered] : filtered;
  const capture = useFlipList(list, shown.map((a) => a.path).join("|"));
  const flash = useCallback((tone: "ok" | "bad", text: string) => { if (tone === "ok") notify.push({ text, tone: "ok", key: "artifact" }); else setNote({ tone, text }); }, []);
  useEffect(() => { if (!note) return; const h = setTimeout(() => setNote(null), 7000); return () => clearTimeout(h); }, [note]);
  useEffect(() => { try { localStorage.setItem("coatcard.artView", view); } catch { /* storage unavailable */ } }, [view]);

  const open = useCallback(async (a: ArtifactInfo) => {
    try { await window.coatcard?.openPath?.(a.path); } catch (e) { flash("bad", `Could not open ${a.name}: ${msg(e)}`); }
  }, [flash]);

  const rename = async (a: ArtifactInfo, raw: string) => {
    const scope = artifactScope();
    const next = raw.trim();
    if (next === a.name) { cancelRename(); return; }
    const bad = validateName(a.name, next);
    if (bad) { setEditErr(bad); return; }
    const key = `${scope}:${a.path}`;
    if (pending.current.has(key)) return;
    pending.current.add(key);
    const editor = editOwner.current;
    const stillEditing = () => ownsArtifactRename(editOwner.current, editor, artifactScope(), scope);
    setEditErr(null);
    try {
      const res = await tp.request<{ ok: boolean; path: string; name: string }>("artifacts.rename", { path: a.path, newName: next });
      if (scope !== artifactScope()) return;
      if (!res?.ok) throw new Error("Rename did not complete.");
      if (stillEditing()) cancelRename();
      const guess = renamedPath(a.path, next);
      capture();
      r.setData((l) => withRenamed(l ?? [], a.path, res.name || next, res.path || guess));
      updateArtifactPath(a.path, res.path || guess, scope);
      flash("ok", `Renamed to ${res?.name ?? next}.`);
      bumpData("artifacts");
    } catch (e) {
      if (scope !== artifactScope()) return;
      const message = `Could not rename ${a.name}: ${msg(e)}. Your proposed name was kept if this editor is still open. Press Enter to retry.`;
      if (stillEditing()) setEditErr(message); else flash("bad", `Could not rename ${a.name}: ${msg(e)}`);
    } finally {
      pending.current.delete(key);
    }
  };

  const exit = (path: string) => new Promise<void>((resolve) => {
    const li = list.current && Array.from(list.current.children).find((c) => (c as HTMLElement).dataset.path === path) as HTMLElement | undefined;
    if (!li || prefersReducedMotion()) { resolve(); return; }
    gsap.to(li, { autoAlpha: 0, scale: 0.94, duration: 0.22, ease: "power2.in", onComplete: resolve });
  });

  const del = async (a: ArtifactInfo) => {
    const scope = artifactScope();
    const key = `${scope}:${a.path}`;
    if (pending.current.has(key)) return;
    pending.current.add(key);
    setConfirm(null);
    try {
      const result = await tp.request<{ ok: boolean }>("artifacts.delete", { path: a.path });
      if (scope !== artifactScope()) return;
      if (!result?.ok) throw new Error("Deletion did not complete.");
      await exit(a.path);
      if (scope !== artifactScope()) return;
      capture();
      r.setData((l) => withoutPath(l ?? [], a.path));
      updateArtifactPath(a.path, null, scope);
      flash("ok", `${a.name} was moved to .coatcard/trash in your folder.`);
      bumpData("artifacts");
    } catch (e) {
      if (scope === artifactScope()) flash("bad", `Could not delete ${a.name}: ${msg(e)}`);
    } finally { pending.current.delete(key); }
  };

  const toggleType = (t: ArtType) => { capture(); setTypes((s) => { const n = new Set(s); if (n.has(t)) n.delete(t); else n.add(t); return n; }); };
  const present = ART_TYPES.filter((t) => counts[t]);

  return (
    <PageShell title="Artifacts" subtitle="Files created in the working folder. Rename or delete here and the real files change." actions={<RefreshButton onClick={r.reload} />} wide>
      <RequestStatus r={r} what="artifacts" />
      {r.data && (all.length === 0
        ? <EmptyState icon={<InboxIcon size={20} />} title="No artifacts yet" text="Ask for a PDF, deck, spreadsheet or document and it will show up here." />
        : (
          <div className="art-layout">
            <div className="art-main" ref={main}>
              <div className="art-toolbar" role="search">
                <Input type="search" aria-label="Search artifacts" placeholder="Search files" value={q} leading={<SearchIcon size={15} />} onChange={(e) => { capture(); setQ(e.target.value); }} wrapperClassName="art-search" />
                <label className="art-sort"><span className="muted small">Sort</span>
                  <Select aria-label="Sort artifacts" value={sort} onChange={(e) => { capture(); setSort(e.target.value as SortKey); }}>
                    <option value="newest">Newest</option><option value="name">Name</option><option value="size">Size</option>
                  </Select>
                </label>
                <div className="view-toggle" role="group" aria-label="View">
                  <button type="button" aria-pressed={view === "grid"} aria-label="Grid view" title="Grid" onClick={() => { capture(); setView("grid"); }}><GridIcon size={16} /></button>
                  <button type="button" aria-pressed={view === "list"} aria-label="List view" title="List" onClick={() => { capture(); setView("list"); }}><ListIcon size={16} /></button>
                </div>
              </div>
              <div className="filter-chips" role="group" aria-label="Filter by type">
                {present.map((t) => (
                  <button key={t} type="button" className={`fchip${types.has(t) ? " on" : ""}`} aria-pressed={types.has(t)} style={{ ["--art" as string]: ART_COLOR[t] }} onClick={() => toggleType(t)}>
                    <span className="fchip-dot" aria-hidden="true" />{ART_LABEL[t]} <span className="fchip-n">{counts[t]}</span>
                  </button>
                ))}
                {types.size > 0 && <button type="button" className="fchip clear" onClick={() => { capture(); setTypes(new Set()); }}>Clear</button>}
              </div>
              {note && <p className={`art-note ${note.tone}`} role={note.tone === "bad" ? "alert" : "status"}>{note.tone === "bad" ? <AlertIcon size={14} /> : null}{note.text}</p>}
              {pinned && <p className="muted small" role="status">Showing {pinned.name} from the sidebar outside the current filters.</p>}
              {shown.length === 0
                ? <EmptyState icon={<SearchIcon size={20} />} title="No files match" text="Try a different search or clear the type filters." action={<Button size="sm" onClick={() => { setQ(""); setTypes(new Set()); }}>Clear filters</Button>} />
                : view === "grid" ? (
                  <ul ref={list} className="grid art-grid" aria-label="Artifacts">
                    {shown.map((a) => <ArtifactItem key={a.path} a={a} view="grid" canOpen={canOpen} selected={selArtifact === a.path}
                      editing={editing === a.path} error={editing === a.path ? editErr : null}
                      onPreview={() => { intents.setSelArtifact(a.path); openPreview(a.path); }} onOpen={() => void open(a)}
                      onStartRename={() => startRename(a.path)} onRename={(n) => void rename(a, n)} onCancelRename={cancelRename} onDelete={() => setConfirm(a)} />)}
                  </ul>
                ) : (
                  <Table caption="Artifacts" className="art-table"><thead><tr><th scope="col">Name</th><th scope="col">Kind</th><th scope="col" className="ui-num">Size</th><th scope="col">Modified</th><th scope="col">Actions</th></tr></thead><tbody>
                    {shown.map((a) => <ArtifactTableRow key={a.path} a={a} canOpen={canOpen} selected={selArtifact === a.path} editing={editing === a.path} error={editing === a.path ? editErr : null}
                      onPreview={() => { intents.setSelArtifact(a.path); openPreview(a.path); }} onOpen={() => void open(a)}
                      onStartRename={() => startRename(a.path)} onRename={(n) => void rename(a, n)} onCancelRename={cancelRename} onDelete={() => setConfirm(a)} />)}
                  </tbody></Table>
                )}
            </div>
          </div>
        ))}
      {confirm && (
        <ConfirmDialog title="Delete this file?" confirmLabel="Delete file" onConfirm={() => void del(confirm)} onCancel={() => setConfirm(null)}>
          <p><b>{confirm.name}</b> will be removed from your working folder. {trashNote}</p>
        </ConfirmDialog>
      )}
    </PageShell>
  );
}

