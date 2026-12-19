import { useEffect, useState } from "react";
import type { Job, useJobs } from "../hooks/useJobs.js";
import { fmtDuration } from "../lib/format.js";
import { SpinnerIcon } from "./Icons.js";

/** One background job: status, elapsed time, optional live tail, Stop. Used by the Jobs panel and by the composer popover fallback. */
export function JobRow({ job, onKill, onRefresh, defaultOpen = false }: { job: Job; onKill: (id: string) => Promise<void>; onRefresh: (id: string) => Promise<void>; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState(false);
  const stop = async () => {
    if (stopping) return;
    setStopping(true); setStopError(false);
    try { await onKill(job.id); }
    catch { setStopError(true); }
    finally { setStopping(false); }
  };
  const running = job.status === "running";
  useEffect(() => {
    if (!open) return;
    void onRefresh(job.id);
    if (!running) return;
    const h = setInterval(() => void onRefresh(job.id), 2000);
    return () => clearInterval(h);
  }, [open, running, job.id, onRefresh]);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { if (!running) return; const h = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(h); }, [running]);
  const elapsed = job.startedAt ? fmtDuration((job.endedAt ?? now) - job.startedAt) : "";
  const label = { running: "running", exited: job.exitCode ? `exited ${job.exitCode}` : "done", failed: "failed", killed: "stopped" }[job.status];
  return (
    <li className={`job ${job.status}`} data-job={job.id}>
      <div className="job-row">
        <span className={`job-dot ${job.status}`} aria-hidden="true">{running && <SpinnerIcon size={12} className="spin" />}</span>
        <code className="job-cmd mono" title={job.command}>{job.command}</code>
        <span className="job-status">{label}{elapsed ? ` · ${elapsed}` : ""}</span>
      </div>
      <div className="job-actions">
        <button type="button" className="linkish" aria-expanded={open} onClick={() => setOpen((o) => !o)}>{open ? "Hide output" : "Show output"}</button>
        {running && <button type="button" className="btn small" disabled={stopping} aria-label={`Stop ${job.command}`} onClick={() => void stop()}>{stopping ? "Stopping…" : "Stop"}</button>}
      </div>
      {running && stopError && <p className="inline-err" role="alert">Could not confirm that this job stopped. Check its status before trying again.</p>}
      {open && <pre className="term-body mono job-tail" tabIndex={0} role="log" aria-label={`Output of ${job.command}`}>{job.tail?.trim() ? job.tail : "No output yet."}</pre>}
    </li>
  );
}

export function JobsList({ jobs, openRunning = false }: { jobs: ReturnType<typeof useJobs>; /** running jobs start with their output shown */ openRunning?: boolean }) {
  return (
    <ul className="jobs">
      {jobs.jobs.map((j) => <JobRow key={j.id} job={j} onKill={jobs.kill} onRefresh={jobs.refreshOutput} defaultOpen={openRunning && j.status === "running"} />)}
    </ul>
  );
}
