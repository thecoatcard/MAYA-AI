// Shared first-party gateway implementation; both desktop RPC and registry use the same trust state.
export { CONNECTOR_TOOLKITS, composioRequest, composioTools, getComposioToolkitStatus, invalidateComposioMetadata, reviewedComposioActions, setComposioReadTrust,
  stripLegacyDirectConnectorEnv, type ConnectorToolkit, type ToolkitConnectionStatus } from "@coatcard/tools-agent";

import { gmailUnreadScope, type ConnectorToolkit } from "@coatcard/tools-agent";

// Manual monitor only; bounded below the renderer’s 10s RPC timeout.
export const COMPOSIO_MANUAL_STATUS_MS = 7_500;

// Intentionally small: only direct imperative requests for a named supported app.
export function connectorIntent(text: string): ConnectorToolkit | undefined {
  if (text.length > 160 || /[\r\n"'\x60<>]/.test(text)) return undefined;
  const plain = text.trim().toLowerCase().replace(/[ \t]+/g, " ").replace(/[.!?]+$/, "");
  // Account preflight only. The model still chooses the action and its arguments.
  const read = plain.replace(/^(?:hmm[.,]? )?(?:(?:can|could|would) you )?(?:please )?/, "");
  if (/^(?:tell me|show me|list|fetch|read|get|check) (?:what (?:all )?|all )?(?:(?:my|the) )?(?:(?:last|latest|recent|newest|unread) )?(?:\d{1,3} )?(?:received )?(?:gmail )?(?:emails?|mails?)(?: i (?:have )?received)?(?: (?:in|from) (?:my )?(?:gmail(?: inbox)?|inbox))?$/.test(read)) return "gmail";
  if (gmailUnreadScope(text)) return "gmail";
  const match = /^(?:please )?(?:check|read|show(?: me)?|list|find|search) (?:(?:my|the) )?(?:(?:(?:latest|new|recent|unread) )?(?:emails|messages|inbox|issues|pull requests|repositories|repos|pages|notes) (?:in|on|from) )?(gmail|github|notion)(?: (?:emails|messages|inbox|issues|pull requests|repositories|repos|pages|notes))?(?: please)?$/.exec(plain);
  if (!match) return undefined;
  if (/^(?:please )?(?:find|search) (?:(?:my|the) )?(?:gmail|github|notion)(?: please)?$/.test(plain)) return undefined;
  const app = match[1] as ConnectorToolkit;
  if (/\b(?:emails|messages|inbox)\b/.test(plain) && app !== "gmail") return undefined;
  if (/\b(?:issues|pull requests|repositories|repos)\b/.test(plain) && app !== "github") return undefined;
  if (/\b(?:pages|notes)\b/.test(plain) && app !== "notion") return undefined;
  return app;
}
