import { forwardRef, type ComponentPropsWithoutRef, type ElementType, type HTMLAttributes, type ReactNode, type ThHTMLAttributes } from "react";
import { AlertIcon, CheckCircleIcon, ChevronDown, CloseIcon, InfoIcon, XCircleIcon } from "../components/Icons.js";
import { IconButton } from "./Button.js";
import { cx } from "./cx.js";
import { ariaSort, bannerRole, bannerToneAttr, nextSort, type BannerTone, type SortDir } from "./state.js";

/* ------------------------------------------------------------------ small atoms */

export function Divider({ vertical, className }: { vertical?: boolean; className?: string }) {
  return <div role="separator" aria-orientation={vertical ? "vertical" : "horizontal"} className={cx("ui-divider", vertical && "ui-divider--v", className)} />;
}

/** Text for assistive tech only. */
export function VisuallyHidden({ children, as: As = "span" }: { children: ReactNode; as?: ElementType }) { return <As className="ui-vh">{children}</As>; }

/* ------------------------------------------------------------------ layout helpers */

export type Gap = "0h" | "1" | "1h" | "2" | "3" | "4" | "5" | "6" | "7" | "8";
export interface LayoutProps extends HTMLAttributes<HTMLElement> { gap?: Gap; as?: ElementType; align?: "start" | "center" | "end" | "stretch" | "baseline"; justify?: "start" | "center" | "end" | "between" }
const layoutClass = (base: string, p: LayoutProps) => cx(base, `ui-gap-${p.gap ?? "2"}`, p.align && `ui-align-${p.align}`, p.justify && `ui-justify-${p.justify}`, p.className);

/** Vertical flex with a gap from the spacing scale. */
export function Stack({ gap, as: As = "div", align, justify, className, ...rest }: LayoutProps) { return <As {...rest} className={layoutClass("ui-stack", { gap, align, justify, className })} />; }
/** Wrapping horizontal flex with a gap from the spacing scale. */
export function Cluster({ gap, as: As = "div", align = "center", justify, className, ...rest }: LayoutProps) { return <As {...rest} className={layoutClass("ui-cluster", { gap, align, justify, className })} />; }

/* ------------------------------------------------------------------ Card, headers */

export interface CardProps extends HTMLAttributes<HTMLElement> { as?: ElementType; /** when rendered as a button */ type?: "button" | "submit" | "reset"; /** whole card is one control: hover border, focus ring */ interactive?: boolean; selected?: boolean }
/** Flat surface: 1 px border, no shadow, never nested. When interactive, render it as a button or link via `as`. */
export const Card = forwardRef<HTMLElement, CardProps>(function Card({ as: As = "div", interactive, selected, className, ...rest }, ref) {
  return <As ref={ref} {...rest} className={cx("ui-card", interactive && "ui-card--interactive", selected && "is-selected", className)} />;
});

export function PanelHeader({ title, actions, className, level = 2 }: { title: ReactNode; actions?: ReactNode; className?: string; level?: 2 | 3 | 4 }) {
  const H = `h${level}` as ElementType;
  return <header className={cx("ui-panel-header", className)}><H className="ui-panel-header__title">{title}</H>{actions && <div className="ui-panel-header__actions">{actions}</div>}</header>;
}

export function SectionHeader({ title, description, actions, className, count }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; className?: string; /** count badge text after the title */ count?: ReactNode }) {
  return (
    <header className={cx("ui-section-header", className)}>
      <div className="ui-section-header__text">
        <h2 className="ui-section-header__title">{title}{count != null && <span className="ui-section-header__count tnum">{count}</span>}</h2>
        {description && <p className="ui-section-header__desc">{description}</p>}
      </div>
      {actions && <div className="ui-section-header__actions">{actions}</div>}
    </header>
  );
}

/* ------------------------------------------------------------------ ListRow */

export interface ListRowProps extends Omit<HTMLAttributes<HTMLDivElement>, "title" | "onClick"> {
  title: ReactNode;
  icon?: ReactNode;
  /** right-aligned secondary text (tabular) */
  meta?: ReactNode;
  /** second line (switches to the two-line row height) */
  description?: ReactNode;
  /** hover and focus-within reveal; kept in the DOM and tab order */
  actions?: ReactNode;
  selected?: boolean;
  disabled?: boolean;
  loading?: boolean;
  onClick?: () => void;
}
/** One row: a main button (when `onClick`) plus actions that appear on hover AND keyboard focus. */
export const ListRow = forwardRef<HTMLDivElement, ListRowProps>(function ListRow({ title, icon, meta, description, actions, selected, disabled, loading, onClick, className, ...rest }, ref) {
  const body = (
    <>
      {icon && <span className="ui-row__icon" aria-hidden="true">{icon}</span>}
      <span className="ui-row__text"><span className="ui-row__title ellipsis">{title}</span>{description && <span className="ui-row__desc ellipsis">{description}</span>}</span>
      {meta != null && <span className="ui-row__meta tnum">{meta}</span>}
    </>
  );
  if (loading) return <div ref={ref} {...rest} className={cx("ui-row", "is-loading", className)} aria-busy="true"><Skeleton lines={1} label="Loading row" /></div>;
  return (
    <div ref={ref} {...rest} className={cx("ui-row", selected && "is-selected", disabled && "is-disabled", !!description && "ui-row--two", !!actions && "has-actions", className)}>
      {onClick
        ? <button type="button" className="ui-row__main" aria-current={selected ? "true" : undefined} aria-disabled={disabled ? true : undefined} onClick={disabled ? undefined : onClick}>{body}</button>
        : <div className="ui-row__main">{body}</div>}
      {actions && <div className="ui-row__actions">{actions}</div>}
    </div>
  );
});

