import { useEffect, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { caretRect } from "../lib/caret.js";
import { highlight, isCommand, matchPositions, menuRows, namespaceOf, placeMenu, splitLabel, type CommandItem, type Item, type MentionItem, type SuggestState } from "../lib/suggest.js";
import { Kbd } from "../ui/Kbd.js";
import { Portal } from "../ui/Portal.js";
import { MentionIcon } from "./MentionIcon.js";
import { SlashIcon } from "./MentionChips.js";

function Marked({ text, pos, offset = 0 }: { text: string; pos: number[]; offset?: number }): ReactNode {
  const local = pos.filter((p) => p >= offset && p < offset + text.length).map((p) => p - offset);
  return <>{highlight(text, local).map((s, i) => (s.hit ? <mark key={i}>{s.text}</mark> : <span key={i}>{s.text}</span>))}</>;
}

function MentionRow({ item, query }: { item: MentionItem; query: string }) {
  if (item.kind === "file" || item.kind === "dir") {
    const { name, dir } = splitLabel(item.label);
    const pos = matchPositions(item.label, query);
    return (
      <>
        <MentionIcon kind={item.kind} name={name} />
        <span className="mm-name"><Marked text={name} pos={pos} offset={dir.length} /></span>
        {dir && <span className="mm-dim mm-dir"><Marked text={dir} pos={pos} /></span>}
      </>
    );
  }
  const pos = matchPositions(item.label, query);
  return (
    <>
      <MentionIcon kind={item.kind} name={item.label} />
      <span className="mm-name"><Marked text={item.label} pos={pos} /></span>
      {item.detail && <span className="mm-dim mm-desc">{item.detail}</span>}
    </>
  );
}

function CommandRow({ item, query }: { item: CommandItem; query: string }) {
  const ns = namespaceOf(item.name);
  const pos = matchPositions(item.name, query);
  const cut = ns ? ns.length + 1 : 0;
  return (
    <>
      <span className="mm-ic" aria-hidden="true"><SlashIcon /></span>
      <span className="mm-name mm-cmd">
        <span className="mm-slash">/</span>
        {ns && <span className="mm-ns">{ns}:</span>}
        <Marked text={item.name.slice(cut)} pos={pos} offset={cut} />
        {item.argumentHint && <span className="mm-dim mm-arg"> {item.argumentHint}</span>}
      </span>
      <span className="mm-dim mm-desc">{item.description}</span>
      <span className={`mm-badge src-${item.kind === "agent" ? "agent" : item.source.replace(/-claude$/, "")}`}>{item.source.replace(/-claude$/, "")}</span>
    </>
  );
}

/**
 * Popup list for both `@` and `/`. Rendered in a Portal at the document root and positioned above the trigger character (flips below when needed).
 * It never takes focus (the textarea keeps it; `useSuggest` owns the keyboard and the combobox / listbox / option aria), so it is not a `Menu`:
 * it shares the menu surface tokens, the shared Kbd and the overlay entrance animation only.
 */
export function MentionMenu({ ta, state, listId, optId, onPick, onHover }: {
  ta: RefObject<HTMLTextAreaElement | null>; state: SuggestState; listId: string; optId: (i: number) => string;
  onPick: (item: Item) => void; onHover: (index: number) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const { menu, items, loading, query, range, selected } = state;

  const place = () => {
    const el = box.current, area = ta.current;
    if (!el || !area || !range) return;
    el.style.setProperty("--mm-room", "9999px");
    const a = caretRect(area, range.start);
    const p = placeMenu(a, { width: el.offsetWidth, height: el.offsetHeight }, { width: window.innerWidth, height: window.innerHeight });
    el.style.left = `${p.left}px`; el.style.top = `${p.top}px`;
    el.style.setProperty("--mm-room", `${p.maxHeight}px`);
    el.dataset.flipped = p.flipped ? "true" : "false";
    el.style.visibility = "visible";
  };
  useLayoutEffect(place, [items, loading, range?.start, range?.end, query, menu]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }); // re-bound each render so it always sees the latest range

  useEffect(() => { document.getElementById(optId(selected))?.scrollIntoView?.({ block: "nearest" }); }, [selected, items, optId]);

  const rows = menuRows(menu ?? "mention", items);
  const groups: { key: string; label: string; rows: Extract<(typeof rows)[number], { type: "item" }>[] }[] = [];
  for (const r of rows) {
    if (r.type === "header") groups.push({ key: r.key, label: r.label, rows: [] });
    else groups[groups.length - 1]!.rows.push(r);
  }

  const node = (
    <div ref={box} className={`mm${loading ? " loading" : ""}`} style={{ visibility: "hidden", boxShadow: "var(--shadow-2)" }} data-menu={menu ?? undefined}>
      <div id={listId} role="listbox" aria-label={menu === "slash" ? "Commands" : "Files, folders and agents"} aria-busy={loading || undefined} className="mm-list"
        onMouseDown={(e) => e.preventDefault()}>
        {groups.map((g) => (
          <div key={g.key} role="group" aria-label={g.label} className="mm-group">
            <div className="mm-head" aria-hidden="true">{g.label}</div>
            {g.rows.map((r) => (
              <div key={r.index} id={optId(r.index)} role="option" aria-selected={r.index === selected} className={`mm-row${r.index === selected ? " sel" : ""}`}
                onMouseMove={() => onHover(r.index)} onClick={() => onPick(r.item)}>
                {isCommand(r.item) ? <CommandRow item={r.item} query={query} /> : <MentionRow item={r.item} query={query} />}
              </div>
            ))}
          </div>
        ))}
        {!items.length && loading && (
          <div className="mm-skel" aria-hidden="true">{[0, 1, 2, 3].map((i) => <span key={i} className="mm-skel-row"><i /><b style={{ width: `${70 - i * 12}%` }} /></span>)}</div>
        )}
        {!items.length && !loading && <div className="mm-empty">No matches</div>}
        {state.capped && items.length > 0 && <div className="mm-foot">More files match. Keep typing to narrow it down.</div>}
      </div>
      <div className="mm-keys" aria-hidden="true"><Kbd>↑</Kbd><Kbd>↓</Kbd> move <Kbd>Tab</Kbd> or <Kbd>Enter</Kbd> {menu === "slash" ? "insert" : "attach"} <Kbd>Esc</Kbd> close</div>
    </div>
  );
  return <Portal>{node}</Portal>;
}

/** Dim argument hint drawn after the typed `/name ` (aligned with the textarea text). */
export function SlashGhost({ ta, text, hint }: { ta: RefObject<HTMLTextAreaElement | null>; text: string; hint: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ta.current, g = ref.current;
    if (!el || !g) return;
    const cs = getComputedStyle(el);
    for (const p of ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "fontFamily", "fontSize", "lineHeight", "letterSpacing"] as const) g.style[p] = cs[p];
  });
  return <div ref={ref} className="ta-ghost" aria-hidden="true"><span className="ta-ghost-pad">{text}</span>{text.endsWith(" ") ? "" : " "}{hint}</div>;
}
