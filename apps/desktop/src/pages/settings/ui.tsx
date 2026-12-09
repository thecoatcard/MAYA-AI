import { isValidElement, useId, type ReactElement, type ReactNode } from "react";
import { FormField, Input, Segmented as SegmentedControl, Select, Switch } from "../../ui/index.js";

/** A titled block inside a settings section. */
export function Group({ title, hint, children, id }: { title?: string; hint?: ReactNode; children: ReactNode; id?: string }) {
  return (
    <section className="set-group" id={id} aria-label={title}>
      {title && <h3 className="set-group-title">{title}</h3>}
      {hint && <p className="set-hint">{hint}</p>}
      {children}
    </section>
  );
}

/** Label + description on the left, the control on the right (wraps under the text when narrow). */
export function Row({ label, hint, children, htmlFor }: { label: ReactNode; hint?: ReactNode; children?: ReactNode; htmlFor?: string }) {
  const labelId = useId();
  const primitiveControl = isValidElement(children) && (children.type === Input || children.type === Select || children.type === "input" || children.type === "select" || children.type === "textarea");
  if (primitiveControl) return <FormField className="set-row" layout="row" label={label} hint={hint} id={htmlFor}>{children as ReactElement<Record<string, unknown>>}</FormField>;
  return (
    <div className="ui-field ui-field--row set-row">
      <div className="ui-field__head">
        <span id={labelId} className="ui-field__label">{label}</span>
        {hint && <p className="ui-field__hint">{hint}</p>}
      </div>
      <div className="ui-field__control" role="group" aria-labelledby={labelId}>{children}</div>
    </div>
  );
}

export function Toggle({ checked, onChange, label, hint }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: ReactNode }) {
  return <Switch checked={checked} onCheckedChange={onChange} label={label} description={hint} />;
}

export function Segmented<T extends string>({ value, onChange, items, label }: { value: T; onChange: (v: T) => void; items: { id: T; label: string }[]; label: string }) {
  return <SegmentedControl value={value} onChange={onChange} items={items} label={label} />;
}
