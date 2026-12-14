import type { Todo } from "./types.js";

export const isDone = (s: string) => /^(?:complete|completed|done)$/i.test(s.trim());
export const isActive = (s: string) => /progress|run/i.test(s);

/** A `todos` event always REPLACES the list (never merges); malformed payloads and rows are dropped. */
export function reduceTodos(_prev: Todo[], payload: unknown): Todo[] {
  const raw = (payload as { todos?: unknown } | null | undefined)?.todos;
  if (!Array.isArray(raw)) return [];
  return raw.filter((t: any) => t && typeof t.content === "string").map((t: any) => ({ content: t.content, status: String(t.status ?? "pending") }));
}

/** Header counter: completed / total (in_progress is not counted as done). */
export function todoCounts(todos: Todo[]) {
  return { done: todos.filter((t) => isDone(t.status)).length, total: todos.length, active: todos.findIndex((t) => isActive(t.status)) };
}
