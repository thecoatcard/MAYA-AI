import { deleteSession, listSessions, loadSession, renameSession, repairHistory, saveSession, normalizeTodos, type Message, type Todo, type SessionSaveOptions } from "@coatcard/core";
import { stripAttachments } from "@coatcard/tools-fs";

export interface StoredInfo { id: string; title: string; renamed?: boolean; updatedAt: string; messages: number }
export interface StoredSession { id: string; title: string; renamed?: boolean; tainted?: boolean; taintReasons?: string[]; history: Message[]; todos?: Todo[] }

/** Persistence seam for sessions (disk in production, in-memory in tests/default). */
export interface SessionStore {
  list(cwd: string): Promise<StoredInfo[]>;
  load(cwd: string, id: string): Promise<StoredSession>;
  save(cwd: string, id: string, history: Message[], opts?: SessionSaveOptions): Promise<void>;
  rename(cwd: string, id: string, title: string): Promise<void>;
  delete(cwd: string, id: string): Promise<void>;
}

/** <cwd>/.coatcard/sessions via packages/core/src/session.ts. */
export const diskSessionStore: SessionStore = {
  async list(cwd) { return (await listSessions(cwd)).map((s) => ({ id: s.id, title: s.title, renamed: s.renamed, updatedAt: s.updatedAt, messages: s.messages })); },
  async load(cwd, id) { const s = await loadSession(cwd, id); return { id: s.id, title: s.title, renamed: s.renamed, ...(s.tainted ? { tainted: true } : {}), ...(s.taintReasons?.length ? { taintReasons: s.taintReasons } : {}), ...(s.todos !== undefined ? { todos: s.todos } : {}), history: repairHistory(s.history) }; },
  save: (cwd, id, h, opts) => saveSession(cwd, id, h, opts),
  rename: (cwd, id, t) => renameSession(cwd, id, t),
  delete: (cwd, id) => deleteSession(cwd, id),
};

const firstUserText = (h: Message[]) => {
  const p = h.find((m) => m.role === "user")?.parts.find((x) => x.type === "text") as { text?: string } | undefined;
  return String(p?.text ?? "").replace(/\s+/g, " ").trim();
};
export const autoTitle = (h: Message[]) => stripAttachments(firstUserText(h)).slice(0, 60);

export function memorySessionStore(): SessionStore {
  const m = new Map<string, { id: string; title: string; renamed?: boolean; tainted?: boolean; taintReasons?: string[]; updatedAt: string; history: Message[]; todos?: Todo[] }>();
  const key = (cwd: string, id: string) => `${cwd}\0${id}`;
  const need = (cwd: string, id: string) => { const s = m.get(key(cwd, id)); if (!s) throw new Error(`No such session: ${id}`); return s; };
  return {
    async list(cwd) {
      return [...m.entries()].filter(([k]) => k.startsWith(cwd + "\0")).map(([, s]) => ({ id: s.id, title: s.title, renamed: s.renamed, updatedAt: s.updatedAt, messages: s.history.length }))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },
    async load(cwd, id) { const s = need(cwd, id); return { id, title: s.title, renamed: s.renamed, ...(s.tainted ? { tainted: true } : {}), ...(s.taintReasons?.length ? { taintReasons: [...s.taintReasons] } : {}), ...(s.todos !== undefined ? { todos: normalizeTodos(s.todos) } : {}), history: repairHistory(structuredClone(s.history)) }; },
    async save(cwd, id, history, opts) {
      const prev = m.get(key(cwd, id));
      const tainted = opts?.tainted === true || (opts?.tainted === undefined && prev?.tainted === true);
      const taintReasons = tainted ? (opts?.taintReasons ?? prev?.taintReasons) : undefined;
      const currentTodos = opts?.todos ?? prev?.todos;
      m.set(key(cwd, id), { id, title: prev?.renamed ? prev.title : autoTitle(history), renamed: prev?.renamed, ...(tainted ? { tainted: true } : {}), ...(taintReasons?.length ? { taintReasons: [...taintReasons] } : {}), updatedAt: new Date().toISOString(), ...(currentTodos !== undefined ? { todos: normalizeTodos(currentTodos) } : {}), history: structuredClone(history) });
    },
    async rename(cwd, id, title) { const s = need(cwd, id); s.title = title; s.renamed = true; },
    async delete(cwd, id) { need(cwd, id); m.delete(key(cwd, id)); },
  };
}
