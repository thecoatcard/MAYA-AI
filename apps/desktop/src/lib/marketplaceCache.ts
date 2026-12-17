import type { Transport } from "../transport.js";

export type ToolkitConnectionState = "connected" | "disconnected" | "pending" | "unknown" | "no-auth";
export interface Toolkit { slug: string; name: string; logo?: string; connected: boolean; isNoAuth: boolean; connectionState?: ToolkitConnectionState }

/** Prefer explicit server state. Older false catalog values never prove disconnection. */
export function toolkitConnectionState(item: Toolkit): ToolkitConnectionState {
  switch (item.connectionState) {
    case "connected": case "disconnected": case "pending": case "unknown": case "no-auth": return item.connectionState;
    case undefined: return item.connected === true && item.isNoAuth === false ? "connected" : "unknown";
    default: return "unknown";
  }
}
interface Page { items: Toolkit[]; cursor: string | null }
export interface ReviewedAction { tool: string; version: string; trusted: boolean }

interface Result {
  items: Toolkit[]; cursor: string | null; pages: number; attempted: number | null; pending: boolean; error: string;
}
interface Authorization { slug: string; expires: number; automatic: boolean }
const EMPTY: Result = { items: [], cursor: null, pages: 0, attempted: null, pending: false, error: "" };
export const MARKETPLACE_SYNC_MS = 120_000;
const MAX_QUERIES = 8;
const CHAT_TOOLKITS = new Set(["gmail", "github", "notion"]);
const WATCH_TIMEOUT_MS = 5 * 60_000;
const WATCH_INTERVAL_MS = 15_000;

export function groupToolkits(items: readonly Toolkit[]) {
  const groups: Record<ToolkitConnectionState, Toolkit[]> = { connected: [], disconnected: [], pending: [], unknown: [], "no-auth": [] };
  for (const item of items) groups[toolkitConnectionState(item)].push(item);
  return groups;
}

function mergeToolkits(items: Toolkit[], next: Toolkit[]) {
  return [...new Map([...items, ...next].map((item) => [item.slug, item])).values()];
}

const message = (e: unknown, fallback: string) => e instanceof Error ? e.message : fallback;
const signedOut = (error: string) => /sign in to aimagic|unauthorized|not authenticated|\b(?:401|403)\b/i.test(error);

