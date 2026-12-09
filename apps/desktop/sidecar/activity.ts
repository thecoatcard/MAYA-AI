import { redactSecrets } from "@coatcard/tools-fs";

export interface ActivityItem { ts: string; kind: "tool" | "task" | "voice" | "error" | "session"; title: string; status: string }

export const ACTIVITY_CAP = 200;

/** Arg keys whose values are bulk content: only their size is shown, never the text. */
const BULK = /^(content|new_string|old_string|body|blocks|slides|sheets|text|html|data|attachments)$/i;

/** One-line, redacted, length-capped summary of tool args. Never includes bulk content (file bodies etc.). */
export function summarizeArgs(args: unknown, max = 100): string {
  if (!args || typeof args !== "object") return "";
  const parts: string[] = [];
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    let s: string;
    if (BULK.test(k)) s = Array.isArray(v) ? `[${v.length} items]` : typeof v === "string" ? `[${v.length} chars]` : "[...]";
    else if (typeof v === "string") s = v.replace(/\s+/g, " ").slice(0, 60);
    else if (typeof v === "number" || typeof v === "boolean") s = String(v);
    else s = Array.isArray(v) ? `[${v.length} items]` : "{...}";
    parts.push(`${k}=${s}`);
  }
  const out = parts.join(" ");
  return redactSecrets(out.length > max ? out.slice(0, max - 3) + "..." : out);
}

export class ActivityLog {
  private items: ActivityItem[] = [];
  constructor(private emit?: (item: ActivityItem) => void, private now: () => Date = () => new Date()) {}
  push(kind: ActivityItem["kind"], title: string, status: string): ActivityItem {
    const item: ActivityItem = { ts: this.now().toISOString(), kind, title: redactSecrets(title).slice(0, 200), status: status.slice(0, 32) };
    this.items.push(item);
    if (this.items.length > ACTIVITY_CAP) this.items.splice(0, this.items.length - ACTIVITY_CAP);
    this.emit?.(item);
    return item;
  }
  /** Oldest first. */
  list(): ActivityItem[] { return [...this.items]; }
}
