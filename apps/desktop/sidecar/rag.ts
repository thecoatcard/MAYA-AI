import { redactSecrets } from "@coatcard/tools-fs";

export type RagState = "idle" | "indexing" | "disabled" | "refused" | "error";
export interface RagStatus { cwd: string; state: RagState; mode?: "semantic" | "lexical"; files?: number; chunks?: number; embedded?: number; provider?: string; message?: string }

/** Structural subset of @coatcard/rag so the sidecar is testable with a fake. */
export interface RagHandleLike {
  status(): { running: boolean; progress?: { filesDone: number; filesTotal: number; chunks: number; embedded: number }; stats: { files: number; chunks: number; embedded: number; model: string | null }; last?: { refused?: string; embedError?: string; embedNotice?: string }; error?: string };
  done: Promise<{ refused?: string; embedError?: string; embedNotice?: string; cancelled?: boolean }>;
  stop(): void;
}
export interface RagApi {
  autoIndex(cwd: string, o?: { full?: boolean; onProgress?: (p: { filesDone: number; filesTotal: number; chunks: number; embedded: number }) => void }): RagHandleLike;
  closeWorkspaces(cwd?: string): Promise<void>;
}

const OFF = /^(off|0|false|no)$/i;
export const ragDisabled = (env: NodeJS.ProcessEnv = process.env) => OFF.test(env.COATCARD_RAG ?? "on");
const PROGRESS_THROTTLE_MS = 400;

/** Background codebase indexing for the current workspace; one handle at a time. Emits rag.status (additive event). */
export class RagManager {
  private handle?: RagHandleLike;
  private cwd = "";
  private gen = 0;
  private last?: RagStatus;
  private lastEmit = 0;

  constructor(private emit: (event: string, data: unknown) => void, private api?: RagApi, private env: NodeJS.ProcessEnv = process.env, private now: () => number = Date.now) {}

  private publish(s: RagStatus, force = true) {
    this.last = s;
    const t = this.now();
    if (!force && t - this.lastEmit < PROGRESS_THROTTLE_MS) return;
    this.lastEmit = t;
    this.emit("rag.status", s);
  }

  /** Current status (also the result of the rag.status RPC). */
  status(cwd: string): RagStatus {
    if (cwd === this.cwd && this.last && !this.handle) return this.last;
    if (this.handle && cwd === this.cwd) return this.read(this.handle, cwd);
    return this.last && this.last.cwd === cwd ? this.last : { cwd, state: ragDisabled(this.env) || !this.api ? "disabled" : "idle", ...(ragDisabled(this.env) ? { message: "disabled (COATCARD_RAG=off)" } : {}) };
  }

  private read(h: RagHandleLike, cwd: string): RagStatus {
    let s: ReturnType<RagHandleLike["status"]>;
    try { s = h.status(); }
    catch { return { cwd, state: "error", message: "Could not read the workspace index. Try indexing it again." }; }
    const base = { files: s.stats.files, chunks: s.stats.chunks, embedded: s.stats.embedded, ...(s.stats.model ? { provider: s.stats.model } : {}) };
    if (s.running) {
      const p = s.progress;
      return { cwd, state: "indexing", ...base, ...(p ? { files: Math.max(base.files, p.filesDone), chunks: p.chunks || base.chunks, embedded: p.embedded, message: `${p.filesDone}/${p.filesTotal} files` } : {}) };
    }
    const refused = s.last?.refused;
    if (refused) return { cwd, state: /^disabled/i.test(refused) ? "disabled" : "refused", message: redactSecrets(refused).slice(0, 300) };
    const note = s.last?.embedError && (s.last.embedNotice ?? "Semantic indexing is unavailable; using keyword-only search.");
    if (s.error && !note) return { cwd, state: "error", ...base, message: redactSecrets(s.error).slice(0, 300) };
    return { cwd, state: "idle", mode: base.embedded > 0 && !note ? "semantic" : "lexical", ...base, ...(note ? { message: redactSecrets(note).slice(0, 300) } : {}) };
  }

  reindex(cwd: string, full = false): RagStatus {
    if (this.status(cwd).state !== "indexing") this.open(cwd, !full, full);
    return this.status(cwd);
  }

  /** Start (or restart for a new folder) indexing; the previous handle is stopped first. Never throws. */
  open(cwd: string, retryCancelled = true, full = false): void {
    if (cwd === this.cwd && this.handle && this.status(cwd).state === "indexing") return;
    this.stop();
    this.cwd = cwd;
    const gen = ++this.gen;
    if (ragDisabled(this.env)) return this.publish({ cwd, state: "disabled", message: "disabled (COATCARD_RAG=off)" });
    if (!this.api) { this.last = { cwd, state: "disabled", message: "Codebase search is not available." }; return; }
    let h: RagHandleLike;
    try {
      h = this.api.autoIndex(cwd, {
        full,
        onProgress: () => { if (gen === this.gen && this.handle) this.publish(this.read(this.handle, cwd), false); },
      });
    } catch (e) {
      return this.publish({ cwd, state: "error", message: redactSecrets(e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
    this.handle = h;
    const first = this.read(h, cwd);
    this.publish(first);
    h.done.then((result) => {
      if (gen !== this.gen) return; // superseded by another workspace
      if (result.cancelled && retryCancelled && !result.refused) {
        // A rapid switch back can join the earlier pass while its abort drains.
        this.handle = undefined;
        this.open(cwd, false);
        return;
      }
      const done = this.read(h, cwd);
      this.publish(done);
    }, () => {
      if (gen !== this.gen) return;
      this.handle = undefined;
      this.publish({ cwd, state: "error", message: "Indexing failed. Try indexing this workspace again." });
    });
  }

  /** Stop the running handle (the partial index stays valid). */
  stop(): void {
    this.gen++;
    const h = this.handle;
    this.handle = undefined;
    try { if (h?.status().running) h.stop(); } catch { /* ignore */ }
  }

  /** Shutdown: stop indexing and close the databases. */
  async close(): Promise<void> {
    this.stop();
    try { await this.api?.closeWorkspaces(); } catch { /* ignore */ }
  }
}
