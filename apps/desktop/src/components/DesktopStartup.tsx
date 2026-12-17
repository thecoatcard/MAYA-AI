import { useEffect, useState } from "react";

export type DesktopStartupStatus = {
  phase: "starting" | "retrying" | "failed" | "ready";
  failures: number;
  message?: string | null;
  recoveryId?: number;
};
export type DesktopStartupApi = {
  get(): Promise<DesktopStartupStatus>;
  onStatus(cb: (status: DesktopStartupStatus) => void): () => void;
};

/** A healthy snapshot from before this renderer mounted needs no historical warning. */
export function startupView(status: DesktopStartupStatus | undefined, fresh: boolean, dismissed: number) {
  if (!status) return null;
  if (status.phase !== "ready") return { message: status.message ?? "Starting the desktop service.", recoveryId: 0 };
  const recoveryId = status.recoveryId ?? 0;
  return fresh && recoveryId > dismissed ? { message: "The desktop service is ready again.", recoveryId } : null;
}

export function DesktopStartup() {
  const api = window.coatcard?.startup;
  const [notice, setNotice] = useState<{ status: DesktopStartupStatus; fresh: boolean }>();
  const [dismissed, dismiss] = useState(0);
  useEffect(() => {
    if (!api) return;
    let active = true;
    let received = false;
    const unsubscribe = api.onStatus((next) => { received = true; if (active) setNotice({ status: next, fresh: true }); });
    void api.get().then((next) => { if (active && !received) setNotice({ status: next, fresh: false }); }, () => {});
    return () => { active = false; unsubscribe(); };
  }, [api]);
  const status = notice?.status;
  const view = startupView(status, notice?.fresh === true, dismissed);
  if (!status || !view) return null;
  return <aside role={status.phase === "failed" ? "alert" : "status"}
    style={{ position: "fixed", top: "48px", insetInline: "12px", zIndex: 1000, padding: "12px", background: "var(--bg, Canvas)", color: "var(--fg, CanvasText)", border: "1px solid currentColor" }}>
    {view.message}{" "}
    {status.phase === "ready" && <button className="btn small" onClick={() => dismiss(view.recoveryId)}>Dismiss</button>}
    {status.phase === "retrying" ? "Retrying automatically." : status.phase === "failed" ? "Close and reopen Maya AI to try again." : ""}
  </aside>;
}
