import { useEffect, useRef } from "react";
import { useIntents } from "../lib/sidebar/intents.js";

/**
 * Pages call this to follow a "scroll to" request from a side bar view. The target element may not exist yet (lazy page, data still
 * loading), so it retries for a couple of seconds. Each request (nonce) is handled once. `ready` delays handling until data is in.
 */
export function useScrollIntent(match: (id: string) => boolean, onFound?: (el: HTMLElement) => void, ready = true) {
  const { scrollTo } = useIntents();
  const done = useRef(0);
  const cb = useRef({ match, onFound }); cb.current = { match, onFound };
  useEffect(() => {
    if (!scrollTo || !ready || done.current === scrollTo.nonce || !cb.current.match(scrollTo.id)) return;
    let tries = 0, t: ReturnType<typeof setTimeout> | undefined, dead = false;
    const attempt = () => {
      if (dead) return;
      const el = document.getElementById(scrollTo.id);
      if (!el) { if (tries++ < 20) t = setTimeout(attempt, 100); return; }
      done.current = scrollTo.nonce;
      el.scrollIntoView({ block: "start" });
      cb.current.onFound?.(el);
    };
    attempt();
    return () => { dead = true; clearTimeout(t); };
  }, [scrollTo, ready]);
}

/** Briefly flag an element (CSS .flash) so the eye finds the thing the side bar just revealed. */
export function flash(el: Element | null | undefined, ms = 1400) {
  if (!el) return;
  el.classList.add("flash");
  setTimeout(() => el.classList.remove("flash"), ms);
}
