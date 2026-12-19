import { z } from "zod";
import type { Tool, ToolContext } from "@coatcard/core";
import { checkedResult, checkReadScope } from "./connectorResults.js";
export { gmailUnreadScope } from "./connectorResults.js";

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
const GITHUB_REPO_LIST = "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER";
const GITHUB_REPO_READ = "github_repository_summary_v1";
const GITHUB_REPO_PATH = "github-repository-summary";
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
  invalidateComposioMetadata();
  return { trusted: enabled };
}

class LegacyToolkitStatusRoute extends Error {}
class ComposioActionRejected extends Error {
  constructor() {
    super("Composio rejected this action. No result was confirmed. Do not retry the same action.");
    this.name = "ComposioActionRejected";
  }
}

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
        ...(schemaProof && !mutation && (path.startsWith("tool-schema?tool=") || path === GITHUB_REPO_PATH) ? { "X-Composio-Schema-Proof": schemaProof } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal,
    });
    signal.throwIfAborted();
    result = await response.json();
    signal.throwIfAborted();
  } catch {
    if (deadline.aborted) throw new Error(mutation
      ? "The action timed out and may have completed. Check the app before trying again."
      : "Could not reach connected apps. The lookup timed out. Try again.");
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
  if (path === "connect" || path === "disconnect-confirmed" || response.status === 401 || response.status === 403) {
    invalidateComposioMetadata();
  }
  if (response.status === 401 || response.status === 403) throw new Error("Access denied. Check your AiMagic sign-in and connected app permissions.");
  if (path === "execute" && response.status === 422 && result?.code === "COMPOSIO_ACTION_REJECTED") {
    throw new ComposioActionRejected();
  }
  if (!response.ok) throw new Error(response.status === 429 ? "Connected app rate limit reached. Try later." :
    mutation && response.status >= 500 ? "This action may have completed. Check the connected app before trying again." :
    `Connected app request failed (${response.status})`);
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
    if (result.connectionState === "disconnected") forgetToolkit(toolkit);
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
    if (row.connectionState === "disconnected") forgetToolkit(toolkit);
    if (row.connectionState === "connected" || row.connectionState === "disconnected") return row.connectionState;
    // No-auth, pending, unknown and malformed states never authorize a connection prompt.
    return row.connectionState === undefined && row.connected === true && row.isNoAuth === false ? "connected" : "unknown";
  } catch { return "unknown"; }
}

// Coalesce only reads with the same cancellation owner.
const pending = new Map<string, Promise<any>>();
const pendingByCaller = new WeakMap<AbortSignal, Map<string, Promise<any>>>();
function discover(path: string, caller?: AbortSignal, proof?: string) {
  caller?.throwIfAborted();
  const owned = caller ? (pendingByCaller.get(caller) ?? new Map<string, Promise<any>>()) : pending;
  if (caller) pendingByCaller.set(caller, owned);
  const key = JSON.stringify([account(), process.env.AIMAGIC_TOKEN, path, proof, generation]);
  const existing = owned.get(key);
  if (existing) return existing;
  const request = composioRequest(path, undefined, caller, proof).finally(() => owned.delete(key));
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
  items: Map<string, { proof: string; expiresAt: number; schema?: string; fixedRead?: string }>;
  searches: Map<string, { visible: ReturnType<typeof compactSearchData>; until: number }>;
};
let generation = 0;
let privateSchemaProofs: SchemaProofs | undefined;
function forgetToolkit(toolkit: string) {
  const prefix = toolkit.toUpperCase() + "_";
  const scope = proofsForCurrentLogin();
  // Cached queries are usable only while all of their receipts are present.
  for (const action of scope.items.keys()) if (action.startsWith(prefix)) scope.items.delete(action);
  const grants = trusted.get(account());
  if (grants) for (const action of grants) if (action.startsWith(prefix)) grants.delete(action);
}
export function invalidateComposioMetadata() {
  generation++;
  privateSchemaProofs = undefined;
}
function proofsForCurrentLogin() {
  const current = account(), token = process.env.AIMAGIC_TOKEN;
  if (!privateSchemaProofs || privateSchemaProofs.account !== current || privateSchemaProofs.token !== token) {
    privateSchemaProofs = { account: current, token, items: new Map(), searches: new Map() };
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
    if (scope.items.get(item.tool)?.proof === item.schemaProof) continue;
    scope.items.delete(item.tool);
    scope.items.set(item.tool, { proof: item.schemaProof, expiresAt });
    while (scope.items.size > 64) scope.items.delete(scope.items.keys().next().value!);
  }
}

