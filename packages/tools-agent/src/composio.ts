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
const discoverable = (value: unknown): value is string => typeof value === "string" && slugPattern.test(value) && !value.startsWith("COMPOSIO_");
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

export async function composioRequest(path: string, body?: Record<string, unknown>, caller?: AbortSignal, schemaProof?: string) {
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
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}),
        ...(schemaProof && !mutation && path.startsWith("tool-schema?tool=") ? { "X-Composio-Schema-Proof": schemaProof } : {}) },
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
  if (response.status === 428 && !mutation && path.startsWith("tool-schema?tool=") && result?.code === "COMPOSIO_SCHEMA_DISCOVERY_REQUIRED") {
    return { tool: new URLSearchParams(path.split("?")[1]).get("tool"), schemaStatus: "discovery_required" };
  }
  if (response.status === 404 && !mutation && path.startsWith("tool-schema?tool=") &&
      result?.statusCode === 404 && result.error === "Not Found" && result.message === `Route GET:/v1/composio/${path} not found`) {
    return { tool: new URLSearchParams(path.split("?")[1]).get("tool"), schemaStatus: "unsupported" };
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

type SchemaProofs = {
  account: string;
  token: string | undefined;
  catalogue?: "compact" | "legacy";
  items: Map<string, { proof: string; expiresAt: number }>;
};
let privateSchemaProofs: SchemaProofs | undefined;
function proofsForCurrentLogin() {
  const current = account(), token = process.env.AIMAGIC_TOKEN;
  if (!privateSchemaProofs || privateSchemaProofs.account !== current || privateSchemaProofs.token !== token) {
    privateSchemaProofs = { account: current, token, items: new Map() };
  }
  for (const [tool, receipt] of privateSchemaProofs.items) if (receipt.expiresAt <= Date.now()) privateSchemaProofs.items.delete(tool);
  return privateSchemaProofs;
}

function saveSchemaProofs(scope: SchemaProofs, response: any, visible: ReturnType<typeof compactSearchData>) {
  if (scope !== proofsForCurrentLogin() || visible.status !== "available") return;
  if (response?.status !== "available" || !Array.isArray(response.items)) {
    if (!scope.catalogue) scope.catalogue = "legacy";
    return;
  }
  const allowed = new Set(visible.items.map(item => item.tool));
  for (const item of response.items.slice(0, 12)) {
    if (typeof item?.tool !== "string" || !allowed.has(item.tool) || typeof item.schemaProof !== "string") continue;
    const match = /^([1-9]\d{11,14})\.([a-f0-9]{64})$/.exec(item.schemaProof);
    if (!match) continue;
    const expiresAt = Number(match[1]), now = Date.now();
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + 125_000) continue;
    scope.catalogue = "compact";
    scope.items.delete(item.tool);
    scope.items.set(item.tool, { proof: item.schemaProof, expiresAt });
    while (scope.items.size > 64) scope.items.delete(scope.items.keys().next().value!);
  }
}

async function ownedDiscovery(path: string, caller?: AbortSignal, schemaProof?: string) {
  const owner = account(), token = process.env.AIMAGIC_TOKEN;
  const response = await (schemaProof ? composioRequest(path, undefined, caller, schemaProof) : discover(path, caller));
  caller?.throwIfAborted();
  if (owner !== account() || token !== process.env.AIMAGIC_TOKEN) throw new Error("The AiMagic account changed. Search again.");
  return response;
}

