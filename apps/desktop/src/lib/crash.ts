import { APP_VERSION } from "./version.js";
import { APP_NAME } from "./appName.js";
import { feed } from "./workbench/feed.js";
import { notify } from "./workbench/notify.js";

/** Render-crash helpers (error boundaries): classification, redacted short details, lazy-import retry, logging, and the mock crash trigger. */

export type CrashScope = "root" | "page" | "zone";

/** A dynamically imported chunk could not be loaded (stale hash after an update, a dev-server restart, offline). */
export const isChunkError = (e: unknown): boolean => {
  const s = `${(e as any)?.name ?? ""} ${(e as any)?.message ?? e ?? ""}`;
  return /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Loading (?:CSS )?chunk [\w-]+ failed|ChunkLoadError/i.test(s);
};

/** Strip what must not leave the machine through a pasted report: paths, e-mail addresses, key-like tokens, URL query strings. */
export function redact(text: string): string {
  return text
    .replace(/(?<![\w/])(?:[A-Za-z]:[\\/]|\/(?:Users|home)\/)[^\s'")\]]*/g, "<path>")
    .replace(/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g, "<email>")
    .replace(/\b(?:sk|pk|ghp|gho|xox[bap]|AKIA|AIza)[-_]?[A-Za-z0-9_-]{12,}\b/g, "<key>")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer <key>")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "<key>")
    .replace(/(https?:\/\/[^\s?#'"]+)\?[^\s'"]*/g, "$1?<query>");
}

/** Short, redacted, copy-pasteable summary. Never includes a stack trace. */
export function crashDetails(error: unknown, scope: CrashScope, name: string, now: number = Date.now()): string {
  const e = error as { name?: unknown; message?: unknown } | null;
  const kind = typeof e?.name === "string" && e.name ? e.name : "Error";
  const msg = redact(String(typeof e?.message === "string" ? e.message : error ?? "unknown error")).replace(/\s+/g, " ").trim().slice(0, 240);
  return [`${APP_NAME} ${APP_VERSION}`, `Where: ${scope} / ${name}`, `Kind: ${isChunkError(error) ? "ChunkLoadError" : redact(kind).slice(0, 60)}`, `Message: ${msg || "(none)"}`, `At: ${new Date(now).toISOString()}`].join("\n");
}

/** One-line, friendly message for the card. */
export function crashMessage(error: unknown, scope: CrashScope): string {
  if (isChunkError(error)) return "Part of the app could not be loaded. Check your connection, or reload if the app was just updated.";
  return scope === "root" ? "Something went wrong and the app stopped. Your conversations and files are safe." : "This part of the app hit a problem. The rest of the app keeps working.";
}

/** Import once more after a short pause (a dev-server restart or a flaky read), then give up with the original error. */
export async function retryImport<T>(load: () => Promise<T>, delayMs = 400): Promise<T> {
  try { return await load(); } catch (first) {
    if (!isChunkError(first)) throw first;
    await new Promise((r) => setTimeout(r, delayMs));
    try { return await load(); } catch { throw first; }
  }
}

let crashSeq = 0;
/** Log into the existing feeds: the Problems tab and the bell list (no toast: the card is already on screen). */
export interface CrashSinks { problem: (text: string, id: string) => void; record: (text: string) => void }
const liveSinks: CrashSinks = {
  problem: (text, id) => feed.problem({ type: "notice", id, text, error: true }),
  record: (text) => notify.record(text, "error"),
};
export function reportCrash(error: unknown, _scope: CrashScope, name: string, sinks: CrashSinks = liveSinks): void {
  const text = `${name} crashed: ${redact(String((error as any)?.message ?? error)).replace(/\s+/g, " ").slice(0, 160)}`;
  try {
    sinks.problem(text, `crash-${++crashSeq}`);
    sinks.record(text);
  } catch { /* logging must never throw out of an error boundary */ }
}

/** Mock only: `?mock=1&crash=tasks,terminal-panel` makes those boundaries throw once (suffix `!` = on every render). */
const crashRequests = (): Map<string, boolean> => {
  const out = new Map<string, boolean>();
  if (typeof location === "undefined") return out;
  const p = new URLSearchParams(location.search);
  if (p.get("mock") !== "1") return out;
  for (const raw of (p.get("crash") ?? "").split(",")) { const t = raw.trim(); if (t) out.set(t.replace(/!$/, ""), t.endsWith("!")); }
  return out;
};
const spent = new Set<string>();
/** React re-renders once synchronously after a render error, so "once" means "until a boundary has caught it", not "first call". */
export function maybeCrash(name: string): void {
  const sticky = crashRequests().get(name);
  if (sticky === undefined) return;
  if (!sticky && spent.has(name)) return;
  throw new Error(`Test crash requested for "${name}" (?crash=${name})`);
}
export const crashKey = (name: string) => name.toLowerCase().replace(/\s+/g, "-");
/** A boundary caught a crash for `name`: a one-shot trigger for it is used up (Try again then renders normally). */
export const consumeCrashRequest = (name: string) => { spent.add(crashKey(name)); };
export const _resetCrashProbe = () => spent.clear();
