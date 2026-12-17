import { useEffect, useState } from "react";

export type DesktopStartupStatus = {
  phase: "starting" | "retrying" | "failed" | "ready";
  failures: number;
  message?: string | null;
  lastFailure?: string | null;
};
export type DesktopStartupApi = {
  get(): Promise<DesktopStartupStatus>;
  onStatus(cb: (status: DesktopStartupStatus) => void): () => void;
};

export function DesktopStartup() {
  const api = window.coatcard?.startup;
  const [status, setStatus] = useState<DesktopStartupStatus>();
  const [dismissedFailures, dismiss] = useState(0);
  useEffect(() => {
    if (!api) return;
    let active = true;
    let received = false;
    const unsubscribe = api.onStatus((next) => { received = true; if (active) setStatus(next); });
    void api.get().then((next) => { if (active && !received) setStatus(next); }, () => {});
    return () => { active = false; unsubscribe(); };
  }, [api]);
  if (!status || (status.phase === "ready" && (!status.lastFailure || status.failures <= dismissedFailures))) return null;
  return <aside role={status.phase === "failed" ? "alert" : "status"}
    style={{ position: "fixed", top: "48px", insetInline: "12px", zIndex: 1000, padding: "12px", background: "var(--bg, Canvas)", color: "var(--fg, CanvasText)", border: "1px solid currentColor" }}>
    {status.phase === "ready" ? `${status.lastFailure} The service has recovered.` : status.message ?? "Starting the desktop service."}{" "}
    {status.phase === "ready" && <button className="btn small" onClick={() => dismiss(status.failures)}>Dismiss</button>}
    {status.phase === "retrying" ? "Retrying automatically." : status.phase === "failed" ? "Close and reopen Maya AI to try again." : ""}
  </aside>;
}
