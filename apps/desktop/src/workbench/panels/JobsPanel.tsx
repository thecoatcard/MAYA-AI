import { RefreshIcon } from "../../components/Icons.js";
import { JobsList } from "../../components/JobsList.js";
import { runningCount } from "../../hooks/useJobs.js";
import type { PanelBadge } from "../registry.js";
import { useApp } from "../appContext.js";

export function useJobsBadge(): PanelBadge | null {
  const { jobs } = useApp();
  const n = runningCount(jobs.jobs);
  return n ? { count: n, tone: "accent", label: `${n} running` } : null;
}

/** Background jobs (long-running shell commands): status, elapsed time, live tail, Stop. Moved here from the composer popover. */
export function JobsPanel() {
  const { jobs } = useApp();
  return (
    <div className="pn" data-testid="jobs-panel">
      <div className="pn-toolbar" role="toolbar" aria-label="Jobs actions">
        <span className="pn-place">{jobs.available ? `${runningCount(jobs.jobs)} running · ${jobs.jobs.length} total` : "Background jobs"}</span>
        <span className="grow" />
        <button type="button" className="icon-btn small" aria-label="Refresh jobs" title="Refresh jobs" onClick={() => void jobs.reload()}><RefreshIcon size={14} /></button>
      </div>
      <div className="pn-scroll">
        {!jobs.available
          ? <p className="pn-empty">{jobs.checked ? "Background jobs are not available in this backend version yet." : "Checking for background jobs…"}</p>
          : jobs.jobs.length === 0
            ? <p className="pn-empty">No background jobs. Long-running commands the assistant starts, like a dev server, show up here.</p>
            : <JobsList jobs={jobs} openRunning />}
      </div>
    </div>
  );
}
