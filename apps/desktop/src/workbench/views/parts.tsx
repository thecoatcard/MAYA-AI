import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { viewState } from "../../lib/sidebar/viewState.js";
import { highlightParts } from "../../lib/sidebar/match.js";
import { computeWindow, governingHeader, scrollToReveal, shouldWindow } from "../../lib/sidebar/windowing.js";
import { ClearIcon } from "../icons.js";
import { SearchIcon } from "../../components/Icons.js";

/* ---------------- view state hook ---------------- */

/** `useState` whose value survives switching activities (the side bar view unmounts). `persist` also mirrors it to localStorage. */
export function useViewState<T>(view: string, key: string, def: T, persist = false): [T, (v: T | ((p: T) => T)) => void] {
  const sub = useCallback((fn: () => void) => viewState.subscribe(view, key, fn), [view, key]);
  const value = useSyncExternalStore(sub, () => viewState.get(view, key, def), () => def);
  const set = useCallback((v: T | ((p: T) => T)) => {
    const next = typeof v === "function" ? (v as (p: T) => T)(viewState.get(view, key, def)) : v;
    viewState.set(view, key, next, persist);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, key, persist]);
  return [value, set];
}

/* ---------------- chrome ---------------- */

export interface ChromeAction { id: string; label: string; icon: ReactNode; onClick: () => void; disabled?: boolean; pressed?: boolean }

/** Title row (view title + action icons), thin loading bar, then the body. Every side bar view renders inside this. */
export function ViewChrome({ id, title, actions = [], loading = false, children }: { id: string; title: string; actions?: ChromeAction[]; loading?: boolean; children: ReactNode }) {
  return (
    <div className="sb-view" data-view={id} role="region" aria-label={title}>
      <div className="sb-head">
        <h2 className="sb-title">{title}</h2>
        {actions.length > 0 && <div className="sb-actions" role="toolbar" aria-label={`${title} actions`}>
          {actions.map((a) => (
            <button key={a.id} type="button" className="sb-act" aria-label={a.label} title={a.label} disabled={a.disabled} aria-pressed={a.pressed} onClick={a.onClick}>{a.icon}</button>
          ))}
        </div>}
      </div>
      <div className="sb-loadbar" role={loading ? "progressbar" : undefined} aria-label={loading ? `Loading ${title}` : undefined} aria-hidden={loading ? undefined : true} data-on={loading ? "true" : "false"}><i /></div>
      {children}
    </div>
  );
}

