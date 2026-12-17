import { RpcError } from "../transport.js";

export type ConnectAttempt =
  | { stage: "idle" | "starting" | "connected" | "not-sent" }
  | { stage: "waiting" | "cancelled" | "timed-out" | "uncertain"; url?: string };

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

/** One account/turn/toolkit owner. Restarting checks never reauthorizes or duplicates an outstanding read. */
export function createComposioWatch(adapter: ConnectAdapter, publish: (state: ConnectAttempt) => void, limits = { watchMs: COMPOSIO_WATCH_MS, pollMs: COMPOSIO_POLL_MS }) {
  let generation = 0;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  let active = false, attempted = false, canAuthorize = true;
  let knownLink: string | undefined;
  let inFlightStatus: ReturnType<ConnectAdapter["status"]> | undefined;
  const pause = () => {
    generation++;
    active = false;
    clearTimeout(deadline);
    clearTimeout(scheduled);
  };
  const view = (stage: "waiting" | "cancelled" | "timed-out" | "uncertain"): ConnectAttempt =>
    ({ stage, ...(knownLink ? { url: knownLink } : {}) });
  const finish = (state: ConnectAttempt) => {
    pause();
    publish(state);
  };
  const readStatus = () => {
    if (inFlightStatus) return inFlightStatus;
    const pending = Promise.resolve().then(() => adapter.status()).finally(() => {
      if (inFlightStatus === pending) inFlightStatus = undefined;
    });
    inFlightStatus = pending;
    return pending;
  };
  const run = async (authorize: boolean) => {
    if (active || (authorize ? !canAuthorize : !attempted)) return;
    active = true;
    const attempt = ++generation;
    const current = () => active && generation === attempt;
    deadline = setTimeout(() => { if (current()) finish(view("timed-out")); }, limits.watchMs);
    if (authorize) {
      attempted = true;
      canAuthorize = false;
      publish({ stage: "starting" });
      try {
        const url = composioAuthorizationUrl(await adapter.authorize());
        if (!current()) return;
        knownLink = url;
        publish(view("waiting"));
        // A blocked browser launch keeps the known link available for an explicit reopen.
        try { void Promise.resolve(adapter.open(url)).catch(() => {}); } catch { /* manual link remains usable */ }
      } catch (error) {
        if (!current()) return;
        if (error instanceof RpcError && error.code === "not_sent") {
          canAuthorize = true;
          finish({ stage: "not-sent" });
        } else {
          finish(view("uncertain"));
        }
        return;
      }
    } else {
      publish(view("waiting"));
    }
    const poll = async () => {
      if (!current()) return;
      let state: Awaited<ReturnType<ConnectAdapter["status"]>> = "unknown";
      try { state = await readStatus(); } catch { /* an unavailable check is not evidence of success */ }
      if (!current()) return;
      if (state === "connected") {
        knownLink = undefined;
        canAuthorize = false;
        finish({ stage: "connected" });
        return;
      }
      scheduled = setTimeout(() => void poll(), limits.pollMs);
    };
    scheduled = setTimeout(() => void poll(), limits.pollMs);
  };
  return {
    invalidate: () => { knownLink = undefined; pause(); },
    cancel: () => { if (active) finish(view("cancelled")); },
    start: () => run(true),
    checkAgain: () => run(false),
  };
}
