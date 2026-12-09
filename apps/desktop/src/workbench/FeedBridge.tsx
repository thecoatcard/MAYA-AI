import { useEffect, useRef } from "react";
import { feed, useFeed } from "../lib/workbench/feed.js";
import { autoOpenPanel, openPreview, revealPanel, trackAutoOpen } from "../lib/workbench/bus.js";
import { intents } from "../lib/sidebar/intents.js";
import { notify } from "../lib/workbench/notify.js";
import { useApp } from "./appContext.js";
import { useFollowTaskSelection } from "./panels/TaskPanel.js";

/**
 * Renders nothing. Connects the app to the workbench feed: transport events -> terminal / problems / step log, chat notices and task
 * failures -> problems and the bell, "a command or job started" -> auto-open of the bottom panel (never taking focus).
 */
export function FeedBridge() {
  const { tp, chat, taskStore, jobs } = useApp();
  useFollowTaskSelection();

  useEffect(() => feed.attach(tp), [tp]);
  useEffect(() => trackAutoOpen(), []);
  // Mock mode only: a handle for the headless checks (scripts/check-layout.mjs) to raise toasts, open previews and select tasks.
  useEffect(() => { if (tp.mock) (window as any).__wb = { notify, openPreview, revealPanel, selectTask: (id: string) => intents.selectTask(id) }; }, [tp]);

  // chat notices -> problems (warnings / errors) and the bell list (all)
  const seenNotices = useRef(new Set<string>());
  useEffect(() => {
    for (const it of chat.items) {
      if (it.kind !== "notice" || seenNotices.current.has(it.id)) continue;
      seenNotices.current.add(it.id);
      if (it.tone !== "info") feed.problem({ type: "notice", id: it.id, text: it.text, error: !!it.error });
      notify.record(it.text, it.tone === "info" ? "info" : it.error ? "error" : "warn");
    }
  }, [chat.items]);

  // a new conversation: problems that point into the old chat are unreachable
  const session = useRef(chat.sessionId);
  useEffect(() => { if (session.current !== chat.sessionId) { session.current = chat.sessionId; feed.problem({ type: "resetChat" }); } }, [chat.sessionId]);

  // task failures
  useEffect(() => { feed.problem({ type: "tasks", tasks: taskStore.tasks.map((t) => ({ id: t.id, title: t.title, status: t.status, result: t.result })) }); }, [taskStore.tasks]);

  // a shell command started
  const term = useFeed((s) => s.term);
  const seenCmds = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (seenCmds.current === null) { seenCmds.current = new Set(term.items.map((c) => c.id)); return; }
    let started = false;
    for (const c of term.items) if (!seenCmds.current.has(c.id)) { seenCmds.current.add(c.id); if (c.status === "running") started = true; }
    if (started) autoOpenPanel("terminal");
  }, [term]);

  // a background job started
  const seenJobs = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!jobs.checked) return;
    if (seenJobs.current === null) { seenJobs.current = new Set(jobs.jobs.map((j) => j.id)); return; }
    let started = false;
    for (const j of jobs.jobs) if (!seenJobs.current.has(j.id)) { seenJobs.current.add(j.id); if (j.status === "running") started = true; }
    if (started) autoOpenPanel("jobs");
  }, [jobs.jobs, jobs.checked]);

  return null;
}
