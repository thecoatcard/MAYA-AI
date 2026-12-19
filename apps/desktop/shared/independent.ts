// Only unambiguous metadata reads may bypass the conversation/approval queue.
// Never promote quoted text, commands, attachments or a second action.
export function independentRequest(text: string): { kind: "status"; toolkit: string } | { kind: "progress" } | undefined {
  if (text.length > 160 || /[\r\n]/.test(text)) return;
  const plain = text.toLowerCase().trim().replace(/[ \t]+/g, " ").replace(/[.!?]+$/, "");
  if (/^(?:any updates?|what happen(?:ed)?|what(?:'s| is) the (?:status|progress)|what(?:'s| is) (?:done|happening|going on)|what are you (?:doing|working on)|what (?:failed|have you done|did you do)|how is it going|progress update)$/.test(plain)) return { kind: "progress" };
  // The speech recognizer sometimes renders "Composio" as "Compose". Accept
  // that only as an explicitly named broker in a status-only request.
  const broker = plain.replace(/\u2019/g, "'");
  const brokered = /^(?:(?:(?:can|could|would) (?:you|we) )?(?:please )?(?:just )?(?:check|verify|tell me)(?: like)? |i (?:just )?(?:want|wanted) to know(?: like)? )(?:if|whether) (?:i(?:'m| am) connected (?:to|with) (?:my )?(gmail|notion|github)(?: account)?|(?:my )?(gmail|notion|github)(?: account)? is (?:connected|authorized)) (?:through|via) (?:composio|compose)(?: or not)?(?:[.!?] can we (?:just )?check it)?$/.exec(broker)
    ?? /^(?:please )?(?:check|verify) (?:my )?(gmail|notion|github) connection(?: status)? (?:through|via) (?:composio|compose)$/.exec(broker);
  if (brokered) return { kind: "status", toolkit: brokered[1] ?? brokered[2]! };

  const q = plain.replace(/^(?:(?:can|could|would) you )?(?:please )?(?:also )?/, "");
  const spoken = /^(?:ok(?:ay)?[,.]?\s+)?(?:also[,.]?\s+)?(?:(?:can|could|would) you )?(?:just )?(?:tell me|check|verify)(?: like)? (?:if|whether) (?:i(?:'m|’m| am) connected (?:to|with) (?:my )?(gmail|notion|github)(?: account)?|(?:my )?(gmail|notion|github)(?: account)? is connected)(?: or not)?$/.exec(plain);
  if (spoken) return { kind: "status", toolkit: spoken[1] ?? spoken[2]! };
  const m = /^(?:(?:check|verify)(?: if| whether)? )?(?:is )?(?:my )?([a-z][a-z0-9_-]{0,48})(?: account| integration)? (?:is )?(?:connected(?: properly)?|authorized)$/.exec(q)
    ?? /^(?:check|verify) (?:my )?([a-z][a-z0-9_-]{0,48}) (?:connection|connection status)$/.exec(q);
  if (m && !["it", "this", "that", "i", "you", "app"].includes(m[1]!)) return { kind: "status", toolkit: m[1]! };
}

export function appLabel(slug: string) {
  return ({ gmail: "Gmail", github: "GitHub", notion: "Notion" } as Record<string, string>)[slug] ?? slug;
}
