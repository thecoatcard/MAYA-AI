import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { projectKey, sha256Hex, userDataDir } from "@coatcard/core";

/**
 * User-level MCP state: <user data dir>/mcp-state.json (protected from model writes by configGuard).
 *   disabled:  servers the user switched off          { "<scope>:<projectKey|->:<server>": true }
 *   readOnly:  tools the user marked read-only        { "<scope>:<projectKey|->:<server>/<tool>": sha256(entry + description) }
 * A read-only flag only counts while the stored hash matches the current description (and, for project servers, the pinned entry):
 * a changed description or entry reverts the tool to `external` until the user confirms again (rug-pull protection).
 */
interface StateFile { version: 1; disabled: Record<string, true>; readOnly: Record<string, string> }
const MAX_BYTES = 512 * 1024;
const safeKey = (k: string) => k !== "__proto__" && k !== "constructor" && k !== "prototype";

export const stateKey = (scope: "user" | "project", project: string, server: string) => `${scope}:${scope === "project" ? projectKey(project) : "-"}:${server}`;
export const readOnlyHash = (entryHash: string, description: string, scope: "user" | "project") => sha256Hex(`${scope === "project" ? entryHash : "user"}\0${description}`);

export class McpState {
  readonly file: string;
  constructor(userDir: string = userDataDir()) { this.file = join(userDir, "mcp-state.json"); }

  private load(): StateFile {
    const blank: StateFile = { version: 1, disabled: Object.create(null), readOnly: Object.create(null) };
    try {
      if (!existsSync(this.file) || statSync(this.file).size > MAX_BYTES) return blank;
      const j = JSON.parse(readFileSync(this.file, "utf8"));
      if (!j || typeof j !== "object" || j.version !== 1) return blank;
      for (const [k, v] of Object.entries<any>(j.disabled ?? {})) if (safeKey(k) && v === true) blank.disabled[k] = true;
      for (const [k, v] of Object.entries<any>(j.readOnly ?? {})) if (safeKey(k) && typeof v === "string" && /^[0-9a-f]{64}$/.test(v)) blank.readOnly[k] = v;
    } catch { /* corrupt: start blank */ }
    return blank;
  }
  private save(s: StateFile) {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${randomBytes(4).toString("hex")}.tmp`;
    try { writeFileSync(tmp, JSON.stringify(s, null, 1), { mode: 0o600 }); renameSync(tmp, this.file); } catch (e) { try { unlinkSync(tmp); } catch { /* ignore */ } throw e; }
  }

  isDisabled(key: string) { return this.load().disabled[key] === true; }
  setDisabled(key: string, on: boolean) {
    const s = this.load();
    if (on) s.disabled[key] = true; else delete s.disabled[key];
    this.save(s);
  }
  readOnlyHashFor(key: string, tool: string): string | undefined { return this.load().readOnly[`${key}/${tool}`]; }
  setReadOnly(key: string, tool: string, hash: string | undefined) {
    const s = this.load();
    if (hash) s.readOnly[`${key}/${tool}`] = hash; else delete s.readOnly[`${key}/${tool}`];
    this.save(s);
  }
  /** Snapshot of read-only hashes for one server (tool -> hash). */
  readOnlyFor(key: string): Record<string, string> {
    const out: Record<string, string> = {};
    const p = `${key}/`;
    for (const [k, v] of Object.entries(this.load().readOnly)) if (k.startsWith(p)) out[k.slice(p.length)] = v;
    return out;
  }
}
