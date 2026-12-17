// Shared first-party gateway implementation; both desktop RPC and registry use the same trust state.
export { CONNECTOR_TOOLKITS, composioRequest, composioTools, getComposioToolkitStatus, reviewedComposioActions, setComposioReadTrust,
  stripLegacyDirectConnectorEnv, type ConnectorToolkit, type ToolkitConnectionStatus } from "@coatcard/tools-agent";

import type { ConnectorToolkit } from "@coatcard/tools-agent";

// Manual monitor only; bounded below the renderer’s 10s RPC timeout.
export const COMPOSIO_MANUAL_STATUS_MS = 7_500;

// Intentionally small: only direct imperative requests for a named supported app.
export function connectorIntent(text: string): ConnectorToolkit | undefined {
  if (text.length > 160 || /[\r\n"'\x60<>]/.test(text)) return undefined;
  const plain = text.trim().toLowerCase().replace(/[ \t]+/g, " ").replace(/[.!?]+$/, "");
  const match = /^(?:please )?(?:check|read|show(?: me)?|list|find|search) (?:(?:my|the) )?(?:(?:(?:latest|new|recent|unread) )?(?:emails|messages|inbox|issues|pull requests|repositories|repos|pages|notes) (?:in|on|from) )?(gmail|github|notion)(?: (?:emails|messages|inbox|issues|pull requests|repositories|repos|pages|notes))?(?: please)?$/.exec(plain);
  if (!match) return undefined;
  if (/^(?:please )?(?:find|search) (?:(?:my|the) )?(?:gmail|github|notion)(?: please)?$/.test(plain)) return undefined;
  const app = match[1] as ConnectorToolkit;
  if (/\b(?:emails|messages|inbox)\b/.test(plain) && app !== "gmail") return undefined;
  if (/\b(?:issues|pull requests|repositories|repos)\b/.test(plain) && app !== "github") return undefined;
  if (/\b(?:pages|notes)\b/.test(plain) && app !== "notion") return undefined;
  return app;
}