/* ------------------------------------------------------------------ Table */

export interface TableProps extends ComponentPropsWithoutRef<"table"> { sticky?: boolean; /** accessible name */ caption?: string; maxHeight?: string }
/** Compact semantic table. Use <thead><tr><th/> / <tbody> / <td> normally; numeric cells get className="ui-num". `sticky` pins the header inside the scroll box. */
export function Table({ sticky, caption, maxHeight, className, children, ...rest }: TableProps) {
  return (
    <div className={cx("ui-table-wrap", sticky && "is-sticky")} style={maxHeight ? { maxHeight } : undefined} tabIndex={sticky ? 0 : undefined} role={sticky ? "region" : undefined} aria-label={sticky ? caption : undefined}>
      <table {...rest} className={cx("ui-table", className)}>{caption && <caption className="ui-vh">{caption}</caption>}{children}</table>
    </div>
  );
}
export interface SortThProps extends Omit<ThHTMLAttributes<HTMLTableCellElement>, "onClick"> { label: string; active: boolean; dir: SortDir; onSort: (next: SortDir) => void; numeric?: boolean }
/** Sortable column header: a button inside the th, aria-sort on the th, 12 px chevron. Cycles asc, desc, none. */
export function SortTh({ label, active, dir, onSort, numeric, className, ...rest }: SortThProps) {
  return (
    <th {...rest} scope="col" aria-sort={ariaSort(active, dir)} className={cx("ui-th", numeric && "ui-num", className)}>
      <button type="button" className={cx("ui-th__btn", active && dir !== "none" && "is-sorted")} onClick={() => onSort(nextSort(active, dir))}>
        <span>{label}</span><span className={cx("ui-th__chev", active && dir === "asc" && "is-asc")} aria-hidden="true"><ChevronDown size={12} /></span>
      </button>
    </th>
  );
}

/* ------------------------------------------------------------------ EmptyState, Skeleton, Banner */

export interface EmptyStateProps { icon?: ReactNode; title: ReactNode; text?: ReactNode; action?: ReactNode; /** centred in a full page (default left-aligned inside a panel) */ centered?: boolean; className?: string }
/** Calm empty state: optional 20 px icon in dim, title, text (max 48ch), one action. No tile, illustration or animation. */
export function EmptyState({ icon, title, text, action, centered, className }: EmptyStateProps) {
  return (
    <div className={cx("ui-empty", centered && "ui-empty--center", className)}>
      {icon && <span className="ui-empty__icon" aria-hidden="true">{icon}</span>}
      <h3 className="ui-empty__title">{title}</h3>
      {text && <p className="ui-empty__text">{text}</p>}
      {action && <div className="ui-empty__action">{action}</div>}
    </div>
  );
}

export interface SkeletonProps { lines?: number; /** accessible status text */ label?: string; className?: string; /** block height token name instead of text lines */ block?: boolean }
/** Placeholder lines mirroring final layout. Pulses (opacity) in Full motion; static under Reduced and Off. Region is aria-busy. */
export function Skeleton({ lines = 3, label = "Loading", className, block }: SkeletonProps) {
  return (
    <div className={cx("ui-skeleton", className)} aria-busy="true">
      <span role="status" className="ui-vh">{label}</span>
      {block ? <i className="ui-skeleton__block" /> : Array.from({ length: lines }, (_, k) => <i key={k} className="ui-skeleton__line" data-n={k % 3} />)}
    </div>
  );
}

const BANNER_ICON: Record<BannerTone, ReactNode> = { info: <InfoIcon size={16} />, success: <CheckCircleIcon size={16} />, warn: <AlertIcon size={16} />, error: <XCircleIcon size={16} /> };
export interface BannerProps { tone?: BannerTone; title?: ReactNode; children?: ReactNode; actions?: ReactNode; onDismiss?: () => void; className?: string }
/** Inline message with an icon AND text. role=status for info/success, role=alert for warn/error. Tone via data-tone (chip recipe). */
export function Banner({ tone = "info", title, children, actions, onDismiss, className }: BannerProps) {
  return (
    <div role={bannerRole(tone)} className={cx("ui-banner", className)} data-tone={bannerToneAttr(tone)}>
      <span className="ui-banner__icon" aria-hidden="true">{BANNER_ICON[tone]}</span>
      <div className="ui-banner__body">{title && <strong className="ui-banner__title">{title}</strong>}{children != null && <div className="ui-banner__text">{children}</div>}</div>
      {actions && <div className="ui-banner__actions">{actions}</div>}
      {onDismiss && <IconButton aria-label="Dismiss" icon={<CloseIcon size={14} />} size="sm" onClick={onDismiss} />}
    </div>
  );
}