async function ownedDiscovery(path: string, caller?: AbortSignal, schemaProof?: string) {
  const owner = account(), token = process.env.AIMAGIC_TOKEN;
  const response = await discover(path, caller, schemaProof);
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

async function exactSchema(tool: string, ctx: ToolContext) {
  if (!discoverable(tool)) throw new Error("Use an exact non-meta Composio action name.");
  ctx?.signal?.throwIfAborted();
  const scope = proofsForCurrentLogin();
  if (!scope.token?.trim()) throw new Error("Sign in to AiMagic to use connected apps.");
  const receipt = scope.items.get(tool);
  if (!receipt) return actionSchemaData(tool, { tool, schemaStatus: scope.catalogue === "legacy" ? "unsupported" : "discovery_required" });
  if (receipt.schema) { ctx?.measure?.("schemaCacheHits", 1); return receipt.schema; }
  const started = Date.now();
  const response = await ownedDiscovery(`tool-schema?tool=${encodeURIComponent(tool)}`, ctx?.signal, receipt.proof)
    .finally(() => ctx?.measure?.("schemaMs", Date.now() - started));
  if (scope !== proofsForCurrentLogin()) throw new Error("The AiMagic account changed. Search again.");
  if (scope.items.get(tool) !== receipt) return actionSchemaData(tool, { tool, schemaStatus: "discovery_required" });
  if (response?.schemaStatus === "discovery_required") scope.items.delete(tool);
  const output = actionSchemaData(tool, response);
  if (JSON.parse(output).data.schemaStatus === "available") {
    receipt.schema = output;
    if (tool === GITHUB_REPO_LIST && response.fixedRead === GITHUB_REPO_READ) receipt.fixedRead = GITHUB_REPO_READ;
  }
  return output;
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
}

// Reject guessed fields before requesting account access. The broker and
// provider remain responsible for full JSON Schema validation and authorization.
function checkAction(tool: string, args: Record<string, unknown>): string | undefined {
  const scope = proofsForCurrentLogin();
  const receipt = scope.items.get(tool);
  if (!receipt) return scope.catalogue === "legacy" ? undefined : "Run composio_search first to discover the exact action.";
  if (!receipt.schema) return "Read composio_tool_schema for this exact action before execution.";
  const schema = JSON.parse(receipt.schema).data.inputSchema;
  if (Array.isArray(schema.required) && schema.required.some((k: unknown) => typeof k === "string" && !Object.hasOwn(args, k))) {
    return "A required argument is missing. Check the exact action schema.";
  }
  if (!schema.properties || schema.oneOf || schema.anyOf || schema.allOf || schema.patternProperties) return;
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key)) {
      if (schema.additionalProperties === false || (schema.additionalProperties === undefined && Object.keys(schema.properties).length)) {
        return "An argument is not listed in the exact action schema. Check field names before continuing.";
      }
      continue;
    }
    const field = schema.properties[key];
    const type = field?.type;
    if (typeof type !== "string" || (value === null && field.nullable)) continue;
    const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
    if (type === "integer" ? !Number.isInteger(value) : type !== actual) return "An argument has the wrong type. Check the action schema.";
  }
}

function fixedRepositorySummary(tool: string, args: unknown, view: unknown) {
  if (tool !== GITHUB_REPO_LIST || (view !== undefined && view !== "summary") ||
      !args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length) return;
  const receipt = proofsForCurrentLogin().items.get(tool);
  return receipt?.fixedRead === GITHUB_REPO_READ ? receipt : undefined;
}

// The checked object is the one ToolExecutor passes to run (this action is
// not editable). Never downgrade an approved fixed GET to a generic execute.
const approvedFixedPath = new WeakMap<object, NonNullable<ReturnType<typeof fixedRepositorySummary>>>();

