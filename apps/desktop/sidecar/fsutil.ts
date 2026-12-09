import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Atomic replace (tmp + rename in the same dir). Windows can transiently refuse the rename, so retry. */
export async function atomicWriteFile(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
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

/** Serialize async jobs per key (e.g. one writer per file). */
export class KeyedQueue {
  private q = new Map<string, Promise<unknown>>();
  run<T>(key: string, job: () => Promise<T>): Promise<T> {
    const p = (this.q.get(key) ?? Promise.resolve()).catch(() => {}).then(job);
    this.q.set(key, p);
    const clear = () => { if (this.q.get(key) === p) this.q.delete(key); };
    p.then(clear, clear);
    return p;
  }
}
