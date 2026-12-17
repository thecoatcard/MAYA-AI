import { useSyncExternalStore } from "react";
import type { Transport } from "../../transport.js";
import { EMPTY_TERM, clearFinished, reduceTerminal, type TermState } from "./terminal.js";
import { EMPTY_PROBLEMS, reduceProblems, type ProblemAction, type ProblemsState } from "./problems.js";
import { EMPTY_LOG, reduceLog, type LogState } from "./outputLog.js";

/**
 * One external store for everything the bottom panel shows: terminal commands, problems and the step log. It is fed straight from
 * the transport events (not through React state), so a noisy command re-renders only the panel that displays it.
 */
export interface FeedState { term: TermState; problems: ProblemsState; log: LogState }
export const EMPTY_FEED: FeedState = { term: EMPTY_TERM, problems: EMPTY_PROBLEMS, log: EMPTY_LOG };

export function createFeed(opts: { /** notify listeners synchronously (tests); default batches to one per animation frame */ sync?: boolean } = {}) {
  let state: FeedState = EMPTY_FEED;
  const listeners = new Set<() => void>();
  let scheduled = false;
  const flush = () => { scheduled = false; listeners.forEach((l) => l()); };
  const emit = () => {
    if (opts.sync || typeof requestAnimationFrame !== "function") { flush(); return; }
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(flush);
  };
  const set = (next: FeedState) => { if (next !== state) { state = next; emit(); } };

  return {
    get: () => state,
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    /** one transport event */
    event(ev: string, d: unknown, now?: number) {
      const term = reduceTerminal(state.term, ev, d, now);
      const log = reduceLog(state.log, ev, d, now);
      const problems = reduceProblems(state.problems, { type: "event", ev, d, now });
      if (term === state.term && log === state.log && problems === state.problems) return;
      set({ term, log, problems });
    },
    problem(a: ProblemAction) { const problems = reduceProblems(state.problems, a); if (problems !== state.problems) set({ ...state, problems }); },
    clearTerminal() { const term = clearFinished(state.term); if (term !== state.term) set({ ...state, term }); },
    clearLog() { if (state.log.entries.length) set({ ...state, log: { ...state.log, entries: [] } }); },
    reset() { set(EMPTY_FEED); },
    attach(tp: Transport) { return tp.onEvent((ev, d) => this.event(ev, d)); },
  };
}
export type Feed = ReturnType<typeof createFeed>;
export const feed: Feed = createFeed();

export function useFeed<T>(select: (s: FeedState) => T): T {
  return useSyncExternalStore(feed.subscribe, () => select(feed.get()), () => select(EMPTY_FEED));
}