/** Normalizes the opt-in compact route and older brokers that ignore its view parameter. */
function compactSearchData(response: any) {
  const matches = new Set<string>();
  let scan = 0, partial = false;
  const add = (slug: unknown) => {
    if (++scan > 400) { partial = true; return; }
    if (discoverable(slug)) matches.add(slug);
  };
  const compact = response?.status === "available" && Array.isArray(response.items);
  const legacy = response?.success !== false && (Array.isArray(response?.results) ||
    (response?.toolSchemas && typeof response.toolSchemas === "object" && !Array.isArray(response.toolSchemas)));
  if (!compact && !legacy) return { status: "unavailable", items: [], resultCount: 0, matchCount: null, truncated: false };
  if (compact) {
    for (const item of response.items) { add(item?.tool); if (partial) break; }
  } else {
    if (Array.isArray(response.results)) for (const result of response.results) {
      if (++scan > 400) { partial = true; break; }
      if (typeof result === "string") add(result);
      else for (const group of [result?.primaryToolSlugs, result?.relatedToolSlugs]) {
        if (Array.isArray(group)) for (const slug of group) { add(slug); if (partial) break; }
        if (partial) break;
      }
      if (partial) break;
    }
    if (!partial && response.toolSchemas && typeof response.toolSchemas === "object" && !Array.isArray(response.toolSchemas)) {
      for (const slug in response.toolSchemas) if (Object.hasOwn(response.toolSchemas, slug)) { add(slug); if (partial) break; }
    }
  }
  const items = [...matches].slice(0, 12).map(tool => ({ tool, summary: tool.toLowerCase().replaceAll("_", " ").slice(0, 96) }));
  const count = compact ? response.matchCount : matches.size;
  return { status: "available", items, resultCount: items.length,
    matchCount: !partial && Number.isSafeInteger(count) && count >= items.length ? count : null,
    truncated: partial || matches.size > items.length || (compact && (response.truncated === true || count > items.length)),
  };
}

function actionSchemaData(tool: string, response: any): string {
  const envelope = (schemaStatus: string, inputSchema?: unknown) => externalData("tool_schema",
    { tool, schemaStatus, ...(inputSchema !== undefined && { inputSchema }) });
  if (response?.tool !== tool) return envelope("unsupported");
  if (response.schemaStatus !== "available") return envelope(response.schemaStatus === "too_large" || response.schemaStatus === "discovery_required"
    ? response.schemaStatus : "unsupported");
  if (!response.inputSchema || typeof response.inputSchema !== "object" || Array.isArray(response.inputSchema)) return envelope("unsupported");
  const whole = envelope("available", response.inputSchema);
  return Buffer.byteLength(whole) <= 10_000 ? whole : envelope("too_large");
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
    description: "Find actions in connected apps using Composio. Returns a bounded list of action names, not schemas. Use composio_tool_schema on one exact action before composing arguments.",
    risk: "read",
    schema: z.object({ query: z.string().trim().min(2).max(200) }),
    untrusted: true,
    async run({ query }, ctx) {
      const scope = proofsForCurrentLogin();
      const response = await ownedDiscovery(`search?q=${encodeURIComponent(query)}&view=compact`, ctx?.signal);
      if (scope !== proofsForCurrentLogin()) throw new Error("The AiMagic account changed. Search again.");
      const visible = compactSearchData(response);
      saveSchemaProofs(scope, response, visible);
      return externalData("search", visible);
    },
  },
  {
    name: "composio_tool_schema",
    description: "Read the input validation schema for one exact action from a recent composio_search. If discovery is required, search again first. If unsupported or too large, do not guess arguments. Prose, examples and defaults are omitted. This does not execute an action or grant authorization.",
    risk: "read",
    schema: z.object({ tool: z.string().refine(discoverable, "Use an exact non-meta Composio action name.") }).strict(),
    untrusted: true,
    async run({ tool }, ctx) {
      if (!discoverable(tool)) throw new Error("Use an exact non-meta Composio action name.");
      ctx?.signal?.throwIfAborted();
      const scope = proofsForCurrentLogin();
      if (!scope.token?.trim()) throw new Error("Sign in to AiMagic to use connected apps.");
      const receipt = scope.items.get(tool);
      if (!receipt) return actionSchemaData(tool, { tool, schemaStatus: scope.catalogue === "legacy" ? "unsupported" : "discovery_required" });
      const response = await ownedDiscovery(`tool-schema?tool=${encodeURIComponent(tool)}`, ctx?.signal, receipt.proof);
      if (scope !== proofsForCurrentLogin()) throw new Error("The AiMagic account changed. Search again.");
      if (response?.schemaStatus === "discovery_required" && scope.items.get(tool) === receipt) scope.items.delete(tool);
      return actionSchemaData(tool, response);
    },
  },
  {
    name: "composio_execute",
    description: "Run a Composio app action discovered with composio_search after retrieving its arguments with composio_tool_schema. Each action needs review unless the user explicitly trusted that reviewed read-only action for this app session. Ask the user to connect the app first if no account is connected.",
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
