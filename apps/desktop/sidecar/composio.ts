import { z } from "zod";
import { createHash } from "node:crypto";
import type { Tool } from "@coatcard/core";

const baseUrl = () => (process.env.AIMAGIC_BASE_URL?.trim() || "https://aimagicbackend.onrender.com").replace(/\/+$/, "");
const reviewed = new Map<string, string>();
const trusted = new Set<string>();
const pending = new Map<string, symbol>();
let session = "";
function account() {
  const key = createHash("sha256").update(JSON.stringify([
    baseUrl(), process.env.AIMAGIC_EMAIL?.trim().toLowerCase(), process.env.AIMAGIC_TOKEN?.trim(),
  ])).digest("hex");
  if (session !== key) {
    reviewed.clear();
    trusted.clear();
    pending.clear();
    session = key;
  }
  return key;
}
const approvals = new WeakMap<object, { account: string; version?: string }>();
const slugPattern = /^[A-Z][A-Z0-9_]{1,119}$/;
const signedIn = () => !!process.env.AIMAGIC_EMAIL?.trim() && !!process.env.AIMAGIC_TOKEN?.trim();
const changed = () => new Error("AiMagic session or action changed. Review this request again.");
const uncertain = () => new Error("This action may have completed. Check the connected app before trying again.");

export function reviewedComposioActions() {
  account();
  if (!signedIn()) return [];
  return [...reviewed].map(([tool, version]) => ({ tool, version, trusted: trusted.has(tool) }));
}

export function setComposioReadTrust(tool: string, enabled: boolean) {
  account();
  if (!slugPattern.test(tool) || !signedIn()) throw new Error("Sign in to AiMagic first.");
  if (!reviewed.has(tool)) throw new Error("Review and run this read-only action once before trusting it.");
  if (enabled) trusted.add(tool); else trusted.delete(tool);
  return { trusted: enabled };
}