export const composioTools: Tool[] = [
  {
    name: "composio_search",
    description: "Find connected app actions and enable composio_execute. For an unqualified Gmail unread message count, look up GMAIL_GET_LABEL (UNREAD; use INBOX only if specified), not email retrieval. By default the first match includes its exact inputSchema. Use that directly when appropriate. For another result request composio_tool_schema. Never guess arguments.",
    risk: "read",
    schema: z.object({ query: z.string().trim().min(2).max(200), includeSchema: z.boolean().default(true) }),
    untrusted: true,
    async run({ query, includeSchema }, ctx) {
      ctx?.signal?.throwIfAborted();
      const scope = proofsForCurrentLogin();
      const key = query.trim().replace(/\s+/g, " ");
      const cached = scope.searches.get(key);
      let visible;
      if (cached && cached.until > Date.now() && cached.visible.items.every(i => scope.items.has(i.tool))) {
        ctx?.measure?.("discoveryCacheHits", 1);
        visible = cached.visible;
      } else {
        ctx?.progress?.("discovery", "I'm looking up the available actions.");
        const start = Date.now();
        const response = await ownedDiscovery(`search?q=${encodeURIComponent(query)}&view=compact`, ctx?.signal)
          .finally(() => ctx?.measure?.("discoveryMs", Date.now() - start));
        if (scope !== proofsForCurrentLogin()) throw new Error("The AiMagic account changed. Search again.");
        visible = compactSearchData(response);
        saveSchemaProofs(scope, response, visible);
        if (visible.status !== "available") throw new Error("The app returned an invalid action catalogue.");
        if (visible.items.length && visible.items.every(i => scope.items.has(i.tool))) {
          scope.searches.set(key, { visible, until: Date.now() + 60_000 });
          if (scope.searches.size > 24) scope.searches.delete(scope.searches.keys().next().value!);
        }
      }
      const first = visible.items[0]?.tool;
      if (includeSchema && first && scope.items.has(first)) {
        const selected = JSON.parse(await exactSchema(first, ctx)).data;
        return externalData("search", { ...visible, selected });
      }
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
      return exactSchema(tool, ctx);
    },
  },
  {
    name: "composio_execute",
    ready: () => {
      const scope = proofsForCurrentLogin();
      return scope.catalogue === "legacy" || scope.items.size > 0;
    },
    description: "Run a discovered action using the exact schema. For a plain list of my GitHub repositories, select GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER with no arguments and summary view. This returns the first page, not a total. The app applies any required review; never infer permission for broader actions. For recent received emails explicitly set label_ids to [\"INBOX\"] and max_results to the requested count, newest first. Use summary for lists and full for message bodies. For a Gmail unread count, discover GMAIL_GET_LABEL and validate its exact schema. Read the authenticated mailbox's UNREAD label (INBOX only if requested). Report the verified unreadMessages count, not the number of threads or emails on one page. Do not fetch messages for this. Do not retry rejected or uncertain actions.",
    checkRequest: checkReadScope,
    risk: "read",
    riskFor: ({ tool }) => trustedAction(tool) ? "read" : "external",
    alwaysReview: (input) => {
      const fixed = fixedRepositorySummary(input.tool, input.arguments, input.view);
      if (fixed) approvedFixedPath.set(input, fixed);
      return !fixed && !trustedAction(input.tool);
    },
    executionKey: ({ tool, arguments: args }) => canonical(["composio_execute", tool, args]),
    untrusted: true,
    schema: z.object({ tool: z.string().refine(discoverable), arguments: z.record(z.string(), z.unknown()), view: z.enum(["summary", "full"]).optional() })
      .superRefine((input, ctx) => {
        const message = checkAction(input.tool, input.arguments);
        if (message) ctx.addIssue({ code: "custom", message });
      }),
    approvalNote: ({ tool, arguments: args, view }) => fixedRepositorySummary(tool, args, view)
      ? "This is a fixed read-only GitHub repository summary. Review it because of the current permission mode or the inputs used in this conversation."
      : `Composio action: ${tool}. This connected action requires separate review, even in Allow all mode. AiMagic cannot guarantee which version Composio will run.`,
    async run(input, ctx) {
      const { tool, arguments: args, view } = input;
      const key = account();
      const token = process.env.AIMAGIC_TOKEN;
      ctx?.signal?.throwIfAborted();
      const fixed = fixedRepositorySummary(tool, args, view);
      const approved = approvedFixedPath.get(input);
      if (approved && approved !== fixed) throw new Error("Repository summary discovery or account changed. Search again before continuing.");
      if (fixed) {
        ctx?.progress?.("executing", "I’m reading the GitHub repository summary.");
        const data = await composioRequest(GITHUB_REPO_PATH, undefined, ctx?.signal, fixed.proof);
        ctx?.signal?.throwIfAborted();
        if (token !== process.env.AIMAGIC_TOKEN || key !== account()) throw new Error("Account changed. Check the app before retrying.");
        if (data?.resultType !== "completed" || data.data?.coverage !== "first_page" || !Array.isArray(data.data.repositories))
          throw new Error("Could not verify the GitHub repository summary.");
        return externalData(tool, data);
      }
      const version = trustedAction(tool) ? reviewed.get(key)?.get(tool) : undefined;
      let result, receipt;
      const started = Date.now();
      ctx?.progress?.("executing", "I'm running the approved action.");
      try {
        result = await composioRequest("execute", { tool, arguments: args, ...(version ? { trustedVersion: version } : {}) }, ctx?.signal)
          .finally(() => ctx?.measure?.("executionMs", Date.now() - started));
        if (token !== process.env.AIMAGIC_TOKEN || key !== account()) throw new Error("Account changed. Check the app before retrying.");
        const processing = Date.now();
        receipt = result;
        try { result = checkedResult(tool, result, view, ctx, args); }
        finally { ctx?.measure?.("resultMs", Date.now() - processing); }
      } catch (e) {
        // A confirmed rejection does not make a verified schema vanish.
        // The per-turn execution key still prevents replay of the same action.
        if (!(e instanceof ComposioActionRejected)) invalidateComposioMetadata();
        if (version) trusted.get(key)?.delete(tool);
        throw e;
      }
      // Trusted calls already validate metadata in AIMagic before execution.
      if (!ctx?.signal?.aborted && !version && result?.resultType === "completed" && process.env.AIMAGIC_EMAIL?.trim() &&
          token === process.env.AIMAGIC_TOKEN && key === account()) {
        recordReview(receipt, tool, key, token, ctx?.signal);
      }
      return externalData(tool, result);
    },
  },
];