export function SearchBox({ value, onChange, label, placeholder, inputRef }: { value: string; onChange: (v: string) => void; label: string; placeholder?: string; inputRef?: React.Ref<HTMLInputElement> }) {
  return (
    <div className="sb-search">
      <SearchIcon size={14} />
      <input ref={inputRef} type="text" role="searchbox" aria-label={label} placeholder={placeholder ?? label} value={value} spellCheck={false}
        onChange={(e) => onChange(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape" && value) { e.preventDefault(); e.stopPropagation(); onChange(""); } }} />
      {value && <button type="button" className="sb-clear" aria-label="Clear search" onClick={(e) => {
        e.currentTarget.parentElement?.querySelector("input")?.focus();
        onChange("");
      }}><ClearIcon size={14} /></button>}
    </div>
  );
}

export function Highlight({ text, query }: { text: string; query: string }) {
  if (!query.trim()) return <>{text}</>;
  return <>{highlightParts(text, query).map((p, i) => (p.hit ? <mark key={i} className="hl">{p.text}</mark> : <span key={i}>{p.text}</span>))}</>;
}

export function Chips<T extends string>({ items, value, onChange, label }: { items: { id: T; label: string; count?: number; tone?: string }[]; value: T; onChange: (v: T) => void; label: string }) {
  return (
    <div className="sb-chips" role="group" aria-label={label}>
      {items.map((c) => (
        <button key={c.id} type="button" className={`sb-chip${value === c.id ? " on" : ""}`} aria-pressed={value === c.id} data-tone={c.tone} onClick={() => onChange(c.id)}>
          {c.label}{c.count !== undefined && <span className="sb-chip-n">{c.count}</span>}
        </button>
      ))}
    </div>
  );
}

export function SkeletonRows({ n = 5 }: { n?: number }) {
  return <div className="sb-skel" role="status" aria-label="Loading"><span className="skeleton-lines wide" aria-hidden="true">{Array.from({ length: n }, (_, i) => <i key={i} />)}</span></div>;
}
export const EmptyNote = ({ children }: { children: ReactNode }) => <p className="sb-empty">{children}</p>;

/* ---------------- list with keyboard navigation, sticky headers and windowing ---------------- */

export interface VRow { key: string; header?: boolean }
export interface VListProps<R extends VRow> {
  /** view id: scroll position is remembered under it */
  viewId: string;
  rows: R[];
  label: string;
  selectedKey?: string | null;
  renderRow: (row: R, index: number) => ReactNode;
  /** Enter / click on an item row */
  onActivate?: (row: R, e: KeyboardEvent | MouseEvent) => void;
  /** keys the list does not handle itself (F2, Delete, ArrowRight ...): return true when handled */
  onRowKey?: (e: KeyboardEvent, row: R) => boolean | void;
  onRowContextMenu?: (e: MouseEvent, row: R) => void;
  /** rows currently being edited inline: the list does not steal their keys */
  className?: string;
  role?: "listbox" | "tree";
  /** override the row height (px); default reads --sb-row-h */
  rowHeight?: number;
}

const readRowH = (el: HTMLElement | null) => { const v = el ? parseFloat(getComputedStyle(el).getPropertyValue("--sb-row-h")) : NaN; return Number.isFinite(v) && v > 0 ? v : 30; };
const isField = (t: EventTarget | null) => t instanceof Element && !!t.closest("input,textarea,select,[contenteditable],[data-stop]");

export function mountedListTabKey<R extends VRow>(slice: readonly { row: R; index: number }[], preferred: string | null, topIndex: number) {
  const options = slice.filter((row) => !row.row.header);
  if (preferred && options.some((row) => row.row.key === preferred)) return preferred;
  return (options.find((row) => row.index >= topIndex) ?? options.at(-1))?.row.key ?? null;
}

export function VirtualList<R extends VRow>(p: VListProps<R>) {
  const box = useRef<HTMLDivElement>(null);
  const [rowH, setRowH] = useState(p.rowHeight ?? 30);
  const [scroll, setScroll] = useState({ top: 0, h: 600 });
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const pendingFocus = useRef<string | null>(null);
  const restored = useRef(false);
  const raf = useRef(0);
  const { rows } = p;
  const windowed = shouldWindow(rows.length);

  // Measure the row height token and the viewport; remember scroll across activity switches.
  useLayoutEffect(() => {
    const el = box.current; if (!el) return;
    if (!p.rowHeight) setRowH(readRowH(el));
    setScroll({ top: el.scrollTop, h: el.clientHeight || 600 });
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => setScroll((s) => ({ top: el.scrollTop, h: el.clientHeight || s.h })));
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [p.rowHeight]);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || restored.current || rows.length === 0) return;
    restored.current = true;
    const top = viewState.get(p.viewId, "scroll", 0);
    if (top) { el.scrollTop = top; setScroll((s) => ({ ...s, top: el.scrollTop })); }
  }, [rows.length, p.viewId]);
  useEffect(() => () => cancelAnimationFrame(raf.current), []);

  const onScroll = () => {
    const el = box.current; if (!el) return;
    viewState.set(p.viewId, "scroll", el.scrollTop);
    if (!windowed || raf.current) return;
    raf.current = requestAnimationFrame(() => { raf.current = 0; setScroll({ top: el.scrollTop, h: el.clientHeight || 600 }); });
  };

  const items = rows.filter((r) => !r.header);
  const preferred = focusKey && items.some((r) => r.key === focusKey) ? focusKey : p.selectedKey && items.some((r) => r.key === p.selectedKey) ? p.selectedKey : items[0]?.key ?? null;
  const positions = new Map(items.map((row, i) => [row.key, i + 1]));

  // Windowed slice, always including the group header that governs the first rendered row (so the sticky header stays).
  const w = windowed ? computeWindow({ count: rows.length, rowH, scrollTop: scroll.top, viewportH: scroll.h }) : { start: 0, end: rows.length, padTop: 0, padBottom: 0, total: rows.length * rowH };
  const lead = windowed && w.start > 0 ? governingHeader(rows.map((r) => !!r.header), w.start) : -1;
  const slice: { row: R; index: number }[] = [];
  if (lead >= 0 && lead < w.start) slice.push({ row: rows[lead]!, index: lead });
  for (let i = w.start; i < w.end; i++) slice.push({ row: rows[i]!, index: i });
  const tabKey = mountedListTabKey(slice, preferred, Math.floor(scroll.top / rowH));

  useLayoutEffect(() => {
    const k = pendingFocus.current; if (!k) return;
    const el = box.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(k)}"]`);
    if (el) { pendingFocus.current = null; el.focus({ preventScroll: !windowed }); if (!windowed) el.scrollIntoView({ block: "nearest" }); }
  });

  const moveTo = (index: number) => {
    const r = rows[index]; if (!r) return;
    setFocusKey(r.key); pendingFocus.current = r.key;
    const el = box.current;
    if (windowed && el) { const top = scrollToReveal(index, rowH, el.scrollTop, el.clientHeight); if (top !== el.scrollTop) el.scrollTop = top; }
  };
  const step = (from: number, dir: 1 | -1) => { for (let i = from + dir; i >= 0 && i < rows.length; i += dir) if (!rows[i]!.header) return i; return -1; };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (isField(e.target) || e.altKey || e.ctrlKey || e.metaKey) return;
    const targetKey = e.target instanceof Element ? e.target.closest<HTMLElement>("[data-key]")?.dataset.key : null;
    const cur = rows.findIndex((r) => r.key === (targetKey ?? tabKey));
    const row = rows[cur];
    if (row && p.onRowKey?.(e, row)) { e.preventDefault(); return; }
    let to = -2;
    if (e.key === "ArrowDown") to = step(cur < 0 ? -1 : cur, 1);
    else if (e.key === "ArrowUp") to = step(cur < 0 ? rows.length : cur, -1);
    else if (e.key === "Home") to = step(-1, 1);
    else if (e.key === "End") to = step(rows.length, -1);
    else if (e.key === "PageDown") to = step(Math.min(rows.length - 1, Math.max(0, cur) + Math.max(1, Math.floor(scroll.h / rowH) - 1) - 1), 1);
    else if (e.key === "PageUp") to = step(Math.max(0, Math.max(0, cur) - Math.max(1, Math.floor(scroll.h / rowH) - 1) + 1), -1);
    else if ((e.key === "Enter" || e.key === " ") && row && !row.header) { e.preventDefault(); p.onActivate?.(row, e); return; }
    if (to === -2) return;
    e.preventDefault();
    if (to >= 0) moveTo(to);
  };

  return (
    <div ref={box} className={`sb-scroll ${p.className ?? ""}`} onScroll={onScroll} onKeyDown={onKeyDown}>
      <div className="vlist" role={p.role ?? "listbox"} aria-label={p.label} style={{ paddingTop: w.padTop, paddingBottom: w.padBottom }}>
        {slice.map(({ row, index }) => row.header ? (
          <div key={row.key} className="vrow vhead" role="presentation" data-key={row.key} data-header="true" data-index={index}>{p.renderRow(row, index)}</div>
        ) : (
          <div key={row.key} className={`vrow${p.selectedKey === row.key ? " on" : ""}${tabKey === row.key && focusKey === row.key ? " focus" : ""}`} role={p.role === "tree" ? "treeitem" : "option"} aria-selected={p.selectedKey === row.key}
            aria-posinset={positions.get(row.key)} aria-setsize={items.length} data-key={row.key} data-index={index} tabIndex={tabKey === row.key ? 0 : -1}
            onFocus={(e) => { if (e.target === e.currentTarget) setFocusKey(row.key); }}
            onClick={(e) => { if (isField(e.target)) return; setFocusKey(row.key); p.onActivate?.(row, e); }}
            onContextMenu={(e) => p.onRowContextMenu?.(e, row)}>
            {p.renderRow(row, index)}
          </div>
        ))}
      </div>
    </div>
  );
}

