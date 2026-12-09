import { useId, useRef, type ReactNode } from "react";
import { cx } from "./cx.js";
import { rovingIndex, rovingTabStop, useControllable } from "./hooks/index.js";
import { tabIds } from "./state.js";

export interface TabItem { id: string; label: ReactNode; /** shown after the label (a Badge or a Spinner) */ badge?: ReactNode; /** error dot after the label */ error?: boolean; disabled?: boolean; /** panel content; rendered always (hidden when inactive) so aria-controls resolves */ panel?: ReactNode }
export interface TabsProps {
  items: TabItem[];
  value?: string; defaultValue?: string; onChange?: (id: string) => void;
  /** names the tablist (required) */
  label: string;
  /** "automatic": arrows select. "manual": arrows move focus, Enter/Space select */
  activation?: "automatic" | "manual";
  /** tabs only drive content elsewhere: no tabpanel elements, no aria-controls */
  panelless?: boolean;
  /** panel (bottom/right) variant: 12 px label */
  dense?: boolean;
  className?: string;
  panelClassName?: string;
  id?: string;
}
/**
 * Underline tabs. role=tablist/tab/tabpanel, roving tabindex, ArrowLeft/Right, Home, End. All panels stay in the DOM (`hidden`),
 * so every `aria-controls` points at an existing element. Keyboard map: Tab enters the selected tab; Tab again leaves to the panel.
 */
export function Tabs({ items, value, defaultValue, onChange, label, activation = "automatic", panelless, dense, className, panelClassName, id }: TabsProps) {
  const base = `t${useId().replace(/:/g, "")}`;
  const [cur, set] = useControllable<string | undefined>(value, defaultValue ?? items.find((i) => !i.disabled)?.id, onChange as ((v: string | undefined) => void) | undefined);
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const dis = items.map((i) => !!i.disabled);
  const sel = items.findIndex((i) => i.id === cur);
  const stop = rovingTabStop(items.length, sel, dis);
  const pick = (i: number) => { if (!dis[i]) set(items[i]!.id); };
  return (
    <div id={id} className={cx("ui-tabs", dense && "ui-tabs--dense", className)}>
      <div role="tablist" aria-label={label} className="ui-tabs__list"
        onKeyDown={(e) => {
          const cur = refs.current.findIndex((r) => r === document.activeElement);
          if (activation === "manual" && (e.key === "Enter" || e.key === " ") && cur >= 0) { e.preventDefault(); pick(cur); return; }
          const next = rovingIndex({ count: items.length, current: cur, key: e.key, orientation: "horizontal", disabled: dis, loop: true });
          if (next === null) return;
          e.preventDefault();
          refs.current[next]?.focus();
          if (activation === "automatic") pick(next);
        }}>
        {items.map((it, i) => {
          const ids = tabIds(base, it.id), on = i === sel;
          return (
            <button key={it.id} ref={(el) => { refs.current[i] = el; }} type="button" role="tab" id={ids.tab} aria-selected={on} aria-controls={panelless ? undefined : ids.panel} aria-disabled={it.disabled ? true : undefined}
              tabIndex={i === stop ? 0 : -1} className={cx("ui-tab", on && "is-on", it.disabled && "is-disabled")} onClick={() => pick(i)}>
              <span>{it.label}</span>
              {it.badge != null && <span className="ui-tab__badge">{it.badge}</span>}
              {it.error && <span className="ui-tab__err" role="img" aria-label="has errors" />}
            </button>
          );
        })}
      </div>
      {!panelless && items.map((it, i) => {
        const ids = tabIds(base, it.id);
        return <div key={it.id} role="tabpanel" id={ids.panel} aria-labelledby={ids.tab} hidden={i !== sel} tabIndex={0} className={cx("ui-tabs__panel", panelClassName)}>{it.panel}</div>;
      })}
    </div>
  );
}
