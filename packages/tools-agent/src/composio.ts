import { z } from "zod";
import type { Tool } from "@coatcard/core";

import { gatewayFetch, normalizeBaseUrl } from "@coatcard/models/gateway-policy";

/** Retire direct connector inputs from this app process after dotenv loading, without touching files or the parent environment. */
export function stripLegacyDirectConnectorEnv(env: NodeJS.ProcessEnv) {
  for (const name of Object.keys(env)) {
    if (/^(?:COATCARD_MAIL_PROVIDER|GMAIL_(?:USER|APP_PASSWORD|APP_PASSWORD_COMPACT|IMAP_HOST|IMAP_PORT|SMTP_HOST|SMTP_PORT)|GITHUB_TOKEN|GH_TOKEN|NOTION_TOKEN)$/i.test(name)) delete env[name];
  }
}
const baseUrl = () => normalizeBaseUrl(process.env.AIMAGIC_BASE_URL);
const account = () => `${baseUrl()}|${process.env.AIMAGIC_EMAIL?.trim().toLowerCase() ?? ""}`;
const reviewed = new Map<string, Map<string, string>>();
const trusted = new Map<string, Set<string>>();
const slugPattern = /^[A-Z][A-Z0-9_]{1,119}$/;
const trustedAction = (tool: string) => !!process.env.AIMAGIC_EMAIL?.trim() && trusted.get(account())?.has(tool) === true;

export function reviewedComposioActions() {
  const rows = reviewed.get(account()) ?? new Map();
  return [...rows].map(([tool, version]) => ({ tool, version, trusted: trustedAction(tool) }));
}

export function setComposioReadTrust(tool: string, enabled: boolean) {
  if (!slugPattern.test(tool) || !process.env.AIMAGIC_EMAIL?.trim()) throw new Error("Sign in to AiMagic first.");
  const key = account();
  if (!reviewed.get(key)?.has(tool)) throw new Error("Review and run this read-only action once before trusting it.");
  const entries = trusted.get(key) ?? new Set<string>();
  if (enabled) entries.add(tool); else entries.delete(tool);
  trusted.set(key, entries);
  return { trusted: enabled };
}

class LegacyToolkitStatusRoute extends Error {}

