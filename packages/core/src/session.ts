import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Message } from "./types.js";
import type { Todo } from "./agent.js";
import { repairHistory } from "./repair.js";
import { deleteAttachments, hydrateImages, persistImages } from "./images.js";

export interface SessionData {
  id: string;
  createdAt: string;
  updatedAt: string;
  /** First user message, for listings (or the user's name for it when `renamed`). */
  title: string;
  /** Additive: true once the user renamed the session; saves then keep `title` instead of re-deriving it. */
  renamed?: boolean;
  /** Additive: true once the session has ingested untrusted content. */
  tainted?: boolean;
  /** Additive: reasons why the session was marked tainted. */
  taintReasons?: string[];
  history: Message[];
  /** Optional CLI checklist, stored with its own conversation only. */
  todos?: Todo[];
}
export type SessionInfo = Omit<SessionData, "history" | "todos"> & { messages: number };

const dir = (cwd: string) => join(cwd, ".coatcard", "sessions");
const safeId = (id: string) => {
  if (!/^[\w.-]+$/.test(id) || id.includes("..")) throw new Error(`Invalid session id: ${id}`);
  return id;
};

export const newSessionId = (d = new Date()) => `${d.toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`;

const stripRaw = (h: Message[]): Message[] => h.map(({ raw, ...m }) => m);
const titleOf = (h: Message[]) => {
  const p = h.find((m) => m.role === "user")?.parts.find((x) => x.type === "text") as any;
  return String(p?.text ?? "").replace(/\s+/g, " ").slice(0, 80);
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const queues = new Map<string, Promise<unknown>>();
const generations = new Map<string, symbol | null>();
const keyOf = (file: string) => process.platform === "win32" ? resolve(file).toLowerCase() : resolve(file);
type SaveOptions = { tainted?: boolean; taintReasons?: string[]; generation?: symbol; todos?: Todo[] };
function validTodos(raw: unknown): Todo[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((item): item is Todo => item && typeof item.content === "string" &&
    (item.status === "pending" || item.status === "in_progress" || item.status === "completed"))
    .map(({ content, status }) => ({ content, status }));
}
function enqueue<T>(file: string, execute: () => Promise<T>): Promise<T> {
  const key = keyOf(file);
  const job = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(execute);
  queues.set(key, job);
  const clear = () => { if (queues.get(key) === job) queues.delete(key); };
  job.then(clear, clear);
  return job;
}

/** Atomic replace; Windows can transiently refuse rename over a file that is open (EPERM/EBUSY), so retry. */
async function atomicWrite(file: string, text: string) {
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.tmp`;
  try {
    await writeFile(tmp, text);
    for (let i = 0; ; i++) {
      try { await rename(tmp, file); return; }
      catch (e: any) { if (i >= 5 || !/EPERM|EBUSY|EACCES/.test(String(e?.code))) throw e; await sleep(20 * (i + 1)); }
    }
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}

/** Save a session (raw payloads are never written). Saves to the same file are serialized; the write is atomic. */
export function saveSession(cwd: string, id: string, history: Message[], opts?: SaveOptions): Promise<void> {
  return writeSession(cwd, id, history, undefined, opts);
}

/** Rename a session (the title then survives later saves). Title is trimmed and capped at 200 chars. */
export function renameSession(cwd: string, id: string, title: string): Promise<void> {
  const t = title.replace(/\s+/g, " ").trim().slice(0, 200);
  if (!t) return Promise.reject(new Error("Title must not be empty"));
  return writeSession(cwd, id, undefined, t);
}

/** Delete a session file (missing is an error). */
export async function deleteSession(cwd: string, id: string): Promise<void> {
  const file = join(dir(cwd), `${safeId(id)}.json`);
  await enqueue(file, async () => {
    try {
      if (!(await stat(file)).isFile()) throw new Error("The conversation path is not a regular file. Nothing was removed.");
    } catch (e: any) {
      if (e?.code === "ENOENT") throw new Error(`No such session: ${id}`);
      throw e;
    }
    // If attachment removal is partial, keep the conversation so deletion can be retried.
    await deleteAttachments(cwd, id, { strict: true });
    try { await unlink(file); } catch {
      throw new Error("Could not remove the conversation file. Its attachments may already be removed. Try deleting again.");
    }
    generations.set(keyOf(file), null);
  });
}

/** Explicit same-ID recreation; pass the returned generation with later saves. */
export async function recreateSession(cwd: string, id: string, history: Message[]): Promise<symbol> {
  const generation = Symbol(id);
  await writeSession(cwd, id, history, undefined, { generation }, true);
  return generation;
}

function writeSession(cwd: string, id: string, history?: Message[], renameTo?: string, opts?: SaveOptions, recreate = false): Promise<void> {
  safeId(id);
  const file = join(dir(cwd), `${id}.json`);
  const key = keyOf(file);
  return enqueue(file, async () => {
    const active = generations.get(key);
    if (recreate ? active !== null : (active === null || (history && active !== opts?.generation))) {
      throw new Error(`Session ${id} generation is no longer active`);
    }
    await mkdir(dir(cwd), { recursive: true });
    let createdAt = new Date().toISOString();
    let prev: Partial<SessionData> = {};
    try {
      const stored: unknown = JSON.parse(await readFile(file, "utf8"));
      if (!validSession(stored, id)) throw new Error("Invalid session data");
      prev = stored;
      createdAt = stored.createdAt;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw new Error("The existing conversation could not be read. It was not changed.");
      }
    }
    if (!history) {
      if (!Array.isArray(prev.history)) throw new Error(`No such session: ${id}`);
      history = prev.history;
    }
    const renamed = renameTo !== undefined || prev.renamed === true;
    const tainted = opts?.tainted === true || (opts?.tainted === undefined && prev.tainted === true);
    const rawReasons = opts?.tainted === false ? [] : (opts?.taintReasons ?? (tainted ? prev.taintReasons : undefined));
    const taintReasons = tainted && Array.isArray(rawReasons)
      ? Array.from(new Set(rawReasons.filter((x): x is string => typeof x === "string" && !!x.trim()).map((x) => x.trim())))
      : undefined;
    const title = renameTo ?? (prev.renamed === true && typeof prev.title === "string" ? prev.title : titleOf(history));
    const data: SessionData = { id, createdAt, updatedAt: renameTo !== undefined && prev.updatedAt ? prev.updatedAt : new Date().toISOString(), title, ...(renamed ? { renamed: true } : {}), ...(tainted ? { tainted: true } : {}), ...(taintReasons?.length ? { taintReasons } : {}), history: stripRaw(await persistImages(cwd, id, history)) }; // image bytes live under .coatcard/attachments, never in this JSON
    const todos = validTodos(opts?.todos === undefined ? prev.todos : opts.todos);
    if (todos !== undefined) data.todos = todos;
    await atomicWrite(file, JSON.stringify(data, null, 1));
    if (recreate) generations.set(key, opts!.generation!);
  });
}

const validMessage = (m: any) =>
  m && (m.role === "user" || m.role === "model") && Array.isArray(m.parts) && m.parts.every((p: any) => p && typeof p.type === "string");

const validDate = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const validSession = (value: unknown, id: string): value is SessionData => {
  if (!value || typeof value !== "object") return false;
  const session = value as Partial<SessionData>;
  return session.id === id && validDate(session.createdAt) && validDate(session.updatedAt) &&
    typeof session.title === "string" && Array.isArray(session.history) && session.history.every(validMessage);
};

/** Load a session; `raw` is absent because provider-native data isn't portable across models. Unanswered tool calls are repaired. */
export async function loadSession(cwd: string, id: string): Promise<SessionData> {
  const file = join(dir(cwd), `${safeId(id)}.json`);
  let data: SessionData;
  try {
    data = JSON.parse(await readFile(file, "utf8")) as SessionData;
  } catch (e: any) {
    if (e?.code === "ENOENT") throw new Error(`No such session: ${id}`);
    throw new Error(`Session ${id} is unreadable or corrupted (${file})`);
  }
  if (!data || !Array.isArray(data.history) || !data.history.every(validMessage)) throw new Error(`Session ${id} is corrupted (bad history)`);
  const { todos: rawTodos, ...rest } = data;
  const todos = validTodos(rawTodos);
  return { ...rest, ...(todos !== undefined ? { todos } : {}), history: repairHistory(await hydrateImages(cwd, id, stripRaw(data.history))) };
}

/** Sessions, most recently updated first. Unreadable files are skipped. */
export async function listSessions(cwd: string): Promise<SessionInfo[]> {
  let files: string[] = [];
  try { files = (await readdir(dir(cwd))).filter((f) => f.endsWith(".json") && !f.endsWith(".tmp")); } catch { return []; }
  const out: SessionInfo[] = [];
  for (const f of files) {
    try {
      const value: unknown = JSON.parse(await readFile(join(dir(cwd), f), "utf8"));
      if (!validSession(value, f.slice(0, -5))) continue;
      const { history, todos: _todos, ...rest } = value;
      out.push({ ...rest, messages: history.length });
    } catch {}
  }
  return out.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || a.id.localeCompare(b.id));
}

export async function latestSessionId(cwd: string): Promise<string | undefined> {
  return (await listSessions(cwd))[0]?.id;
}
