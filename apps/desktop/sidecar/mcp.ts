// RPC surface for MCP servers (docs/EXTENSIBILITY.md section 2). Kept out of rpc.ts so the shared file only holds wiring.
import { z } from "zod";
import type { McpManager, McpServerDetail, McpServerInfo, McpToolInfo } from "@coatcard/mcp";

const serverName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, "invalid server name");
const scope = z.enum(["project", "user"]);

/** zod params for mcp.* (merged into the Rpc schema table). */
export const mcpSchemas = {
  "mcp.list": z.object({ refresh: z.boolean().optional() }).strict(),
  "mcp.get": z.object({ server: serverName }).strict(),
  /** Project servers: pass the `sha256` of the entry the user reviewed (from mcp.get); it is pinned. */
  "mcp.enable": z.object({ server: serverName, sha256: z.string().regex(/^[0-9a-f]{64}$/).optional() }).strict(),
  "mcp.disable": z.object({ server: serverName }).strict(),
  "mcp.restart": z.object({ server: serverName }).strict(),
  "mcp.setReadOnly": z.object({ server: serverName, tool: z.string().min(1).max(200), readOnly: z.boolean() }).strict(),
  /** `entry` is validated (strict zod) by the manager: {type?, command, args?, env?, cwd?, url?, headers?, startupTimeoutMs?, toolTimeoutMs?, maxOutputChars?, disabled?, tools?:{allow}}. */
  "mcp.add": z.object({ scope, name: serverName, entry: z.record(z.string(), z.unknown()), replace: z.boolean().optional() }).strict(),
  "mcp.remove": z.object({ scope, name: serverName }).strict(),
} as const;

export type McpMethod = keyof typeof mcpSchemas;
export const isMcpMethod = (m: string): m is McpMethod => Object.hasOwn(mcpSchemas, m);

export interface McpListResult { servers: McpServerInfo[]; warnings: string[]; files: { source: string; scope: string; path: string; exists: boolean; writable: boolean }[] }

/** Dispatch a validated mcp.* call. Throws Error with a user-presentable message on failure. */
export async function handleMcp(mgr: McpManager, method: McpMethod, p: any, cwd: string, log?: (title: string, ok: boolean) => void): Promise<McpListResult | { server: McpServerDetail } | { ok: true; server: McpServerInfo } | { ok: true; tool: McpToolInfo } | { ok: true; removed: boolean }> {
  await mgr.useWorkspace(cwd);
  switch (method) {
    case "mcp.list": {
      if (p.refresh) mgr.reload();
      return { servers: mgr.list(), warnings: mgr.warnings(), files: mgr.files() };
    }
    case "mcp.get":
      return { server: mgr.detail(p.server) };
    case "mcp.enable": {
      const server = await mgr.enable(p.server, p.sha256);
      log?.(`MCP server enabled: ${p.server}`, true);
      return { ok: true, server };
    }
    case "mcp.disable": {
      const server = await mgr.disable(p.server);
      log?.(`MCP server disabled: ${p.server}`, true);
      return { ok: true, server };
    }
    case "mcp.restart": {
      const server = await mgr.restart(p.server);
      log?.(`MCP server restarted: ${p.server}`, server.status === "ready");
      return { ok: true, server };
    }
    case "mcp.setReadOnly": {
      const tool = mgr.setReadOnly(p.server, p.tool, p.readOnly);
      log?.(`MCP tool ${p.readOnly ? "marked read-only" : "set to ask again"}: ${p.server}/${p.tool}`, true);
      return { ok: true, tool };
    }
    case "mcp.add": {
      const server = await mgr.add(p.scope, p.name, p.entry, { replace: p.replace });
      log?.(`MCP server added (${p.scope}): ${p.name}`, true);
      return { ok: true, server };
    }
    case "mcp.remove": {
      const removed = await mgr.remove(p.scope, p.name);
      log?.(`MCP server removed (${p.scope}): ${p.name}`, removed);
      return { ok: true, removed };
    }
  }
}
