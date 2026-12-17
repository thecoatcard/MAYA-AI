export type ConnectAttempt =
  | { stage: "idle" | "starting" | "connected" | "cancelled" | "timed-out" | "error" }
  | { stage: "waiting"; url?: string };

export const COMPOSIO_WATCH_MS = 120_000;
export const COMPOSIO_POLL_MS = 3_000;
export const COMPOSIO_REQUEST_MS = 10_000;

export interface ConnectAdapter {
  authorize(): Promise<string>;
  open(url: string): void | Promise<void>;
  status(): Promise<"connected" | "not-connected" | "unknown">;
}

export const COMPOSIO_TOOLKITS = { gmail: "Gmail", github: "GitHub", notion: "Notion" } as const;
export type ComposioToolkit = keyof typeof COMPOSIO_TOOLKITS;
export interface ComposioConnectionRequired {
  sessionId: string;
  turnId: string;
  toolkit: ComposioToolkit;
  via?: "voice";
}

/** This parser is applied only to the dedicated local RPC event, never model text or a tool argument. */
export function readComposioConnectionRequired(value: unknown): ComposioConnectionRequired | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (Object.keys(v).some(key => !["sessionId", "turnId", "toolkit", "via"].includes(key))) return null;
  const id = /^[A-Za-z0-9_.:-]{1,120}$/;
  if (typeof v.sessionId !== "string" || !id.test(v.sessionId) || typeof v.turnId !== "string" || !id.test(v.turnId) ||
      typeof v.toolkit !== "string" || !Object.hasOwn(COMPOSIO_TOOLKITS, v.toolkit) || (v.via !== undefined && v.via !== "voice")) return null;
  return { sessionId: v.sessionId, turnId: v.turnId, toolkit: v.toolkit as ComposioToolkit, ...(v.via ? {via:"voice"} : {}) };
}

/** Keep only broker-issued HTTPS URLs. Credentials in URLs and non-HTTPS schemes are not permitted. */
export function composioAuthorizationUrl(input: unknown): string {
  if (typeof input !== "string" || input.length > 4096 || /[\u0000-\u001f\u007f]/.test(input)) {
    throw new Error("No secure connection link was returned.");
  }
  let url: URL;
  try { url = new URL(input); }
  catch { throw new Error("No secure connection link was returned."); }
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("No secure connection link was returned.");
  return url.href;
}

/** One explicitly started attempt at a time. This never approves or executes a connected-app action. */
export function createComposioWatch(adapter: ConnectAdapter, publish: (state: ConnectAttempt) => void, limits = { watchMs: COMPOSIO_WATCH_MS, pollMs: COMPOSIO_POLL_MS }) {
  let generation = 0;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  let active = false;
  let started = false;
  const invalidate = () => {
    generation++;
    active = false;
    clearTimeout(deadline);
    clearTimeout(scheduled);
  };
  const finish = (stage: "connected" | "timed-out" | "cancelled" | "error") => {
    invalidate();
    publish({ stage });
  };
  const run = async (authorize: boolean) => {
    if (active || (!authorize && !started)) return;
    started = true;
    active = true;
    const attempt = ++generation;
    const current = () => active && generation === attempt;
    deadline = setTimeout(() => { if (current()) finish("timed-out"); }, limits.watchMs);
    publish({ stage: authorize ? "starting" : "waiting" });
    try {
      if (authorize) {
        const url = composioAuthorizationUrl(await adapter.authorize());
        if (!current()) return;
        publish({ stage: "waiting", url });
        // A blocked browser launch is recoverable with the manual HTTPS link. Do not retry opening it.
        try { void Promise.resolve(adapter.open(url)).catch(() => {}); } catch { /* manual link remains usable */ }
      }
      const poll = async () => {
        if (!current()) return;
        let state: Awaited<ReturnType<ConnectAdapter["status"]>> = "unknown";
        try { state = await adapter.status(); } catch { /* an unavailable check is not evidence of success */ }
        if (!current()) return;
        if (state === "connected") { finish("connected"); return; }
        scheduled = setTimeout(() => void poll(), limits.pollMs);
      };
      scheduled = setTimeout(() => void poll(), limits.pollMs);
    } catch {
      if (current()) finish("error");
    }
  };
  return {
    invalidate,
    cancel: () => { if (active) finish("cancelled"); },
    start: () => run(true),
    checkAgain: () => run(false),
  };
}