export async function composioRequest(path: string, body?: Record<string, unknown>, caller?: AbortSignal) {
  caller?.throwIfAborted();
  const key = account();
  const token = process.env.AIMAGIC_TOKEN?.trim();
  if (!token) throw new Error("Sign in to AiMagic to use connected apps.");
  const timeout = AbortSignal.timeout(path === "execute" ? 60_000 : 20_000);
  const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetch(`${baseUrl()}/v1/composio/${path}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal,
    });
  } catch {
    if (path === "execute") throw uncertain();
    signal.throwIfAborted();
    throw new Error("Could not reach connected apps. Try again.");
  }
  const result = await response.json().catch(() => null);
  if (key !== account() || signal.aborted) {
    if (path === "execute") throw uncertain();
    signal.throwIfAborted();
    throw changed();
  }
  if (!response.ok) {
    if (response.status === 409 && result?.code === "COMPOSIO_REVIEW_REQUIRED") throw changed();
    if (response.status === 401) throw new Error("Sign in to AiMagic again to use connected apps.");
    if (response.status === 429) throw new Error("Connected app usage limit reached. Try again after it resets.");
    if (result?.code === "COMPOSIO_UNAVAILABLE") throw new Error("Connected apps are unavailable on this server.");
    if (path === "execute" && response.status >= 500) throw uncertain();
    if (typeof result?.error === "string" && /not connected|no connected account|connection not found/i.test(result.error)) {
      throw new Error("No connected account. Use composio_connect to connect this app in chat.");
    }
    throw new Error(`Connected app request failed (${response.status})`);
  }
  if (!result || typeof result !== "object" || Array.isArray(result) ||
      (path === "execute" && !["completed", "failed", "blocked"].includes(result.resultType)) ||
      (path.startsWith("toolkits") && !Array.isArray(result.items))) {
    if (path === "execute") throw uncertain();
    throw new Error("The connected app returned an invalid response.");
  }
  return result;
}

export const composioTools: Tool[] = [
  {
    name: "composio_connections",
    description: "Check the current user's Composio app connection status. Search by app name; results include connected and isNoAuth. Never assume an app is disconnected without checking the matching result.",
    risk: "read",
    untrusted: true,
    schema: z.object({ search: z.string().trim().max(100).default("") }),
    async run({ search }, ctx) {
      const page = await composioRequest(`toolkits?search=${encodeURIComponent(search)}`, undefined, ctx.signal);
      return JSON.stringify({ ...page, items: (page.items ?? []).map(({ accountId: _accountId, ...item }: any) => item) });
    },
  },
  {
    name: "composio_connect",
    description: "Show an in-chat Connect card for a disconnected Composio app and wait for the user to authorize it, then continue the request in the same chat. Call this when composio_connections shows connected: false (and isNoAuth: false) for a requested app.",
    risk: "read",
    schema: z.object({
      toolkit: z.string().regex(/^[a-z][a-z0-9_-]{0,79}$/i),
      appName: z.string().trim().min(1).max(100),
    }),
    async run({ toolkit, appName }, ctx) {
      const key = account();
      const page = await composioRequest(`toolkits?search=${encodeURIComponent(toolkit)}`, undefined, ctx.signal);
      const match = (page.items ?? []).find((item: any) => typeof item?.slug === "string" && item.slug.toLowerCase() === toolkit.toLowerCase());
      const resolvedName = typeof match?.name === "string" && match.name ? match.name : appName;
      if (match?.connected === true || match?.isNoAuth === true) {
        return JSON.stringify({ connected: true, toolkit: match.slug ?? toolkit, name: resolvedName });
      }
      if (!ctx.connectApp) {
        throw new Error(`${resolvedName} is not connected. Ask the user to connect it in Settings -> Connections.`);
      }
      const res = await ctx.connectApp({ toolkit: match?.slug ?? toolkit, appName: resolvedName });
      ctx.signal?.throwIfAborted();
      if (key !== account()) throw changed();
      return JSON.stringify({
        connected: res.connected,
        ...(res.cancelled ? { cancelled: true } : {}),
        toolkit: match?.slug ?? toolkit,
        name: resolvedName,
      });
    },
  },
  {
    name: "composio_search",
    description: "Find actions in connected apps using Composio. Search for a concrete task before calling composio_execute. Returns action names and argument schemas as needed.",
    risk: "read",
    untrusted: true,
    schema: z.object({ query: z.string().trim().min(2).max(200) }),
    async run({ query }, ctx) { return JSON.stringify(await composioRequest(`search?q=${encodeURIComponent(query)}`, undefined, ctx.signal)); },
  },
  {
    name: "composio_execute",
    description: "Run a Composio app action discovered with composio_search. Manual mode asks for review unless the user trusted the read-only action for this session. Auto Edit and Allow All run actions automatically. Ask the user to connect the app first if no account is connected.",
    risk: "read",
    untrusted: true,
    riskFor: (args) => {
      if (!args || typeof args !== "object") return "external";
      const key = account();
      const tool = (args as any).tool;
      const version = trusted.has(tool) ? reviewed.get(tool) : undefined;
      approvals.set(args, { account: key, version });
      return version ? "read" : "external";
    },
    autoApproveInAutoEdit: true,
    undoable: false,
    schema: z.object({ tool: z.string().regex(/^[A-Z][A-Z0-9_]{1,119}$/), arguments: z.record(z.string(), z.unknown()) }),
    approvalNote: (args) => `Composio action: ${args && typeof args === "object" && typeof (args as any).tool === "string" ? (args as any).tool : "unknown"}. Review its arguments before allowing access to the connected account.`,
    async run(input, ctx) {
      ctx.signal?.throwIfAborted();
      const { tool, arguments: args } = input;
      const key = account();
      const version = trusted.has(tool) ? reviewed.get(tool) : undefined;
      const approval = approvals.get(input);
      if (approval && (approval.account !== key || approval.version !== version)) throw changed();
      const run = Symbol();
      pending.set(tool, run);
      let result;
      try { result = await composioRequest("execute", { tool, arguments: args, ...(version ? { trustedVersion: version } : {}) }, ctx.signal); }
      catch (e) {
        if (key === account() && pending.get(tool) === run) {
          trusted.delete(tool);
          reviewed.delete(tool);
          pending.delete(tool);
        }
        throw e;
      }
      // The backend already verified trustedVersion and read-only metadata before execution.
      // Only an untrusted execution can establish a new review, never upgrade existing trust.
      if (!version && result.resultType === "completed" && key === account() && signedIn() && pending.get(tool) === run) {
        reviewed.delete(tool);
        trusted.delete(tool);
        try {
          const meta = await composioRequest(`tool-meta?tool=${encodeURIComponent(tool)}`, undefined, ctx.signal);
          if (key === account() && pending.get(tool) === run && meta.readOnly === true &&
              (meta.tool === undefined || meta.tool === tool) && typeof meta.version === "string" &&
              meta.version.trim() && meta.version.length <= 80) {
            reviewed.set(tool, meta.version);
          }
        } catch { /* Metadata is optional; failure never makes an action trusted. */ }
      }
      if (pending.get(tool) === run) pending.delete(tool);
      ctx.signal?.throwIfAborted();
      if (key !== account()) throw uncertain();
      return JSON.stringify(result);
    },
  },
];
