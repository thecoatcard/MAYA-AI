import type { McpManager, McpServerDetail, McpServerInfo, McpToolInfo } from "@coatcard/mcp";

const clip = (t: string, max: number) => (t.length > max ? t.slice(0, max - 3) + "..." : t);

const NOTE: Record<string, string> = { ready: "ready ", stopped: "idle  ", connecting: "start ", disabled: "off   ", "needs-approval": "REVIEW", error: "ERROR " };

/** One list row: status, name, scope, transport, tool count, and the reason when it is not usable. */
export function formatServerRow(s: McpServerInfo): string {
  const tail = s.status === "error" || s.status === "needs-approval" ? s.error ?? "" : s.status === "disabled" ? "disabled" : `${s.toolCount} tools`;
  return `  [${NOTE[s.status] ?? s.status}] ${s.name}  (${s.scope}${s.source === "project-compat" ? ", .mcp.json" : ""}, ${s.transport})  ${clip(tail, 100)}`;
}

export function formatToolRow(t: McpToolInfo): string {
  const risk = t.hidden ? "hidden" : t.readOnly ? "read  " : "asks  ";
  const badges = [t.descriptionChanged ? "description changed: asks again" : "", t.readOnlyHint && !t.readOnly ? "server says read-only (untrusted hint)" : "", t.hidden ?? ""].filter(Boolean);
  return `  [${risk}] ${t.name}${badges.length ? `  {${badges.join("; ")}}` : ""}  ${clip(t.description, 80)}`;
}

/** The exact review a user sees before approving a project server: what will run, with which variables. Values are never shown. */
export function reviewLines(d: McpServerDetail): string[] {
  const e = d.entry;
  const out = [
    `  Review MCP server "${d.name}" from ${d.source === "project-compat" ? ".mcp.json" : "this project's .coatcard/mcp.json"}. It is repository data: approving lets it run code on this machine${d.transport === "http" ? " / talk to a remote host" : ""}.`,
    `  ${d.transport === "http" ? "url" : "command"}: ${d.commandLine}`,
  ];
  if (e?.cwd) out.push(`  cwd: ${e.cwd}`);
  if (e?.env.length) out.push(`  env passed to it: ${e.env.map((v) => `${v.name}=${v.value}`).join(", ")}`);
  if (e?.headers.length) out.push(`  headers: ${e.headers.map((v) => `${v.name}=${v.value}`).join(", ")}`);
  for (const v of d.vars) out.push(`  ${v.credential ? "! " : "  "}references \${${v.name}}${v.credential ? ` - this server will receive your ${v.name}` : ""}`);
  out.push("  Its external tools ask in Manual and Auto-edit. Enabling this server pins approval to this entry; changes require a new review.");
  return out;
}

export interface McpCmdIO {
  mgr: McpManager;
  cwd: string;
  /** Ask a yes/no question; false on no / closed input. */
  confirm(question: string): Promise<boolean>;
}

export const MCP_USAGE = "usage: /mcp | /mcp show <server> | /mcp tools <server> | /mcp enable|disable|trust|restart <server> | /mcp readonly <server> <tool> [off]";

/** /mcp [list|show|enable|disable|trust|tools|restart|readonly]. Returns the lines to print. Never throws. */
export async function mcpCommand(rest: string, io: McpCmdIO): Promise<string[]> {
  const [sub = "list", server, tool, flag] = rest.trim().split(/\s+/);
  const { mgr } = io;
  try {
    await mgr.useWorkspace(io.cwd);
    if (sub === "list" || sub === "") {
      mgr.reload();
      const l = mgr.list();
      if (!l.length) return ["  no MCP servers configured (user: ~/.coatcard/mcp.json; project: .coatcard/mcp.json or .mcp.json)"];
      const out = l.map(formatServerRow);
      if (l.some((s) => s.status === "needs-approval")) out.push("  project servers do not start until you review them: /mcp trust <server>");
      for (const w of mgr.warnings()) out.push(`  warning: ${w}`);
      return out;
    }
    if (!server) return [`  ${MCP_USAGE}`];
    const info = mgr.get(server);
    if (!info) return [`  unknown MCP server "${server}" (see /mcp)`];
    switch (sub) {
      case "show": {
        const d = mgr.detail(server);
        return [
          `  ${d.name} (${d.scope}, ${d.transport}, ${d.status}) sha256 ${d.sha256?.slice(0, 12) ?? "-"}${d.error ? `  ${d.error}` : ""}`, `  file: ${d.file}`,
          `  ${d.transport === "http" ? "url" : "command"}: ${d.commandLine}`,
          ...(d.entry?.env.length ? [`  env: ${d.entry.env.map((v) => `${v.name}=${v.value}`).join(", ")}`] : []),
          `  tools: ${d.tools.filter((t) => !t.hidden).length} exposed, ${d.tools.filter((t) => t.hidden).length} hidden`,
          ...(d.changes.length ? ["  recent tool-set changes:", ...d.changes.slice(-5).map((c) => `    ${c}`)] : []),
          ...(d.log ? ["  log tail (redacted):", ...d.log.trim().split(/\r?\n/).slice(-8).map((l) => `    | ${clip(l, 160)}`)] : []),
        ];
      }
      case "tools": {
        if (info.status === "stopped" && !info.toolCount) await mgr.restart(server);
        const d = mgr.detail(server);
        return d.tools.length ? d.tools.map(formatToolRow) : [`  no tools known yet (status ${d.status}${d.error ? `: ${d.error}` : ""})`];
      }
      case "enable":
      case "trust": {
        const d = mgr.detail(server);
        if (d.scope === "project" && (!d.approved || sub === "trust")) {
          if (!(await io.confirm(reviewLines(d).join("\n") + `\n  approve "${d.name}" and pin sha256 ${d.sha256?.slice(0, 12)}? (y/N): `))) return ["  not approved"];
        }
        await mgr.enable(server, d.scope === "project" ? d.sha256 : undefined);
        await mgr.warmup();
        const n = mgr.get(server)!;
        return [`  enabled ${n.name}: ${n.status}${n.status === "ready" ? ` (${n.toolCount} tools)` : n.error ? ` - ${n.error}` : ""}`];
      }
      case "disable": { const n = await mgr.disable(server); return [`  disabled ${n.name}`]; }
      case "restart": {
        const n = await mgr.restart(server);
        return [`  ${n.name}: ${n.status}${n.status === "ready" ? ` (${n.toolCount} tools)` : n.error ? ` - ${n.error}` : ""}`];
      }
      case "readonly": {
        if (!tool) return [`  ${MCP_USAGE}`];
        const off = flag === "off";
        if (!off) {
          if (info.status === "stopped" && !info.toolCount) await mgr.restart(server);
          const t = mgr.detail(server).tools.find((x) => x.name === tool);
          if (!t) return [`  unknown tool "${tool}" on ${server} (see /mcp tools ${server})`];
          const q = `  Mark ${server}/${tool} read-only?\n  ${clip(t.description, 300)}\n  It will then run WITHOUT asking, in every mode including plan mode. Only do this if the tool can never change anything. If its description changes, it asks again.\n  mark read-only? (y/N): `;
          if (!(await io.confirm(q))) return ["  unchanged"];
        }
        mgr.setReadOnly(server, tool, !off);
        return [`  ${server}/${tool}: ${off ? "asks before running again" : "read-only"}`];
      }
      default:
        return [`  ${MCP_USAGE}`];
    }
  } catch (e) {
    return [`  ${(e as Error).message}`];
  }
}
