import type { HTMLAttributes, ReactNode } from "react";
import { CloseIcon } from "../components/Icons.js";
import { IconButton } from "./Button.js";
import { cx } from "./cx.js";
import { badgeText, type Tone } from "./state.js";

const toneAttr = (t: Tone | undefined) => (t && t !== "neutral" ? t : undefined);

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> { count: number; tone?: "neutral" | "accent" | "attention"; max?: number }
/** Count badge: 16 px pill, tabular numbers. The number is the content (never colour-only). */
export function Badge({ count, tone = "neutral", max, className, ...rest }: BadgeProps) {
  return <span {...rest} className={cx("ui-badge", `ui-badge--${tone}`, className)}>{badgeText(count, max)}</span>;
}

export interface TagProps extends Omit<HTMLAttributes<HTMLSpanElement>, "children"> {
  children: ReactNode;
  tone?: Tone;
  /** 12 px icon before the text: tones never rely on colour alone (text is always present) */
  icon?: ReactNode;
  /** shows a trailing remove button with aria-label "Remove <label>" */
  onRemove?: () => void;
  /** plain-text label used for the remove button name (defaults to children when it is a string) */
  removeLabel?: string;
}
/** Label chip using the tone recipe (`data-tone`): tinted fill, readable text. Static unless removable. */
export function Tag({ children, tone = "neutral", icon, onRemove, removeLabel, className, ...rest }: TagProps) {
  const name = removeLabel ?? (typeof children === "string" ? children : "item");
  return (
    <span {...rest} className={cx("ui-tag", tone === "neutral" && "ui-tag--neutral", onRemove && "ui-tag--removable", className)} data-tone={toneAttr(tone)}>
      {icon && <span className="ui-tag__icon" aria-hidden="true">{icon}</span>}
      <span className="ui-tag__text">{children}</span>
      {onRemove && <IconButton aria-label={`Remove ${name}`} icon={<CloseIcon size={12} />} size="sm" className="ui-tag__x" onClick={onRemove} />}
    </span>
  );
}
/** Removable chip (mention chips, attachments): a Tag with `onRemove`. */
export const Chip = Tag;

export interface StatusDotProps extends HTMLAttributes<HTMLSpanElement> { tone?: Tone; /** required text: a dot alone is colour-only */ label: string; /** visually hidden label (use only when the surrounding text already says it) */ hideLabel?: boolean }
/** 8 px status dot plus its text label. */
export function StatusDot({ tone = "neutral", label, hideLabel, className, ...rest }: StatusDotProps) {
  return (
    <span {...rest} className={cx("ui-status", className)} data-tone={toneAttr(tone)}>
      <span className="ui-status__dot" aria-hidden="true" />
      <span className={hideLabel ? "ui-vh" : "ui-status__label"}>{label}</span>
    </span>
  );
}
