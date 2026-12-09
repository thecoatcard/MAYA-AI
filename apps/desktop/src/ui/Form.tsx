import { cloneElement, createContext, forwardRef, isValidElement, useContext, useEffect, useId, useRef, type ButtonHTMLAttributes, type ChangeEvent, type InputHTMLAttributes, type KeyboardEvent, type ReactElement, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { AlertIcon, CheckCircleIcon, CheckIcon, ChevronDown, CloseIcon, SearchIcon } from "../components/Icons.js";
import { IconButton } from "./Button.js";
import { cx, mergeRefs } from "./cx.js";
import { autoGrowHeight, useControllable, useIsoLayoutEffect } from "./hooks/index.js";
import { Spinner } from "./Spinner.js";
import { fieldAria, fieldIds, joinIds, type ControlSize } from "./state.js";

/* ------------------------------------------------------------------ FormField */

export interface ControlA11y { id: string; "aria-describedby"?: string; "aria-invalid"?: true; "aria-required"?: true }
export interface FormFieldProps {
  label: ReactNode;
  hint?: ReactNode;
  /** error text: sets aria-invalid on the control and is announced (polite live region) */
  error?: string | null;
  /** success text, only after an asynchronous check (for example "Connection works") */
  success?: string | null;
  required?: boolean;
  /** "stacked" label above (default) or "row": label and description left, control right */
  layout?: "stacked" | "row";
  id?: string;
  className?: string;
  /** a single control element (it receives id and aria props) or a render function */
  children: ReactElement<Record<string, unknown>> | ((a: ControlA11y) => ReactNode);
}
/** Label + hint + control + message, wired with htmlFor, aria-describedby and aria-invalid (docs 9.17). */
export function FormField({ label, hint, error, success, required, layout = "stacked", id, className, children }: FormFieldProps) {
  const auto = useId();
  const ids = fieldIds(id ?? `f${auto.replace(/:/g, "")}`);
  const a11y = fieldAria({ ids, hasHint: !!hint, error, required }) as ControlA11y;
  if (success && !error) a11y["aria-describedby"] = joinIds(a11y["aria-describedby"], ids.error);
  const control = typeof children === "function" ? children(a11y)
    : isValidElement(children) ? cloneElement(children, { ...a11y, "aria-describedby": joinIds(a11y["aria-describedby"], children.props["aria-describedby"] as string | undefined), ...(error ? { invalid: true } : null) } as Record<string, unknown>) : children;
  return (
    <div className={cx("ui-field", layout === "row" && "ui-field--row", className)}>
      <div className="ui-field__head">
        <label htmlFor={ids.control} className="ui-field__label">{label}{required && <span className="ui-field__req"> (required)</span>}</label>
        {hint && <p id={ids.hint} className="ui-field__hint">{hint}</p>}
      </div>
      <div className="ui-field__control">
        {control}
        <p id={ids.error} className={cx("ui-field__msg", error && "is-error", success && !error && "is-success")} aria-live="polite">
          {error ? <><AlertIcon size={12} /><span>{error}</span></> : success ? <><CheckCircleIcon size={12} /><span>{success}</span></> : null}
        </p>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ Input */

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size"> {
  size?: ControlSize;
  /** error state: red border and aria-invalid (FormField sets this from `error`) */
  invalid?: boolean;
  /** async validation or search in flight: trailing spinner */
  loading?: boolean;
  /** async check passed: trailing check */
  success?: boolean;
  leading?: ReactNode;
  trailing?: ReactNode;
  wrapperClassName?: string;
}
/** Text input. States: hover, focus-visible ring, disabled, read-only, invalid, loading, success. */
export const Input = forwardRef<HTMLInputElement, InputProps>(function Input({ size = "md", invalid, loading, success, leading, trailing, className, wrapperClassName, ...rest }, ref) {
  const end = loading ? <Spinner size={14} /> : success ? <span className="ui-input__ok"><CheckCircleIcon size={14} /></span> : trailing;
  return (
    <span className={cx("ui-input", `ui-input--${size}`, !!leading && "has-lead", !!end && "has-trail", wrapperClassName)}>
      {leading && <span className="ui-input__lead" aria-hidden="true">{leading}</span>}
      <input ref={ref} {...rest} className={cx("ui-input__el", className)} aria-invalid={invalid || rest["aria-invalid"] ? true : undefined} aria-busy={loading ? true : undefined} />
      {end && <span className="ui-input__trail">{end}</span>}
    </span>
  );
});

/* ------------------------------------------------------------------ Textarea */

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> { invalid?: boolean; /** grow with content up to maxRows */ autoGrow?: boolean; minRows?: number; maxRows?: number }
/** Multi-line input. `autoGrow` sizes it to its content between minRows (default 2) and maxRows (default 8). */
export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea({ invalid, autoGrow, minRows = 2, maxRows = 8, className, value, onChange, ...rest }, ref) {
  const el = useRef<HTMLTextAreaElement | null>(null);
  const fit = () => {
    const t = el.current; if (!t || !autoGrow) return;
    const cs = getComputedStyle(t);
    const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.4;
    const chrome = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) + parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
    t.style.height = "auto";
    const r = autoGrowHeight(t.scrollHeight, lh, chrome, minRows, maxRows);
    t.style.height = `${r.height}px`;
    t.style.overflowY = r.overflowing ? "auto" : "hidden";
  };
  useIsoLayoutEffect(fit, [value, autoGrow, minRows, maxRows]);
  return <textarea ref={mergeRefs(el, ref)} rows={minRows} {...rest} value={value} onChange={(e: ChangeEvent<HTMLTextAreaElement>) => { onChange?.(e); if (value === undefined) fit(); }} className={cx("ui-textarea", autoGrow && "is-autogrow", className)} aria-invalid={invalid || rest["aria-invalid"] ? true : undefined} />;
});

