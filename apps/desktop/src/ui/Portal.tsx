import type { ReactNode } from "react";
import { createPortal } from "react-dom";

/** Renders children into document.body (the overlay layer). Client-only app: renders nothing when there is no document (server render in tests). */
export function Portal({ children }: { children: ReactNode }) {
  return typeof document === "undefined" ? null : createPortal(children, document.body);
}
