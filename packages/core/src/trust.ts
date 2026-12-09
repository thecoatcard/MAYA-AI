import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/**
 * User-level trust store: ~/.coatcard/trust.json (or <COATCARD_USER_DATA>/trust.json).
 * Project-supplied extensions (skills now; MCP servers and agents later) are disabled until the user pins them here by
 * content hash. A changed file no longer matches its pin, so it is disabled again (rug-pull protection).
 *
 * Shape:
 *   { version: 1,
 *     projects: { "<normalized project path>": { skills: {name: sha256}, agents: {name: sha256}, mcp: {server: sha256} } },
 *     disabled: { skills: [name], agents: [name] } }          // user-scope items the user switched off
 */
export type TrustKind = "skills" | "agents" | "mcp";
export const TRUST_KINDS: readonly TrustKind[] = ["skills", "agents", "mcp"];

interface TrustFile {
  version: 1;
  projects: Record<string, Partial<Record<TrustKind, Record<string, string>>>>;
  disabled: Partial<Record<"skills" | "agents", string[]>>;
}

const MAX_TRUST_BYTES = 1024 * 1024;
const HEX64 = /^[0-9a-f]{64}$/;

/** User data directory: COATCARD_USER_DATA (set by the desktop app) or ~/.coatcard. */
export function userDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.COATCARD_USER_DATA?.trim() || join(homedir(), ".coatcard");
}

export const sha256Hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

/** Stable key for a project folder: absolute, forward slashes, lowercase on Windows/macOS (case-insensitive file systems). */
export function projectKey(cwd: string): string {
  const p = resolve(cwd).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" || process.platform === "darwin" ? p.toLowerCase() : p;
}

const blank = (): TrustFile => ({ version: 1, projects: Object.create(null), disabled: {} });
const safeName = (s: string) => s !== "__proto__" && s !== "constructor" && s !== "prototype";

export class TrustStore {
  constructor(readonly file: string) {}
  static forEnv(env: NodeJS.ProcessEnv = process.env) { return new TrustStore(join(userDataDir(env), "trust.json")); }

  private cache?: { sig: string; t: TrustFile };
  /** Cached read (keyed by mtime+size) for hot paths such as catalogue scans; never mutate the result. */
  private read(): TrustFile {
    let sig = "absent";
    try { const s = statSync(this.file); sig = `${s.mtimeMs}:${s.size}`; } catch { /* absent */ }
    if (this.cache?.sig === sig) return this.cache.t;
    const t = this.parse();
    this.cache = { sig, t };
    return t;
  }
  private load(): TrustFile { return structuredClone(this.read()); }

  private parse(): TrustFile {
    try {
      if (!existsSync(this.file) || statSync(this.file).size > MAX_TRUST_BYTES) return blank();
      const j = JSON.parse(readFileSync(this.file, "utf8"));
      if (!j || typeof j !== "object" || j.version !== 1) return blank();
      const out = blank();
      if (j.projects && typeof j.projects === "object") {
        for (const [pk, v] of Object.entries<any>(j.projects)) {
          if (!v || typeof v !== "object" || !safeName(pk)) continue;
          const rec: Partial<Record<TrustKind, Record<string, string>>> = {};
          for (const k of TRUST_KINDS) {
            const m = v[k];
            if (!m || typeof m !== "object") continue;
            const clean: Record<string, string> = Object.create(null);
            for (const [name, h] of Object.entries<any>(m)) if (safeName(name) && typeof h === "string" && HEX64.test(h)) clean[name] = h;
            rec[k] = clean;
          }
          out.projects[pk] = rec;
        }
      }
      if (j.disabled && typeof j.disabled === "object") {
        for (const k of ["skills", "agents"] as const) if (Array.isArray(j.disabled[k])) out.disabled[k] = j.disabled[k].filter((x: unknown) => typeof x === "string").slice(0, 1000);
      }
      return out;
    } catch {
      return blank();
    }
  }

  private save(t: TrustFile) {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(t, null, 1), { mode: 0o600 });
      renameSync(tmp, this.file);
      this.cache = undefined;
    } catch (e) {
      try { unlinkSync(tmp); } catch { /* ignore */ }
      throw e;
    }
  }

  /** Pinned hash of a project item, if any. */
  pinned(kind: TrustKind, project: string, name: string): string | undefined {
    return this.read().projects[projectKey(project)]?.[kind]?.[name];
  }
  /** Pin (approve) a project item at this content hash. */
  pin(kind: TrustKind, project: string, name: string, hash: string) {
    if (!safeName(name) || !HEX64.test(hash)) throw new Error("invalid trust entry");
    const t = this.load();
    const pk = projectKey(project);
    const rec = (t.projects[pk] ??= {});
    (rec[kind] ??= Object.create(null))![name] = hash;
    this.save(t);
  }
  /** Remove a pin. Returns whether one existed. */
  unpin(kind: TrustKind, project: string, name: string): boolean {
    const t = this.load();
    const rec = t.projects[projectKey(project)]?.[kind];
    if (!rec || !(name in rec)) return false;
    delete rec[name];
    this.save(t);
    return true;
  }

  /** User-scope items switched off by the user. */
  isUserDisabled(kind: "skills" | "agents", name: string): boolean {
    return (this.read().disabled[kind] ?? []).includes(name);
  }
  setUserDisabled(kind: "skills" | "agents", name: string, disabled: boolean) {
    const t = this.load();
    const cur = new Set(t.disabled[kind] ?? []);
    if (disabled) cur.add(name); else cur.delete(name);
    t.disabled[kind] = [...cur].sort();
    this.save(t);
  }
}
