import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Message } from "./types.js";
import { normalizeTodos, type Todo } from "./todos.js";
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
  todos?: Todo[];
}
export type SessionInfo = Omit<SessionData, "history" | "todos"> & { messages: number };

export interface SessionSaveOptions { tainted?: boolean; taintReasons?: string[]; todos?: Todo[] }

const dir = (cwd: string) => join(cwd, ".coatcard", "sessions");
const safeId = (id: string) => {
  if (!/^[\w.-]+$/.test(id) || id.includes("..")) throw new Error(`Invalid session id: ${id}`);
  return id;
};

export const newSessionId = (d = new Date()) => d.toISOString().replace(/[:.]/g, "-");

const stripRaw = (h: Message[]): Message[] => h.map(({ raw, ...m }) => m);
const titleOf = (h: Message[]) => {
  const p = h.find((m) => m.role === "user")?.parts.find((x) => x.type === "text") as any;
  return String(p?.text ?? "").replace(/\s+/g, " ").slice(0, 80);
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const queues = new Map<string, Promise<unknown>>();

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
export function saveSession(cwd: string, id: string, history: Message[], opts?: SessionSaveOptions): Promise<void> {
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
  try { await unlink(file); } catch (e: any) { if (e?.code === "ENOENT") throw new Error(`No such session: ${id}`); throw e; }
  await deleteAttachments(cwd, id); // its stored images go with it
}

function writeSession(cwd: string, id: string, history?: Message[], renameTo?: string, opts?: SessionSaveOptions): Promise<void> {
  safeId(id);
  const file = join(dir(cwd), `${id}.json`);
  const job = (queues.get(file) ?? Promise.resolve()).catch(() => {}).then(async () => {
    await mkdir(dir(cwd), { recursive: true });
    let createdAt = new Date().toISOString();
    let prev: Partial<SessionData> = {};
    try { prev = JSON.parse(await readFile(file, "utf8")); createdAt = prev.createdAt ?? createdAt; } catch {}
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
    const currentTodos = opts?.todos ?? prev.todos;
    const data: SessionData = { id, createdAt, updatedAt: renameTo !== undefined && prev.updatedAt ? prev.updatedAt : new Date().toISOString(), title, ...(renamed ? { renamed: true } : {}), ...(tainted ? { tainted: true } : {}), ...(taintReasons?.length ? { taintReasons } : {}), ...(currentTodos !== undefined ? { todos: normalizeTodos(currentTodos) } : {}), history: stripRaw(await persistImages(cwd, id, history)) }; // image bytes live under .coatcard/attachments, never in this JSON
    await atomicWrite(file, JSON.stringify(data, null, 1));
  });
  queues.set(file, job);
  const clear = () => { if (queues.get(file) === job) queues.delete(file); };
  job.then(clear, clear);
  return job;
}

const validMessage = (m: any) =>
  m && (m.role === "user" || m.role === "model") && Array.isArray(m.parts) && m.parts.every((p: any) => p && typeof p.type === "string");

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
  return { ...data, ...(data.todos !== undefined ? { todos: normalizeTodos(data.todos) } : {}), history: repairHistory(await hydrateImages(cwd, id, stripRaw(data.history))) };
}

/** Sessions, most recently updated first. Unreadable files are skipped. */
export async function listSessions(cwd: string): Promise<SessionInfo[]> {
  let files: string[] = [];
  try { files = (await readdir(dir(cwd))).filter((f) => f.endsWith(".json") && !f.endsWith(".tmp")); } catch { return []; }
  const out: SessionInfo[] = [];
  for (const f of files) {
    try {
      const { history, todos: _todos, ...rest } = JSON.parse(await readFile(join(dir(cwd), f), "utf8")) as SessionData;
      if (!Array.isArray(history)) continue;
      out.push({ ...rest, messages: history.length });
    } catch {}
  }
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function latestSessionId(cwd: string): Promise<string | undefined> {
  return (await listSessions(cwd))[0]?.id;
}