/* ------------------------------------------------------------------ Select (native based) */

export interface SelectProps extends Omit<SelectHTMLAttributes<HTMLSelectElement>, "size"> { size?: ControlSize; invalid?: boolean; loading?: boolean; wrapperClassName?: string }
/**
 * Native `<select>` styled like Input with a trailing chevron (keeps the OS list, type-ahead and full keyboard support for free).
 * Pass className="pn-select" to keep the compact panel look of the existing panel selects.
 */
export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select({ size = "md", invalid, loading, className, wrapperClassName, children, ...rest }, ref) {
  return (
    <span className={cx("ui-select", `ui-select--${size}`, wrapperClassName)}>
      <select ref={ref} {...rest} className={cx("ui-select__el", className)} aria-invalid={invalid || rest["aria-invalid"] ? true : undefined} aria-busy={loading ? true : undefined}>{children}</select>
      <span className="ui-select__chev" aria-hidden="true">{loading ? <Spinner size={12} /> : <ChevronDown size={12} />}</span>
    </span>
  );
});

/* ------------------------------------------------------------------ SearchInput */

export interface SearchInputProps extends Omit<InputProps, "type" | "leading" | "trailing" | "value" | "defaultValue" | "onChange"> {
  value?: string; defaultValue?: string; onChange?: (value: string) => void;
  /** accessible name (required: there is no visible label) */
  "aria-label": string;
}
/** Search field: leading icon, clear button when non-empty, Escape clears (and stops there when it did). `role=search` on the wrapper. */
export const SearchInput = forwardRef<HTMLInputElement, SearchInputProps>(function SearchInput({ value, defaultValue = "", onChange, onKeyDown, placeholder = "Search", wrapperClassName, ...rest }, ref) {
  const [v, setV] = useControllable<string>(value, defaultValue, onChange);
  const inner = useRef<HTMLInputElement | null>(null);
  const clear = () => { setV(""); inner.current?.focus(); };
  return (
    <div role="search" className={cx("ui-search", wrapperClassName)}>
      <Input ref={mergeRefs(inner, ref)} {...rest} type="search" value={v} placeholder={placeholder} onChange={(e) => setV(e.target.value)} leading={<SearchIcon size={14} />}
        onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => { onKeyDown?.(e); if (e.key === "Escape" && v) { e.preventDefault(); e.stopPropagation(); clear(); } }}
        trailing={v ? <IconButton aria-label="Clear search" icon={<CloseIcon size={14} />} size="sm" onClick={clear} className="ui-search__clear" /> : undefined} />
    </div>
  );
});

/* ------------------------------------------------------------------ Checkbox, Radio */

export interface CheckboxProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "size"> { label?: ReactNode; description?: ReactNode; indeterminate?: boolean; invalid?: boolean }
/** Checkbox with label and optional description. 16 px box, 28 px row hit area, indeterminate dash. Native input underneath. */
export const Checkbox = forwardRef<HTMLInputElement, CheckboxProps>(function Checkbox({ label, description, indeterminate, invalid, className, ...rest }, ref) {
  const el = useRef<HTMLInputElement | null>(null);
  useEffect(() => { if (el.current) el.current.indeterminate = !!indeterminate; }, [indeterminate]);
  const did = useId();
  return (
    <label className={cx("ui-check", rest.disabled && "is-disabled", invalid && "is-invalid", className)}>
      <input ref={mergeRefs(el, ref)} type="checkbox" {...rest} className="ui-check__input" aria-invalid={invalid ? true : undefined} aria-describedby={joinIds(rest["aria-describedby"], description ? did : undefined)} />
      <span className="ui-check__box" aria-hidden="true">{indeterminate ? <span className="ui-check__dash" /> : <CheckIcon size={12} />}</span>
      {(label || description) && <span className="ui-check__text">{label}{description && <span id={did} className="ui-check__desc">{description}</span>}</span>}
    </label>
  );
});