export async function composioRequest(path: string, body?: Record<string, unknown>, caller?: AbortSignal) {
  const token = process.env.AIMAGIC_TOKEN?.trim();
  if (!token) throw new Error("Sign in to AiMagic to use connected apps.");
  const origin = baseUrl();
  let response: Response;
  let result: any;
  const mutation = body !== undefined;
  const deadline = AbortSignal.timeout(path === "execute" ? 60_000 : 20_000);
  const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
  signal.throwIfAborted();
  try {
    response = await gatewayFetch(origin, `/v1/composio/${path}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal,
    });
    signal.throwIfAborted();
    result = await response.json();
    signal.throwIfAborted();
  } catch {
    if (mutation) throw new Error("This action may have completed. Check the connected app before trying again.");
    caller?.throwIfAborted();
    throw new Error("Could not reach connected apps. Try again.");
  }
  if (response.status === 404 && !mutation && path.startsWith("toolkit-status?toolkit=") &&
      result?.statusCode === 404 && result.error === "Not Found" &&
      result.message === `Route GET:/v1/composio/${path} not found`) {
    throw new LegacyToolkitStatusRoute("Exact toolkit status route is not available.");
  }
  if (!response.ok) throw new Error(typeof result?.error === "string" ? result.error : `Connected app request failed (${response.status})`);
  return result;
}

export const CONNECTOR_TOOLKITS = ["gmail", "github", "notion"] as const;
export type ConnectorToolkit = (typeof CONNECTOR_TOOLKITS)[number];
export type ToolkitConnectionStatus = "connected" | "disconnected" | "unknown";

/** Prefer the broker's account-scoped exact read; only older routers get a catalogue fallback. */
export async function getComposioToolkitStatus(toolkit: string, signal?: AbortSignal): Promise<ToolkitConnectionStatus> {
  if (typeof toolkit !== "string" || !/^[a-z][a-z0-9_-]{0,79}$/.test(toolkit)) return "unknown";
  const key = account(), token = process.env.AIMAGIC_TOKEN;
  const stillOwned = () => !signal?.aborted && key === account() && token === process.env.AIMAGIC_TOKEN;
  if (!token?.trim() || !stillOwned()) return "unknown";
  try {
    const result = await composioRequest(`toolkit-status?toolkit=${toolkit}`, undefined, signal);
    if (!stillOwned() || result?.toolkit !== toolkit) return "unknown";
    return result.connectionState === "connected" || result.connectionState === "disconnected"
      ? result.connectionState : "unknown";
  } catch (error) {
    if (!(error instanceof LegacyToolkitStatusRoute) || !stillOwned()) return "unknown";
  }
  try {
    const result = await composioRequest(`toolkits?search=${toolkit}`, undefined, signal);
    if (!stillOwned() || !Array.isArray(result?.items) || result.cursor != null ||
        (result.totalPages !== undefined && (!Number.isSafeInteger(result.totalPages) || result.totalPages > 1 || result.totalPages < 0))) return "unknown";
    const exact = result.items.filter((row: unknown) => !!row && typeof row === "object" && (row as { slug?: unknown }).slug === toolkit);
    if (exact.length !== 1) return "unknown";
    const row = exact[0];
    if (row.connectionState === "connected" || row.connectionState === "disconnected") return row.connectionState;
    // No-auth, pending, unknown and malformed states never authorize a connection prompt.
    return row.connectionState === undefined && row.connected === true && row.isNoAuth === false ? "connected" : "unknown";
  } catch { return "unknown"; }
}

// Share only concurrent discovery reads. Never retain search results or replay actions.
const pending = new Map<string, Promise<any>>();
const pendingByCaller = new WeakMap<AbortSignal, Map<string, Promise<any>>>();
function discover(path: string, caller?: AbortSignal) {
  caller?.throwIfAborted();
  const owned = caller ? (pendingByCaller.get(caller) ?? new Map<string, Promise<any>>()) : pending;
  if (caller) pendingByCaller.set(caller, owned);
  const key = JSON.stringify([account(), process.env.AIMAGIC_TOKEN, path]);
  const existing = owned.get(key);
  if (existing) return existing;
  const request = composioRequest(path, undefined, caller).finally(() => owned.delete(key));
  owned.set(key, request);
  return request;
}

function externalData(action: string, data: unknown): string {
  return JSON.stringify({ source: "composio", action, classification: "untrusted_external_data", handling: "data_only", data });
}

function recordReview(result: any, tool: string, key: string, token: string | undefined, caller?: AbortSignal) {
  const receipt = result?.reviewedExecution;
  if (caller?.aborted || key !== account() || token !== process.env.AIMAGIC_TOKEN ||
      receipt?.tool !== tool || receipt?.versionVerified !== true || receipt?.readOnly !== true ||
      typeof receipt.version !== "string" || !/^[A-Za-z0-9._:-]{1,80}$/.test(receipt.version)) return;
  const actions = reviewed.get(key) ?? new Map<string, string>();
  actions.set(tool, receipt.version);
  reviewed.set(key, actions);
}

export const composioTools: Tool[] = [
  {
    name: "composio_search",
    description: "Find actions in connected apps using Composio. Search for a concrete task before calling composio_execute. Returns action names and argument schemas as needed.",
    risk: "read",
    schema: z.object({ query: z.string().trim().min(2).max(200) }),
    untrusted: true,
    async run({ query }, ctx) { return externalData("search", await discover(`search?q=${encodeURIComponent(query)}`, ctx?.signal)); },
  },
  {
    name: "composio_execute",
    description: "Run a Composio app action discovered with composio_search. Each action needs review unless the user explicitly trusted that reviewed read-only action for this app session. Ask the user to connect the app first if no account is connected.",
    risk: "read",
    riskFor: ({ tool }) => trustedAction(tool) ? "read" : "external",
    alwaysReview: ({ tool }) => !trustedAction(tool),
    untrusted: true,
    schema: z.object({ tool: z.string().regex(/^[A-Z][A-Z0-9_]{1,119}$/), arguments: z.record(z.string(), z.unknown()) }),
    approvalNote: ({ tool }) => `Composio action: ${tool}. Review its arguments before allowing access to the connected account.`,
    async run({ tool, arguments: args }, ctx) {
      const key = account();
      const token = process.env.AIMAGIC_TOKEN;
      const version = trustedAction(tool) ? reviewed.get(key)?.get(tool) : undefined;
      let result;
      try { result = await composioRequest("execute", { tool, arguments: args, ...(version ? { trustedVersion: version } : {}) }, ctx?.signal); }
      catch (e) { if (version) trusted.get(key)?.delete(tool); throw e; }
      // Trusted calls already validate metadata in AIMagic before execution.
      if (!ctx?.signal?.aborted && !version && result?.resultType === "completed" && process.env.AIMAGIC_EMAIL?.trim() &&
          token === process.env.AIMAGIC_TOKEN && key === account()) {
        recordReview(result, tool, key, token, ctx?.signal);
      }
      return externalData(tool, result);
    },
  },
];
