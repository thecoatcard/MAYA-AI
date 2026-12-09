import { forwardRef, useCallback, useEffect, useRef, useState, type ButtonHTMLAttributes, type MouseEvent, type ReactNode } from "react";
import { CheckIcon } from "../components/Icons.js";
import { cx } from "./cx.js";
import { buttonState, guardClick, type ButtonVariant, type ControlSize } from "./state.js";
import { Spinner, useDelayedFlag } from "./Spinner.js";
import { Tooltip } from "./Tooltip.js";

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "disabled"> {
  variant?: ButtonVariant;
  size?: ControlSize;
  /** icon before the label (14 px icon) */
  iconLeading?: ReactNode;
  iconTrailing?: ReactNode;
  /** busy: spinner replaces the leading icon after 200 ms, label and width are kept, clicks are ignored, aria-busy */
  loading?: boolean;
  /** disabled stays focusable (aria-disabled) so a Tooltip can say why */
  disabled?: boolean;
  /** brief success state (check icon and `successLabel`), see useFlash */
  success?: boolean;
  successLabel?: string;
  full?: boolean;
}

/** One-shot flag that turns itself off after `ms` (success feedback for instant actions, 1.2 s in the doc). */
export function useFlash(ms = 1200): [boolean, () => void] {
  const [on, setOn] = useState(false);
  const t = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(t.current), []);
  return [on, useCallback(() => { setOn(true); clearTimeout(t.current); t.current = setTimeout(() => setOn(false), ms); }, [ms])];
}

/** Button: primary, secondary, ghost, danger (solid), danger-ghost, link. Default type is "button". Keyboard: Enter and Space (native). */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "secondary", size = "md", iconLeading, iconTrailing, loading, disabled, success, successLabel, full, className, children, onClick, type = "button", ...rest }, ref,
) {
  const st = buttonState({ variant, size, loading, disabled, full, success, className });
  const spin = useDelayedFlag(!!loading);
  const lead = success ? <CheckIcon size={14} /> : spin ? <Spinner size={14} /> : iconLeading;
  return (
    <button ref={ref} type={type} {...rest} className={st.className} aria-disabled={st.ariaDisabled} aria-busy={st.ariaBusy} aria-pressed={rest["aria-pressed"] ?? st.ariaPressed} onClick={guardClick<MouseEvent<HTMLButtonElement>>(st.blocked, onClick)}>
      {lead && <span className="ui-btn__icon" aria-hidden="true">{lead}</span>}
      {children != null && <span className="ui-btn__label">{success && successLabel ? successLabel : children}</span>}
      {iconTrailing && <span className="ui-btn__icon" aria-hidden="true">{iconTrailing}</span>}
      {success && successLabel && <span className="ui-vh" role="status">{successLabel}</span>}
    </button>
  );
});

export interface IconButtonProps extends Omit<ButtonProps, "children" | "iconLeading" | "iconTrailing" | "full" | "aria-label"> {
  /** required: the accessible name, also the tooltip text */
  "aria-label": string;
  /** the icon (16 px) */
  icon: ReactNode;
  /** toggle button state (aria-pressed): on = accent soft fill */
  pressed?: boolean;
  /** shortcut keys shown in the tooltip */
  shortcut?: string[];
  /** small dot or count in the top-right corner */
  badge?: ReactNode;
  /** hide the tooltip (when the control sits next to its own visible label) */
  noTooltip?: boolean;
}

/** Icon-only button, 28 (sm) / 32 (md) px square. The label is the accessible name and the Tooltip; `title` is not used. */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { icon, pressed, shortcut, badge, noTooltip, variant = "ghost", size = "md", loading, disabled, success, className, onClick, type = "button", "aria-label": label, ...rest }, ref,
) {
  const st = buttonState({ variant, size, loading, disabled, success, iconOnly: true, pressed, className });
  const spin = useDelayedFlag(!!loading);
  const btn = (
    <button ref={ref} type={type} {...rest} aria-label={label} className={st.className} aria-disabled={st.ariaDisabled} aria-busy={st.ariaBusy} aria-pressed={st.ariaPressed} onClick={guardClick<MouseEvent<HTMLButtonElement>>(st.blocked, onClick)}>
      <span className="ui-btn__icon" aria-hidden="true">{success ? <CheckIcon size={16} /> : spin ? <Spinner size={16} /> : icon}</span>
      {badge != null && <span className="ui-btn__badge" aria-hidden="true">{badge}</span>}
    </button>
  );
  return noTooltip ? btn : <Tooltip label={label} shortcut={shortcut}>{btn}</Tooltip>;
});
