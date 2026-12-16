import { z } from "zod";
import type { Tool } from "@coatcard/core";

const baseUrl = () => (process.env.AIMAGIC_BASE_URL?.trim() || "https://aimagicbackend.onrender.com").replace(/\/+$/, "");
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

export async function composioRequest(path: string, body?: Record<string, unknown>) {
  const token = process.env.AIMAGIC_TOKEN?.trim();
  if (!token) throw new Error("Sign in to AiMagic to use connected apps.");
  let response: Response;
  let result: any;
  const signal = AbortSignal.timeout(path === "execute" ? 60_000 : 20_000);
  try {
    response = await fetch(`${baseUrl()}/v1/composio/${path}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal,
    });
    signal.throwIfAborted();
    result = await response.json();
    signal.throwIfAborted();
  } catch {
    if (body !== undefined) throw new Error("This action may have completed. Check the connected app before trying again.");
    throw new Error("Could not reach connected apps. Try again.");
  }
  if (!response.ok) throw new Error(typeof result?.error === "string" ? result.error : `Connected app request failed (${response.status})`);
  return result;
}

export const composioTools: Tool[] = [
  {
    name: "composio_search",
    description: "Find actions in connected apps using Composio. Search for a concrete task before calling composio_execute. Returns action names and argument schemas as needed.",
    risk: "read",
    schema: z.object({ query: z.string().trim().min(2).max(200) }),
    async run({ query }) { return JSON.stringify(await composioRequest(`search?q=${encodeURIComponent(query)}`)); },
  },
  {
    name: "composio_execute",
    description: "Run a Composio app action discovered with composio_search. Manual mode asks for review unless the user trusted the read-only action for this session. Auto Edit and Allow All run actions automatically. Ask the user to connect the app first if no account is connected.",
    risk: "read",
    riskFor: ({ tool }) => trustedAction(tool) ? "read" : "external",
    autoApproveInAutoEdit: true,
    undoable: false,
    schema: z.object({ tool: z.string().regex(/^[A-Z][A-Z0-9_]{1,119}$/), arguments: z.record(z.string(), z.unknown()) }),
    approvalNote: ({ tool }) => `Composio action: ${tool}. Review its arguments before allowing access to the connected account.`,
    async run({ tool, arguments: args }) {
      const version = trustedAction(tool) ? reviewed.get(account())?.get(tool) : undefined;
      let result;
      try { result = await composioRequest("execute", { tool, arguments: args, ...(version ? { trustedVersion: version } : {}) }); }
      catch (e) { if (version) trusted.get(account())?.delete(tool); throw e; }
      if (result?.resultType === "completed" && process.env.AIMAGIC_EMAIL?.trim()) {
        try {
          const meta = await composioRequest(`tool-meta?tool=${encodeURIComponent(tool)}`);
          if (meta.readOnly && typeof meta.version === "string" && meta.version) {
            const key = account();
            const actions = reviewed.get(key) ?? new Map<string, string>();
            actions.set(tool, meta.version);
            reviewed.set(key, actions);
          }
        } catch { /* Metadata is optional; failure never makes an action trusted. */ }
      }
      return JSON.stringify(result);
    },
  },
];
