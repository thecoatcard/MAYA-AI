/** Pure helpers for smooth streaming: per-frame delta batching. */
export interface Scheduler { request(cb: () => void): unknown; cancel(handle: unknown): void }

/** rAF scheduler with a timeout fallback so hidden windows (where rAF is paused) still flush. */
export const frameScheduler: Scheduler = {
  request(cb) {
    let done = false;
    const run = () => { if (!done) { done = true; cb(); } };
    const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame(run) : undefined;
    const t = setTimeout(run, 120);
    return { raf, t, stop: () => { done = true; } };
  },
  cancel(h: any) {
    h?.stop?.();
    if (h?.raf !== undefined && typeof cancelAnimationFrame === "function") cancelAnimationFrame(h.raf);
    if (h?.t !== undefined) clearTimeout(h.t);
  },
};

export interface DeltaBatcher<K> {
  /** Queue text for `key`. Changing key flushes the previous key first, preserving order. */
  push(key: K, text: string): void;
  /** Apply everything queued right now (call before handling any non-delta event). */
  flush(): void;
  cancel(): void;
  readonly pending: boolean;
}

/** Coalesce many deltas into at most one `apply` call per scheduled frame. */
export function createDeltaBatcher<K>(apply: (key: K, text: string) => void, scheduler: Scheduler = frameScheduler): DeltaBatcher<K> {
  let key: K | undefined;
  let buf = "";
  let has = false;
  let handle: unknown;
  let scheduled = false;
  const flush = () => {
    if (scheduled) { scheduler.cancel(handle); scheduled = false; }
    if (!has) return;
    const k = key as K, t = buf;
    has = false; buf = ""; key = undefined;
    apply(k, t);
  };
  return {
    push(k, text) {
      if (has && k !== key) flush();
      if (!has) { key = k; has = true; buf = ""; }
      buf += text;
      if (!scheduled) { scheduled = true; handle = scheduler.request(() => { scheduled = false; flush(); }); }
    },
    flush,
    cancel() { if (scheduled) scheduler.cancel(handle); scheduled = false; has = false; buf = ""; key = undefined; },
    get pending() { return has; },
  };
}

/** True when the scroll position is within `slack` px of the bottom. */
export function isNearBottom(scrollHeight: number, scrollTop: number, clientHeight: number, slack = 80): boolean {
  return scrollHeight - scrollTop - clientHeight <= slack;
}
