import type { ComponentType, ReactNode } from "react";

/** Friendly empty state used by the secondary pages. */
export function EmptyCard({ icon: Icon, title, children }: { icon: ComponentType<{ size?: number }>; title: string; children?: ReactNode }) {
  return (
    <div className="empty-card" role="status">
      <span className="empty-card-icon" aria-hidden="true"><Icon size={26} /></span>
      <h3>{title}</h3>
      {children ? <p>{children}</p> : null}
    </div>
  );
}
