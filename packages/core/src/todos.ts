import { z } from "zod";
import { redactSecrets } from "./redact.js";

export interface Todo {
  content: string;
  status: "pending" | "in_progress" | "completed";
}
const MAX_TODOS = 50;
const MAX_LABEL = 300;
const status = z.enum(["pending", "in_progress", "completed"]);
const item = z.object({ content: z.string(), status });
export const todoSchema = z.object({
  todos: z.array(item.extend({ content: z.string().trim().min(1).max(MAX_LABEL) })).max(MAX_TODOS),
});

/** A bounded checklist snapshot, safe to display or retain. Never carries approval or execution authority. */
export function normalizeTodos(value: unknown): Todo[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_TODOS).flatMap((v) => {
    const parsed = item.safeParse(v);
    if (!parsed.success) return [];
    const content = redactSecrets(parsed.data.content.trim()).slice(0, MAX_LABEL);
    return content ? [{ content, status: parsed.data.status }] : [];
  });
}
