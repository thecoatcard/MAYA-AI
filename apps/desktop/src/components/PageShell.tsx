import type { ReactNode } from "react";
import type { RequestState } from "../hooks/useTransport.js";
import { RefreshIcon } from "./Icons.js";
import { PageToolbar } from "./PageToolbar.js";

export function PageShell({ title, actions, children, wide }: { title: string; subtitle?: string; actions?: ReactNode; children: ReactNode; /** allow a wider body (two-pane pages) */ wide?: boolean }) {
  return (
    <section className={`page${wide ? " page-wide" : ""}`} aria-label={title}>
      <PageToolbar title={title} actions={actions} />
      <div className="page-body">
        {children}
      </div>
    </section>
  );
}

export const RefreshButton = ({ onClick, label = "Refresh" }: { onClick: () => void; label?: string }) => (
  <button className="btn small" onClick={onClick}><RefreshIcon size={14} /> {label}</button>
);

/** Shared loading / unsupported / error states. Returns null when `data` should render. */
export function RequestStatus({ r, what }: { r: Pick<RequestState<unknown>, "data" | "loading" | "unsupported" | "error">; what: string }) {
  if (r.data !== undefined) return null;
  if (r.loading) return <div role="status" aria-label={`Loading ${what}`}><span className="skeleton-lines wide" aria-hidden="true"><i /><i /><i /></span></div>;
  if (r.unsupported) return <p className="empty-note">{what[0]!.toUpperCase() + what.slice(1)} is not available in this backend version yet.</p>;
  return <p className="empty-note error">Could not load {what}: {r.error}</p>;
}