interface RadioCtx { name: string; value: string | undefined; onChange: (v: string) => void; disabled?: boolean }
const RadioContext = createContext<RadioCtx | null>(null);

export interface RadioGroupProps { value?: string; defaultValue?: string; onChange?: (value: string) => void; name?: string; label: string; disabled?: boolean; orientation?: "vertical" | "horizontal"; children: ReactNode; className?: string; invalid?: boolean }
/** Group of radios (native inputs, so arrow keys and roving focus are the browser's). `label` names the group. */
export function RadioGroup({ value, defaultValue, onChange, name, label, disabled, orientation = "vertical", children, className, invalid }: RadioGroupProps) {
  const auto = useId();
  const [v, setV] = useControllable<string | undefined>(value, defaultValue, onChange as ((v: string | undefined) => void) | undefined);
  return (
    <RadioContext.Provider value={{ name: name ?? `r${auto.replace(/:/g, "")}`, value: v, onChange: (x) => setV(x), disabled }}>
      <div role="radiogroup" aria-label={label} aria-invalid={invalid ? true : undefined} className={cx("ui-radiogroup", orientation === "horizontal" && "ui-radiogroup--h", className)}>{children}</div>
    </RadioContext.Provider>
  );
}
export interface RadioProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "size" | "value"> { value: string; label: ReactNode; description?: ReactNode }
export const Radio = forwardRef<HTMLInputElement, RadioProps>(function Radio({ value, label, description, className, disabled, ...rest }, ref) {
  const g = useContext(RadioContext);
  const did = useId();
  const off = disabled || g?.disabled;
  return (
    <label className={cx("ui-check", "ui-check--radio", off && "is-disabled", className)}>
      <input ref={ref} type="radio" {...rest} value={value} name={g?.name ?? rest.name} checked={g ? g.value === value : rest.checked} disabled={off} onChange={(e) => { rest.onChange?.(e); g?.onChange(value); }} className="ui-check__input" aria-describedby={joinIds(rest["aria-describedby"], description ? did : undefined)} />
      <span className="ui-check__box" aria-hidden="true"><span className="ui-check__dot" /></span>
      <span className="ui-check__text">{label}{description && <span id={did} className="ui-check__desc">{description}</span>}</span>
    </label>
  );
});

/* ------------------------------------------------------------------ Switch */

export interface SwitchProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onChange" | "value" | "type"> {
  checked?: boolean; defaultChecked?: boolean; onCheckedChange?: (checked: boolean) => void;
  label?: ReactNode; description?: ReactNode;
  /** change applying: thumb shows a spinner, aria-busy, clicks ignored */
  loading?: boolean;
  invalid?: boolean;
}
/** `role=switch` for immediate effects. Space and Enter toggle. Needs a visible `label` or an `aria-label`. */
export const Switch = forwardRef<HTMLButtonElement, SwitchProps>(function Switch({ checked, defaultChecked = false, onCheckedChange, label, description, loading, invalid, disabled, className, onClick, ...rest }, ref) {
  const [on, set] = useControllable<boolean>(checked, defaultChecked, onCheckedChange);
  const did = useId();
  const lid = `${did}l`;
  const blocked = !!(disabled || loading);
  return (
    <span className={cx("ui-switch-row", className)}>
      <button ref={ref} type="button" role="switch" aria-checked={on} aria-busy={loading ? true : undefined} aria-disabled={blocked ? true : undefined} aria-invalid={invalid ? true : undefined}
        aria-labelledby={label ? lid : undefined} aria-describedby={joinIds(rest["aria-describedby"], description ? did : undefined)} {...rest}
        className={cx("ui-switch", on && "is-on", loading && "is-loading", disabled && "is-disabled")}
        onClick={(e) => { onClick?.(e as never); if (!blocked) set(!on); }}>
        <span className="ui-switch__thumb">{loading && <Spinner size={12} />}</span>
      </button>
      {(label || description) && <span className="ui-switch__text" onClick={() => { if (!blocked) set(!on); }}>{label && <span id={lid} className="ui-switch__label">{label}</span>}{description && <span id={did} className="ui-check__desc">{description}</span>}</span>}
    </span>
  );
});

