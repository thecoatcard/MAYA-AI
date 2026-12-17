import { useEffect, useRef, useState } from "react";
import { Group } from "./ui.js";

type UpdateStatus = {
  state: "idle" | "checking" | "downloading" | "ready" | "installing" | "uptodate" | "error" | "unavailable";
  version: string;
  latest?: string | null;
  checkedAt?: number | null;
  releaseDate?: string | null;
  notes?: string;
  percent?: number;
  size?: number | null;
  message?: string | null;
  phase?: "check" | "download";
  previous?: { latest?: string; checkedAt?: number; releaseDate?: string; size?: number; notes?: string };
};
export type UpdatesApi = {
  get(): Promise<UpdateStatus>;
  check(): Promise<UpdateStatus>;
  install(): Promise<UpdateStatus>;
  onStatus(cb: (status: UpdateStatus) => void): () => void;
};

export function UpdatesSection() {
  const api = window.coatcard?.updates;
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const statusGeneration = useRef(0);
  const checkPending = useRef(false);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState("");
  useEffect(() => {
    if (!api) return;
    let active = true;
    let receivedEvent = false;
    const unsubscribeEvent = api.onStatus((next) => { receivedEvent = true; if (active) { statusGeneration.current++; setStatus(next); } });
    void api.get().then((next) => { if (active && !receivedEvent) setStatus(next); }).catch(() => { if (active && !receivedEvent) setStatus({ state: "error", version: "unknown", message: "Could not load update status." }); });
    return () => { active = false; unsubscribeEvent(); };
  }, [api]);
  const [installError, setInstallError] = useState("");
  const state = status?.state ?? (api ? "loading" : "unavailable");
  const check = async () => {
    if (!api || checkPending.current) return;
    checkPending.current = true;
    setChecking(true);
    setCheckError("");
    const generation = statusGeneration.current;
    try {
      const next = await api.check();
      if (statusGeneration.current === generation) setStatus(next);
    } catch {
      if (statusGeneration.current === generation) setCheckError("Could not check for updates. Try again.");
    } finally {
      checkPending.current = false;
      setChecking(false);
    }
  };
  const labels = {
    loading: "Loading update status…", idle: "Ready to check", checking: "Checking for updates…", downloading: "Downloading update",
    installing: "Restart requested. Installing update.",
    ready: "Update ready to install", uptodate: "Maya AI is up to date",
    error: status?.phase === "download" ? "Update download failed" : "Could not check for updates", unavailable: "Updates are available in the installed Windows app",
  };
  return <>
    <Group title="Software update" hint="Maya AI checks at startup and daily, downloads updates in the background, and installs them when you quit.">
      <div className="set-update-card" role="status" aria-live="polite">
        <strong>{labels[state]}</strong>
        <p className="set-hint">Installed version {status?.version ?? "unavailable"}{status?.latest ? ` · Latest ${status.latest}` : ""}</p>
        {status?.checkedAt && <p className="set-hint">Last checked {new Date(status.checkedAt).toLocaleString()}</p>}
        {state === "downloading" && <progress max={100} value={typeof status?.percent === 'number' && Number.isFinite(status.percent) ? Math.max(0, Math.min(100, status.percent)) : undefined} aria-label="Update download progress" />}
        {status?.message && (state === "error" || state === "ready") && <p className="set-hint">{status.message}</p>}
        {checkError && <p className="set-hint" role="alert">{checkError}</p>}
        {installError && <p className="set-hint" role="alert">{installError}</p>}
        <div className="set-actions">
          <button className="btn small" disabled={!api || checking || ["loading", "unavailable", "checking", "downloading", "ready", "installing"].includes(state)} onClick={() => void check()}>Check for updates</button>
          {state === "ready" && <button className="btn primary small" onClick={() => { setInstallError(""); void api?.install().catch(() => setInstallError("Could not request a restart. Save your work and try again.")); }}>Restart and install</button>}
        </div>
      </div>
    </Group>
    <Group title="Details">
      <dl className="set-update-details">
        <div><dt>Installed version</dt><dd>{status?.version ?? "Unavailable"}</dd></div>
        <div><dt>Latest version</dt><dd>{status?.latest ?? "Not checked"}</dd></div>
        {!status?.latest && status?.previous?.latest && <div><dt>Last confirmed version</dt><dd>{status.previous.latest}</dd></div>}
        <div><dt>Last checked</dt><dd>{status?.checkedAt ? new Date(status.checkedAt).toLocaleString() : "Not yet"}</dd></div>
        {status?.releaseDate && <div><dt>Released</dt><dd>{new Date(status.releaseDate).toLocaleDateString()}</dd></div>}
        {status?.size != null && <div><dt>Download size</dt><dd>{(status.size / 1048576).toFixed(1)} MB</dd></div>}
      </dl>
    </Group>
    {status?.notes && <Group title="Release notes"><p className="set-update-notes">{status.notes}</p></Group>}
  </>;
}