/** Plain scroll container that remembers its scroll position (for views that are not a list). */
export function ScrollArea({ viewId, className, children }: { viewId: string; className?: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { const el = box.current; const top = viewState.get(viewId, "scroll", 0); if (el && top) el.scrollTop = top; }, [viewId]);
  return <div ref={box} className={`sb-scroll ${className ?? ""}`} onScroll={(e) => viewState.set(viewId, "scroll", e.currentTarget.scrollTop)}>{children}</div>;
}

/** Row action button (hover / focus-within). Stops the click from activating the row. */
export function RowAction({ label, onClick, danger, children }: { label: string; onClick: () => void; danger?: boolean; children: ReactNode }) {
  return <button type="button" tabIndex={-1} data-stop className={`row-act${danger ? " danger" : ""}`} aria-label={label} title={label} onClick={(e) => { e.stopPropagation(); onClick(); }}>{children}</button>;
}

/* ---------------- simple section list (Extensions, Connections, Activity, Settings, Memory notes) ---------------- */

export interface SectionItem { id: string; label: string; icon?: ReactNode; count?: number; /** coloured status dot */ dot?: "ok" | "warn" | "bad" | "off"; badge?: { n: number; label: string } }
export function SectionList({ viewId, label, items, selectedId, onSelect }: { viewId: string; label: string; items: SectionItem[]; selectedId?: string | null; onSelect: (id: string) => void }) {
  const rows = items.map((i) => ({ key: i.id, item: i }));
  return (
    <VirtualList viewId={viewId} rows={rows} label={label} selectedKey={selectedId ?? null} onActivate={(r) => onSelect(r.item.id)}
      renderRow={(r) => {
        const i = r.item;
        return (
          <>
            {i.dot ? <span className={`sb-dot2 ${i.dot}`} role="img" aria-label={i.dot === "ok" ? "Configured" : i.dot === "off" ? "Not configured" : i.dot === "warn" ? "Needs attention" : "Error"} />
              : i.icon ? <span className="row-ic" aria-hidden="true">{i.icon}</span> : null}
            <span className="row-title">{i.label}</span>
            {i.badge && i.badge.n > 0 && <span className="sb-badge warn" title={i.badge.label} aria-label={i.badge.label}>{i.badge.n}</span>}
            {i.count !== undefined && <span className="row-meta">{i.count}</span>}
          </>
        );
      }} />
  );
}
