import type { Todo } from "./types.js";

export const isDone = (s: string) => /^(?:complete|completed|done)$/i.test(s.trim());
export const isActive = (s: string) => /^(?:in[ _-]?progress|running|active)$/i.test(s.trim());

export type TodoActivity = "active" | "inactive" | "failed" | "cancelled" | "interrupted" | "completed";
export const todoActivityLabel: Record<TodoActivity, string> = {
  active: "In progress", inactive: "Not running", failed: "Run failed", cancelled: "Run stopped",
  interrupted: "Run interrupted", completed: "Run finished",
};
export function todoRowState(status: string, running: boolean) {
  if (isDone(status)) return { state: "done", label: "Done" } as const;
  if (running) return isActive(status)
    ? { state: "active", label: "In progress" } as const
    : { state: "pending", label: "Pending" } as const;
  return { state: "pending", label: "Not completed" } as const;
}

export interface ChecklistState {
  todos: Todo[];
  activity: TodoActivity;
  owners: ReadonlySet<string>;
  owner?: string;
}
export const emptyChecklist = (): ChecklistState => ({ todos: [], activity: "inactive", owners: new Set() });

/** Associate only freshly reported checklists with actual turns, never restart old work from a global busy flag. */
export function reduceChecklist(state: ChecklistState, event: string, payload: any): ChecklistState {
  if (payload?.taskId) return state;
  const id = typeof payload?.turnId === "string" && payload.turnId ? payload.turnId as string : undefined;
  if (event === "turn.start" && id && id !== "voice" && !id.startsWith("voice:")) {
    return { ...state, owners: new Set([...state.owners, id]) };
  }
  if (event === "todos") {
    if (!Array.isArray(payload?.todos) || (id && !state.owners.has(id))) return state;
    const owner = id ?? Array.from(state.owners).at(-1);
    return { ...state, todos: reduceTodos(state.todos, payload), activity: owner ? "active" : "inactive", owner };
  }
  if (event === "sidecar.disconnected") {
    return { ...state, activity: state.activity === "active" ? "interrupted" : state.activity, owners: new Set(), owner: undefined };
  }
  if ((event !== "turn.end" && event !== "chat.done") || payload?.command) return state;
  if (id && !state.owners.has(id)) return state;
  const owners = new Set(state.owners);
  if (id) owners.delete(id); else owners.clear();
  const finishesOwnChecklist = state.activity === "active" && (!id || state.owner === id);
  const activity = finishesOwnChecklist && ["failed", "cancelled", "interrupted", "completed"].includes(payload?.outcome)
    ? payload.outcome as TodoActivity : finishesOwnChecklist ? "inactive" : state.activity;
  return { ...state, owners, activity, owner: finishesOwnChecklist ? undefined : state.owner };
}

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
