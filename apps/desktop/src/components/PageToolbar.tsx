import type { ReactNode } from "react";

/** Shared 40px page heading and action row for editor activities. */
export function PageToolbar({ title, actions }: { title: string; actions?: ReactNode }) {
  return (
    <header className="page-toolbar">
      <h1>{title}</h1>
      {actions ? <div className="page-actions">{actions}</div> : null}
    </header>
  );
}
