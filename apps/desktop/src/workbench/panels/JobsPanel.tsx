import { RefreshIcon } from "../../components/Icons.js";
import { JobsList } from "../../components/JobsList.js";
import { runningCount } from "../../hooks/useJobs.js";
import type { PanelBadge } from "../registry.js";
import { useApp } from "../appContext.js";

import { BottomEmpty } from "./BottomEmpty.js";

export function useJobsBadge(): PanelBadge | null {
  const { jobs } = useApp();
  const n = runningCount(jobs.jobs);
  return n ? { count: n, tone: "accent", label: `${n} running` } : null;
}

/** Background jobs (long-running shell commands): status, elapsed time, live tail, Stop. Moved here from the composer popover. */
export function JobsPanel() {
  const { jobs } = useApp();
  const running = runningCount(jobs.jobs);
  return (
    <div className="pn" data-testid="jobs-panel">
      <div className="pn-toolbar" role="toolbar" aria-label="Jobs actions">
        <span className="bottom-status"><strong>Background jobs</strong>{jobs.available && <><span className="bottom-badge" data-tone={running ? "accent" : undefined}>{running} running</span><span>{jobs.jobs.length} total</span></>}</span>
        <span className="grow" />
        <button type="button" className="icon-btn small" aria-label="Refresh jobs" title="Refresh jobs" onClick={() => void jobs.reload()}><RefreshIcon size={14} /></button>
      </div>
      <div className="pn-scroll">
        {jobs.available && jobs.loadError && <p role="alert" className="inline-err">Could not refresh jobs. Showing the last available status.</p>}
        {!jobs.available
          ? <BottomEmpty title={jobs.checked ? "Jobs unavailable" : "Checking for jobs"} description={jobs.loadError === "unsupported" ? "This backend version does not report background jobs." : jobs.checked ? "Could not load jobs. Use Refresh jobs to try again." : "Maya is checking whether background job information is available."} />
          : jobs.jobs.length === 0
            ? <BottomEmpty title="No background jobs" description="Long-running commands Maya starts, such as a development server, appear here." />
            : <JobsList jobs={jobs} openRunning />}
      </div>
    </div>
  );
}
