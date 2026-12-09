import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveInside } from "@coatcard/tools-fs";
import { atomicWriteFile } from "./fsutil.js";

export const MEMORY_FILE = "COATCARD.md";
export const MEMORY_MAX_BYTES = 64 * 1024;

export interface MemoryState { path: string; content: string; exists: boolean }

export async function memoryGet(cwd: string): Promise<MemoryState> {
  const path = join(cwd, MEMORY_FILE);
  let st;
  try { st = await lstat(path); } catch (e: any) {
    if (e?.code === "ENOENT") return { path, content: "", exists: false };
    throw e;
  }
  if (!st.isFile()) throw new Error(`${MEMORY_FILE} is not a regular file`);
  if (st.size > MEMORY_MAX_BYTES) throw new Error(`${MEMORY_FILE} is larger than ${MEMORY_MAX_BYTES / 1024} KiB; edit it outside the app`);
  return { path, content: await readFile(await resolveInside(cwd, MEMORY_FILE), "utf8"), exists: true };
}

export async function memorySet(cwd: string, content: string): Promise<MemoryState> {
  if (content.includes("\0")) throw new Error("Content must be text");
  if (Buffer.byteLength(content, "utf8") > MEMORY_MAX_BYTES) throw new Error(`Memory is too large (max ${MEMORY_MAX_BYTES / 1024} KiB)`);
  const target = await resolveInside(cwd, MEMORY_FILE); // refuses a link pointing outside the workspace
  await atomicWriteFile(target, content);
  return { path: join(cwd, MEMORY_FILE), content, exists: true };
}