/** Renderer-memory cache, owned by one app/account scope. No stored credentials or disk persistence. */
export function createMarketplace(tp: Pick<Transport, "request">, now = Date.now) {
  const cache = new Map<string, Result>();
  const requests = new Map<string, Promise<void>>();
  const listeners = new Set<() => void>();
  let draft = "", query = "", epoch = 0, catalogueRevision = 0, reviewSequence = 0;
  let authorization: Authorization | null = null, reviewed: ReviewedAction[] = [];
  let reviewedAt: number | null = null;
  let authorizationCheck: Promise<void> | null = null;
  let nextAuthorizationCheck = 0;
  let authorizationNotice = "";
  let snapshot: { draft: string; query: string; result: Result; authorization: Authorization | null; authorizationNotice: string; reviewed: ReviewedAction[] } = { draft, query, result: EMPTY, authorization, authorizationNotice, reviewed };
  const publish = () => {
    snapshot = { draft, query, result: cache.get(query) ?? EMPTY, authorization, authorizationNotice, reviewed };
    listeners.forEach((listener) => listener());
  };
  const remember = (key: string, value: Result) => {
    cache.delete(key);
    cache.set(key, value);
    for (const [oldKey, old] of cache) {
      if (cache.size <= MAX_QUERIES) break;
      if (oldKey !== query && !old.pending) cache.delete(oldKey);
    }
    if (key === query || snapshot.authorization !== authorization) publish();
  };
  const clear = (keepSearch = false) => {
    epoch++;
    reviewSequence++;
    cache.clear();
    requests.clear();
    authorization = null;
    reviewed = [];
    reviewedAt = null;
    if (!keepSearch) draft = query = "";
    publish();
  };
  function update(key: string, mode: "stale" | "force" | "more", maxAge = MARKETPLACE_SYNC_MS) {
    const existing = requests.get(key);
    if (existing) return existing;
    const before = cache.get(key) ?? EMPTY;
    if (mode === "more" && !before.cursor) return Promise.resolve();
    if (mode === "stale" && before.attempted !== null && now() - before.attempted < maxAge) return Promise.resolve();
    const requestEpoch = epoch, requestRevision = catalogueRevision;
    const current = () => epoch === requestEpoch && catalogueRevision === requestRevision;
    remember(key, { ...before, attempted: now(), pending: true, error: "" });
    const request = Promise.resolve().then(async () => {
      if (!current()) return;
      const more = mode === "more";
      let next = more ? before.cursor : null;
      let items = more ? before.items : [];
      let pages = more ? before.pages : 0;
      const wanted = more ? 1 : Math.max(1, before.pages);
      const seen = new Set<string>();
      for (let n = 0; n < wanted && current(); n++) {
        if (next) seen.add(next);
        const response: Page = await tp.request<Page>("composio.toolkits", { search: key, ...(next ? { cursor: next } : {}) });
        if (!current()) return;
        items = mergeToolkits(items, response.items);
        pages++;
        next = response.cursor && !seen.has(response.cursor) ? response.cursor : null;
        if (!next) break;
      }

      remember(key, { items, cursor: next, pages, attempted: now(), pending: false, error: "" });
    }).catch((e: unknown) => {
      if (!current()) return;
      const error = message(e, "Could not load connected apps.");
      if (signedOut(error)) clear(true);
      remember(key, { ...(signedOut(error) ? EMPTY : before), attempted: now(), pending: false, error });
    }).finally(() => {
      if (requests.get(key) === request) requests.delete(key);
    });
    requests.set(key, request);
    return request;
  }
  async function refreshReviewed(force = false) {
    if (!force && reviewedAt !== null && now() - reviewedAt < MARKETPLACE_SYNC_MS) return;
    const sequence = ++reviewSequence;
    reviewedAt = now();
    try {
      const actions = await tp.request<ReviewedAction[]>("composio.reviewed");
      if (sequence === reviewSequence) { reviewed = actions; publish(); }
    } catch { /* Keep the last reviewed list on a transient error in the same scope. */ }
  }
  function finishAuthorization(notice: string) {
    authorization = null;
    authorizationCheck = null;
    authorizationNotice = notice;
    publish();
  }
  function pollAuthorization(manual = false): Promise<void> {
    const waiting = authorization;
    if (!waiting) return Promise.resolve();
    if (now() >= waiting.expires) {
      finishAuthorization("Could not confirm authorization before the check expired.");
      return Promise.resolve();
    }
    if (!manual && (!waiting.automatic || now() < nextAuthorizationCheck)) return Promise.resolve();
    if (authorizationCheck) return authorizationCheck;
    const scope = epoch;
    const current = () => scope === epoch && authorization === waiting;
    nextAuthorizationCheck = now() + WATCH_INTERVAL_MS;
    const request = Promise.resolve().then(async () => {
      if (!current()) return;
      let connected = false;
      if (waiting.automatic && (!manual || CHAT_TOOLKITS.has(waiting.slug))) {
        const result = await tp.request<{ status?: string }>("composio.toolkit-status", { toolkit: waiting.slug }, 10_000);
        connected = result?.status === "connected";
      } else {
        const page = await tp.request<Page>("composio.toolkits", { search: waiting.slug }, 10_000);
        const exact = Array.isArray(page?.items) ? page.items.filter((item) => item?.slug === waiting.slug) : [];
        connected = page?.cursor === null && exact.length === 1 && toolkitConnectionState(exact[0]) === "connected";
      }
      if (!current()) return;
      if (now() >= waiting.expires) finishAuthorization("Could not confirm authorization before the check expired.");
      else if (connected) {
        // Invalidate older catalogue reads before showing newer exact proof.
        requests.clear();
        catalogueRevision++;
        for (const [key, entry] of cache) {
          cache.set(key, { ...entry, pending: false, attempted: null, items: entry.items.map((item) =>
            item.slug === waiting.slug ? { ...item, connected: true, connectionState: "connected" } : item) });
        }
        finishAuthorization("Connection confirmed.");
      } else if (manual) {
        authorizationNotice = "Connection is not confirmed yet. Finish in your browser, then check again.";
        publish();
      }
    }).catch(() => {
      if (!current()) return;
      if (now() >= waiting.expires) finishAuthorization("Could not confirm authorization before the check expired.");
      else if (manual) { authorizationNotice = "Connection could not be checked. Try again."; publish(); }
    }).finally(() => {
      if (authorizationCheck === request) authorizationCheck = null;
    });
    authorizationCheck = request;
    return request;
  }
  return {
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => snapshot,
    scopeVersion: () => epoch,
    clear,
    setDraft(value: string) { draft = value; publish(); },
    search(value: string) { query = value.trim(); publish(); return update(query, "stale"); },
    refresh(force = false, maxAge?: number) {

      return update(query, force ? "force" : "stale", maxAge);
    },
    more() { return update(query, "more"); },
    refreshReviewed,
    startAuthorization(slug: string) {
      authorization = { slug, expires: now() + WATCH_TIMEOUT_MS, automatic: /^[a-z][a-z0-9_-]{0,79}$/.test(slug) };
      authorizationCheck = null;
      authorizationNotice = "";
      nextAuthorizationCheck = 0;
      publish();
    },
    pollAuthorization,
    cancelAuthorization() { if (authorization) finishAuthorization("Stopped checking for authorization."); },
    disconnectResult(slug: string) {
      // Invalidate pre-disconnect reads so they cannot put the old status back.
      epoch++;
      requests.clear();
      authorization = null;
      authorizationCheck = null;
      authorizationNotice = "";
      for (const [key, entry] of cache) {
        cache.set(key, { ...entry, attempted: null, pending: false, items: entry.items.map((item) => item.slug === slug ? { ...item, connected: false, connectionState: "disconnected" } : item) });
      }
      publish();
    },
  };
}
export type Marketplace = ReturnType<typeof createMarketplace>;
