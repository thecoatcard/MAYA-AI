import type { Transport } from "../transport.js";

/** Only these counts are retained by UI state; raw runs and records never reach the view. */
export type FilePilotRecovery = { blocked: boolean; unknownCount: number };
export const FILE_PILOT_RECOVERY = "chat.filePilot.recovery";

export function summarizeFilePilotRecovery(value: unknown): FilePilotRecovery | null {
  if (!value || typeof value !== "object") return null;
  const { enabled, blocked, blockedReason, attempts } = value as Record<string, unknown>;
  if (enabled !== true) return null;
  if (typeof blocked !== "boolean" || !Array.isArray(attempts) || attempts.length > 1_000) {
    return { blocked: true, unknownCount: 0 };
  }
  const unknownCount = attempts.reduce((n: number, item: unknown) =>
    n + Number(!!item && typeof item === "object" && "status" in item && item.status === "outcome_unknown"), 0);
  // The exclusive claim deliberately blocks new writes during a healthy write.
  // That is not a recovery incident; genuine unknown outcomes still win.
  if (blockedReason === "running" && unknownCount === 0) return null;
  return blocked || unknownCount > 0 ? { blocked, unknownCount } : null;
}

export function filePilotRecoveryMessage({ blocked, unknownCount }: FilePilotRecovery): { title: string; message: string } {
  if (unknownCount) return {
    title: unknownCount === 1 ? "One file action has an unknown outcome" : `${unknownCount} file actions have unknown outcomes`,
    message: `Check the workspace files before trying again. No action was automatically retried.${blocked ? " The file pilot is paused." : ""}`,
  };
  return {
    title: "File pilot recovery is unavailable",
    message: "The file pilot is paused. Check the workspace before trying again. No action was automatically retried.",
  };
}


/** Subscribe only to bounded status. Startup/workspace/reconnect never re-issue the interrupted action. */
export function observeFilePilotRecovery(tp: Transport, update: (status: FilePilotRecovery | null) => void): () => void {
  let revision = 0;
  let live = true;
  const refresh = () => {
    const requestedAt = ++revision;
    void tp.request<unknown>(FILE_PILOT_RECOVERY).then((data) => {
      if (live && revision === requestedAt) update(summarizeFilePilotRecovery(data));
    }, () => { /* Older sidecar or disconnection. Never send action requests from recovery. */ });
  };
  const stop = tp.onEvent((event, data) => {
    if (event === FILE_PILOT_RECOVERY) {
      ++revision; // push status is newer than any in-flight initial query
      update(summarizeFilePilotRecovery(data));
    } else if (event === "sidecar.disconnected") {
      ++revision; // old sidecar response cannot overwrite the status
    } else if (event === "workspace" || event === "sidecar.reconnected") {
      if (event === "workspace") update(null);
      refresh();
    }
  });
  refresh();
  return () => { live = false; stop(); };
}
