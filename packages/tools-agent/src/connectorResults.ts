import type { ToolContext } from "@coatcard/core";

/** Match only an unqualified, single Gmail unread-count request. */
export function gmailUnreadScope(text: string): "UNREAD" | "INBOX" | undefined {
  if (text.length > 160 || /[\r\n]/.test(text)) return;
  const q = text.trim().toLowerCase().replace(/[ \t]+/g, " ").replace(/[.!?]+$/, "");
  const match = /^(?:(?:i (?:just )?(?:want|wanted) to know|(?:(?:can|could|would) you )?(?:please )?(?:just )?(?:tell me|show me|check))(?: like)? )?how many (?:unread emails?|emails? (?:are )?unread) (?:(?:are )?in (?:my )?|do i have in (?:my )?)gmail( inbox)?$/.exec(q);
  return match ? match[1] ? "INBOX" : "UNREAD" : undefined;
}

// Validate a model-selected inbox read. Never choose the action or silently
// change its arguments. Leave broader searches and paginated reads alone.
export function checkReadScope(input: { tool: string; arguments: Record<string, unknown> }, text: string) {
  const gmail = /\bgmail\b/i.test(text), outlook = /\boutlook\b/i.test(text);
  if (gmail && !outlook && input.tool.startsWith("OUTLOOK_")) return "The user named Gmail. Do not use Outlook as a fallback.";
  if (outlook && !gmail && input.tool.startsWith("GMAIL_")) return "The user named Outlook. Do not use Gmail as a fallback.";
  const unread = gmailUnreadScope(text);
  if (unread) {
    if (input.tool !== "GMAIL_GET_LABEL") return "For this count only, discover GMAIL_GET_LABEL and read its exact schema. Do not fetch email messages.";
    if ((input.arguments.label_id ?? input.arguments.id) !== unread ||
        (input.arguments.user_id !== undefined && input.arguments.user_id !== "me")) {
      return "Use the requested Gmail system label (" + unread + ") and the authenticated mailbox only.";
    }
  }
  if (input.tool !== "GMAIL_FETCH_EMAILS" || text.length > 200) return;
  const match = /\b(?:last|latest|newest|most recent) (\d{1,2}) (?:received )?(?:gmail )?emails?\b/i.exec(text);
  if (!match || !/\b(?:inbox|received)\b/i.test(text) || /\b(?:archive[ds]?|spam|trash|sent|everywhere|all mail|excluding|except)\b/i.test(text)) return;
  const args = input.arguments;
  if (args.page_token) return;
  if (args.max_results !== Number(match[1])) return "Set max_results to the number of messages the user requested.";
  if (!(Array.isArray(args.label_ids) && args.label_ids.includes("INBOX")) &&
      !(typeof args.query === "string" && /(?:^|\s)(?:in|label):inbox(?:\s|$)/i.test(args.query))) {
    return 'This request is limited to the inbox. Specify label_ids ["INBOX"] or query "in:inbox".';
  }
}

const record = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
function field(value: unknown, max: number) {
  return typeof value === "string" ? value.replace(/[\s\u0000-\u001F]+/g, " ").trim().slice(0, max) : "";
}

function messageRow(message: unknown) {
  if (!record(message)) throw new Error("Gmail returned an invalid message.");
  const headers = message.payload?.headers ?? message.headers;
  const header = (name: string) => Array.isArray(headers)
    ? headers.find(h => typeof h?.name === "string" && h.name.toLowerCase() === name)?.value
    : headers?.[name];
  const timestamp = Number(message.messageTimestamp ?? message.internalDate);
  const date = field(message.messageTimestamp, 80) || field(message.date ?? header("date"), 80);
  const row = {
    sender: field(message.sender ?? message.from ?? header("from"), 200),
    subject: field(message.subject ?? header("subject"), 250),
    date: Number.isFinite(timestamp) && timestamp > 0 && timestamp < 8.64e15
      ? new Date(timestamp < 1e11 ? timestamp * 1000 : timestamp).toISOString() : date,
    preview: field(message.snippet ?? message.preview?.body ?? message.preview ?? message.messageText, 220),
  };
  // Keep authentication codes and sign-in links out of inbox summaries and progress cards.
  if (/\b(?:one[ -]time (?:password|passcode|code|pin)|otp|(?:login|log[ -]in|sign[ -]in|verification|security|access|authentication)\s+(?:code|pin|link)|password reset|reset your password|(?:your|the) code (?:is|expires)|(?:enter|use) (?:this|the|your) code)\b/i.test(row.subject + " " + row.preview)) {
    row.subject = "Sign-in or security message";
    row.preview = "Hidden in the summary. Open the message in your mail app to view it.";
  }
  if (!row.sender && !row.subject && !row.date && !row.preview) throw new Error("Gmail returned a message without readable fields.");
  return row;
}

// The session API reports action failures inside successful HTTP responses.
// Never expose provider error strings, which may contain private input.
export function checkedResult(tool: string, result: unknown, view: string | undefined, ctx?: ToolContext, args?: Record<string, unknown>) {
  if (!record(result)) throw new Error("The app returned an unreadable response.");
  if (result.resultType === "blocked") throw new Error("The connected app blocked this action.");
  if (result.resultType !== "completed" || result.error || result.successful === false || result.data?.successful === false || result.data?.error) {
    const auth = /unauthori[sz]ed|expired|invalid.grant|revoked|not connected|reconnect|authentication/i.test(String(result.error ?? result.data?.error));
    throw new Error(auth ? "Access expired or was denied. Reconnect the app in Settings." :
      "The app did not confirm success. Check the app before trying again.");
  }
  const label = args?.label_id ?? args?.id;
  if (tool === "GMAIL_GET_LABEL" && (label === "UNREAD" || label === "INBOX")) {
    const data = result.data?.data ?? result.data;
    if (!record(data) || data.id !== label || !Number.isSafeInteger(data.messagesUnread) || data.messagesUnread < 0) {
      throw new Error("Gmail did not confirm the unread message count for the requested label.");
    }
    ctx?.progress?.("processing", "Gmail returned its unread message count.");
    return { resultType: "completed", data: { label, unreadMessages: data.messagesUnread } };
  }
  if (tool !== "GMAIL_FETCH_EMAILS") {
    ctx?.progress?.("processing", "The app returned a result. I'm checking it now.");
    return result;
  }
  const data = result.data?.data ?? result.data;
  if (!Array.isArray(data?.messages)) throw new Error("Gmail did not return a valid message list.");
  const rows = data.messages.map(messageRow);
  const count = rows.length;
  const message = count ? `Gmail returned ${count} ${count === 1 ? 'message' : 'messages'}.` : "Gmail returned no matching messages.";
  ctx?.progress?.("processing", message, rows.slice(0, 10));
  if (view === "full") return result;
  return { resultType: "completed", data: { messages: rows, count,
    ...(typeof data.nextPageToken === "string" && { nextPageToken: data.nextPageToken }) } };
}
