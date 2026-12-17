import { useEffect, useState } from "react";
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
  useEffect(() => {
    if (!api) return;
    let active = true;
    let receivedEvent = false;
    const unsubscribeEvent = api.onStatus((next) => { receivedEvent = true; if (active) setStatus(next); });
    void api.get().then((next) => { if (active && !receivedEvent) setStatus(next); }).catch(() => { if (active && !receivedEvent) setStatus({ state: "error", version: "unknown", message: "Could not load update status." }); });
    return () => { active = false; unsubscribeEvent(); };
  }, [api]);
  const [installError, setInstallError] = useState("");
  const state = status?.state ?? "unavailable";
  const labels = {
    idle: "Ready to check", checking: "Checking for updates…", downloading: "Downloading update",
    installing: "Restart requested. Installing update.",
    ready: "Update ready to install", uptodate: "Maya AI is up to date",
    error: "Could not check for updates", unavailable: "Updates are available in the installed Windows app",
  };
  return <>
    <Group title="Software update" hint="Maya AI checks at startup and daily, downloads updates in the background, and installs them when you quit.">
      <div className="set-update-card" role="status" aria-live="polite">
        <strong>{labels[state]}</strong>
        <p className="set-hint">Installed version {status?.version ?? "unavailable"}{status?.latest ? ` · Latest ${status.latest}` : ""}</p>
        {status?.checkedAt && <p className="set-hint">Last checked {new Date(status.checkedAt).toLocaleString()}</p>}
        {state === "downloading" && <progress max={100} value={status?.percent ?? 0} aria-label="Update download progress" />}
        {status?.message && (state === "error" || state === "ready") && <p className="set-hint">{status.message}</p>}
        {installError && <p className="set-hint" role="alert">{installError}</p>}
        <div className="set-actions">
          <button className="btn small" disabled={!api || ["unavailable", "checking", "downloading", "ready", "installing"].includes(state)} onClick={() => void api?.check()}>Check for updates</button>
          {state === "ready" && <button className="btn primary small" onClick={() => { setInstallError(""); void api?.install().catch(() => setInstallError("Could not request a restart. Save your work and try again.")); }}>Restart and install</button>}
        </div>
      </div>
    </Group>
    <Group title="Details">
      <dl className="set-update-details">
        <div><dt>Installed version</dt><dd>{status?.version ?? "Unavailable"}</dd></div>
        <div><dt>Latest version</dt><dd>{status?.latest ?? "Not checked"}</dd></div>
        <div><dt>Last checked</dt><dd>{status?.checkedAt ? new Date(status.checkedAt).toLocaleString() : "Not yet"}</dd></div>
        {status?.releaseDate && <div><dt>Released</dt><dd>{new Date(status.releaseDate).toLocaleDateString()}</dd></div>}
        {status?.size != null && <div><dt>Download size</dt><dd>{(status.size / 1048576).toFixed(1)} MB</dd></div>}
      </dl>
    </Group>
    {status?.notes && <Group title="Release notes"><p className="set-update-notes">{status.notes}</p></Group>}
  </>;
}
