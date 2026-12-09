import { useRef, type ReactNode } from "react";
import { cx } from "./cx.js";
import { rovingIndex, rovingTabStop, useControllable } from "./hooks/index.js";
import { Spinner } from "./Spinner.js";
import type { ControlSize } from "./state.js";

export interface SegmentedItem<T extends string> { id: T; label: ReactNode; /** plain-text name when `label` is an icon */ ariaLabel?: string; disabled?: boolean; icon?: ReactNode }
export interface SegmentedProps<T extends string> {
  items: SegmentedItem<T>[];
  value?: T; defaultValue?: T; onChange?: (v: T) => void;
  /** names the group (required) */
  label: string;
  size?: ControlSize;
  /** "radio" (default): role=radiogroup, arrows move AND select. "pressed": role=group with aria-pressed buttons, arrows only move focus */
  mode?: "radio" | "pressed";
  /** a change is applying: spinner in the selected segment, clicks ignored */
  loading?: boolean;
  disabled?: boolean;
  className?: string;
  id?: string;
}
/**
 * 2-5 mutually exclusive options. Roving tabindex: the selected segment is the only Tab stop; ArrowLeft/Right (and Up/Down), Home, End move.
 * Keyboard map: Tab enters on the selected segment, arrows move and select (radio mode), Space/Enter select (pressed mode).
 */
export function Segmented<T extends string>({ items, value, defaultValue, onChange, label, size = "md", mode = "radio", loading, disabled, className, id }: SegmentedProps<T>) {
  const [cur, set] = useControllable<T | undefined>(value, defaultValue ?? items.find((i) => !i.disabled)?.id, onChange as ((v: T | undefined) => void) | undefined);
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const dis = items.map((i) => !!(i.disabled || disabled));
  const selected = items.findIndex((i) => i.id === cur);
  const stop = rovingTabStop(items.length, selected, dis);
  const radio = mode === "radio";
  const choose = (i: number) => { if (!loading && !dis[i]) set(items[i]!.id); };
  return (
    <div id={id} role={radio ? "radiogroup" : "group"} aria-label={label} aria-busy={loading ? true : undefined} className={cx("ui-seg", `ui-seg--${size}`, className)}
      onKeyDown={(e) => {
        const next = rovingIndex({ count: items.length, current: refs.current.findIndex((r) => r === document.activeElement), key: e.key, orientation: "both", disabled: dis, loop: true });
        if (next === null) return;
        e.preventDefault();
        refs.current[next]?.focus();
        if (radio) choose(next);
      }}>
      {items.map((it, i) => {
        const on = i === selected;
        return (
          <button key={it.id} ref={(el) => { refs.current[i] = el; }} type="button" role={radio ? "radio" : undefined} aria-checked={radio ? on : undefined} aria-pressed={radio ? undefined : on} aria-label={it.ariaLabel}
            aria-disabled={dis[i] ? true : undefined} tabIndex={i === stop ? 0 : -1} className={cx("ui-seg__item", on && "is-on", dis[i] && "is-disabled")} onClick={() => choose(i)}>
            {on && loading ? <Spinner size={12} /> : it.icon && <span className="ui-seg__icon" aria-hidden="true">{it.icon}</span>}
            {it.label != null && <span>{it.label}</span>}
          </button>
        );
      })}
    </div>
  );
}
