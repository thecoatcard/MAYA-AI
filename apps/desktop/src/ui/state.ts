/** Pure state-class derivation and ARIA attribute builders for the primitives. Unit tested; components only spread the results. */
import { cx } from "./cx.js";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "danger-ghost" | "link";
export type ControlSize = "md" | "sm";
export type Tone = "neutral" | "accent" | "ok" | "warn" | "bad" | "info";

export interface ButtonStateInput { variant?: ButtonVariant; size?: ControlSize; loading?: boolean; disabled?: boolean; full?: boolean; iconOnly?: boolean; pressed?: boolean; success?: boolean; className?: string }
export interface ButtonState { className: string; /** loading and disabled buttons stay focusable: aria-disabled, never the native attribute */ ariaDisabled: true | undefined; ariaBusy: true | undefined; ariaPressed: boolean | undefined; blocked: boolean }

export function buttonState(i: ButtonStateInput): ButtonState {
  const blocked = !!(i.disabled || i.loading);
  return {
    className: cx("ui-btn", `ui-btn--${i.variant ?? "secondary"}`, `ui-btn--${i.size ?? "md"}`, i.iconOnly && "ui-btn--icon", i.full && "ui-btn--full", i.loading && "is-loading", i.disabled && "is-disabled", i.success && "is-success", i.pressed && "is-pressed", i.className),
    ariaDisabled: blocked ? true : undefined,
    ariaBusy: i.loading ? true : undefined,
    ariaPressed: i.pressed,
    blocked,
  };
}

/** Wrap a click handler so blocked (disabled or loading) controls ignore it. */
export const guardClick = <E,>(blocked: boolean, fn?: (e: E) => void) => (e: E) => { if (blocked) (e as { preventDefault?: () => void }).preventDefault?.(); else fn?.(e); };

export interface FieldIds { control: string; hint: string; error: string }
export const fieldIds = (base: string): FieldIds => ({ control: base, hint: `${base}-hint`, error: `${base}-error` });

export interface FieldAriaInput { ids: FieldIds; hasHint?: boolean; error?: string | null; required?: boolean; invalid?: boolean }
/** Attributes the control receives from a FormField: aria-describedby lists the hint and the error that are actually rendered. */
export function fieldAria(i: FieldAriaInput): { id: string; "aria-describedby": string | undefined; "aria-invalid": true | undefined; "aria-required": true | undefined } {
  const invalid = !!i.error || !!i.invalid;
  const described = [i.hasHint ? i.ids.hint : "", i.error ? i.ids.error : ""].filter(Boolean).join(" ");
  return { id: i.ids.control, "aria-describedby": described || undefined, "aria-invalid": invalid ? true : undefined, "aria-required": i.required ? true : undefined };
}

/** Join describedby ids from several sources, dropping empties and duplicates. */
export const joinIds = (...ids: Array<string | undefined | false>): string | undefined => { const out = [...new Set(ids.filter(Boolean) as string[])]; return out.length ? out.join(" ") : undefined; };

export const tabIds = (base: string, key: string) => ({ tab: `${base}-tab-${key}`, panel: `${base}-panel-${key}` });

export type SortDir = "asc" | "desc" | "none";
export const ariaSort = (active: boolean, dir: SortDir): "ascending" | "descending" | "none" => (!active || dir === "none" ? "none" : dir === "asc" ? "ascending" : "descending");
export const nextSort = (active: boolean, dir: SortDir): SortDir => (!active ? "asc" : dir === "asc" ? "desc" : dir === "desc" ? "none" : "asc");

export type BannerTone = "info" | "success" | "warn" | "error";
/** role per the doc: status for info and success, alert for error and blocking warnings. */
export const bannerRole = (tone: BannerTone): "status" | "alert" => (tone === "error" || tone === "warn" ? "alert" : "status");
export const bannerToneAttr = (tone: BannerTone): Exclude<Tone, "neutral" | "accent"> => (tone === "success" ? "ok" : tone === "error" ? "bad" : tone);

/** Toast tone (existing store) to a Tone and ARIA role: errors announce assertively. */
export const toastRole = (tone: "info" | "ok" | "warn" | "error"): "status" | "alert" => (tone === "error" ? "alert" : "status");

/** Dialog role: destructive confirmations are alertdialog with initial focus on Cancel. */
export const dialogRole = (destructive: boolean): "dialog" | "alertdialog" => (destructive ? "alertdialog" : "dialog");

/** Count badge text: caps large numbers, "0" stays visible. */
export const badgeText = (n: number, max = 99): string => (n > max ? `${max}+` : String(Math.max(0, Math.floor(n))));

/** Tooltip delay: immediate when another tooltip closed within `graceMs`; otherwise the open delay for the trigger kind. */
export function tooltipDelay(kind: "hover" | "focus", sinceLastCloseMs: number, hoverDelay: number, graceMs = 300, focusDelay = 150): number {
  if (sinceLastCloseMs <= graceMs) return 0;
  return kind === "focus" ? focusDelay : hoverDelay;
}
/** Parse a CSS time token ("400ms", ".4s") to ms; falls back when it is not a time. */
export function parseCssTime(v: string, fallback: number): number {
  const m = /^\s*(-?\d*\.?\d+)\s*(ms|s)\s*$/.exec(v);
  if (!m) return fallback;
  const n = parseFloat(m[1]!) * (m[2] === "s" ? 1000 : 1);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
