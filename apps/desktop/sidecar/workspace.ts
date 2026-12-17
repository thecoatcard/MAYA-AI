import { statSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { atomicWriteFile } from "./fsutil.js";

export const MAX_RECENT = 8;
export interface RecentFolder { path: string; name: string }
export interface WorkspaceInfo { cwd: string; name: string; recent: RecentFolder[] }

const nameOf = (p: string) => basename(p) || p;
const same = (a: string, b: string) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

/** Where the recent-folders list lives: Electron userData (COATCARD_USER_DATA) or ~/.coatcard-desktop for dev:web. */
export function defaultStateFile(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.COATCARD_USER_DATA && isAbsolute(env.COATCARD_USER_DATA) ? env.COATCARD_USER_DATA : join(homedir(), ".coatcard-desktop");
  return join(dir, "workspace.json");
}

const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };

export class Workspace {
  private _cwd: string;
  private _generation = 0;
  private recent: string[] = [];
  constructor(o: { cwd: string; file?: string; /** true when the folder was chosen explicitly (COATCARD_CWD) and must not be replaced by the last-used one */ explicit?: boolean }) {
    this._cwd = resolve(o.cwd);
    this.file = o.file;
    this.explicit = !!o.explicit;
  }
  private file?: string;
  private explicit: boolean;

  get cwd(): string { return this._cwd; }
  get generation(): number { return this._generation; }

  async load(): Promise<void> {
    if (!this.file) return;
    try {
      const j = JSON.parse(await readFile(this.file, "utf8"));
      if (Array.isArray(j?.recent)) this.recent = j.recent.filter((x: unknown) => typeof x === "string" && isAbsolute(x)).slice(0, MAX_RECENT);
      // Reopen where the user left off, unless a folder was forced via COATCARD_CWD.
      const last = this.recent.find(isDir);
      if (!this.explicit && last) {
        this._cwd = last;
        this._generation++;
      }
    } catch { /* first run or unreadable: start empty */ }
  }

  info(): WorkspaceInfo {
    return {
      cwd: this._cwd,
      name: nameOf(this._cwd),
      recent: this.recent.filter(isDir).map((p) => ({ path: p, name: nameOf(p) })),
    };
  }

  /** Validate and switch. The caller is responsible for refusing while work is running. */
  async set(p: string): Promise<WorkspaceInfo> {
    if (p.includes("\0")) throw new Error("Invalid path");
    if (!isAbsolute(p)) throw new Error("Workspace path must be absolute");
    let real: string;
    try {
      real = await realpath(p);
      if (!(await stat(real)).isDirectory()) throw new Error("not a directory");
    } catch (e: any) {
      throw new Error(e?.message === "not a directory" ? `Not a directory: ${p}` : `Folder does not exist: ${p}`);
    }
    this._cwd = real;
    this._generation++;
    this.recent = [real, ...this.recent.filter((x) => !same(x, real))].slice(0, MAX_RECENT);
    if (this.file) await atomicWriteFile(this.file, JSON.stringify({ recent: this.recent }, null, 1)).catch(() => {});
    return this.info();
  }
}
