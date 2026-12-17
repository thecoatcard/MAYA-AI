import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDdgBlocked, parseDdgHtml, resultUrlKey, type RawResult } from "./html.js";
import { WebError, defaultResolver, pinnedHop, validateUrl, type HopFn, type Resolver } from "./ssrf.js";

export interface SearchParams { query: string; max: number; kind: "text" | "news"; region?: string; time?: "d" | "w" | "m" | "y" }
export interface SearchOutcome { backend: "ddgs" | "native"; results: RawResult[]; note?: string }

export const SEARCH_LIMITS = { timeoutMs: 20_000, cacheMs: 10 * 60_000, cacheMax: 100, minGapMs: 1000, maxQueryChars: 400 };

// ---- exec seam (no shell, ever) -------------------------------------------

export interface ExecResult { code: number | null; stdout: string; stderr: string; timedOut?: boolean }
export type ExecFn = (file: string, args: string[], o: { input?: string; timeoutMs: number }) => Promise<ExecResult>;

/** spawn WITHOUT a shell; args are passed as an argv array and input via stdin. */
export const defaultExec: ExecFn = (file, args, o) =>
  new Promise((resolve) => {
    let out = "", err = "", settled = false, timedOut = false;
    const done = (code: number | null) => { if (!settled) { settled = true; clearTimeout(t); resolve({ code, stdout: out, stderr: err, timedOut }); } };
    let child: ReturnType<typeof spawn>;
    try { child = spawn(file, args, { shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], cwd: tmpdir() }); } catch { resolve({ code: null, stdout: "", stderr: "spawn failed" }); return; }
    const t = setTimeout(() => { timedOut = true; try { child.kill("SIGKILL"); } catch {} done(null); }, o.timeoutMs);
    child.stdout!.on("data", (d) => { if (out.length < 2_000_000) out += d; });
    child.stderr!.on("data", (d) => { if (err.length < 20_000) err += d; });
    child.on("error", () => done(null));
    child.on("close", (c) => done(c));
    child.stdin!.on("error", () => {});
    child.stdin!.end(o.input ?? "");
  });

// ---- Python ddgs backend ---------------------------------------------------

// Both snippets read their parameters as JSON from stdin: the query is DATA, never interpolated into code.
// sys.path is scrubbed so a planted ddgs.py in the working directory cannot be imported.
const PROBE = `import sys\nsys.path[:] = [p for p in sys.path if p not in ("", ".")]\nimport ddgs\nfrom importlib.metadata import version\nprint("ddgs-ok " + version("ddgs"))`;
const SNIPPET = `import sys, json
sys.path[:] = [p for p in sys.path if p not in ("", ".")]
from ddgs import DDGS
a = json.loads(sys.stdin.read())
d = DDGS(timeout=10)
f = d.news if a["kind"] == "news" else d.text
r = f(a["query"], region=a["region"], safesearch="moderate", timelimit=a.get("time"), max_results=a["max"])
sys.stdout.write(json.dumps(r))`;

type Runner = { kind: "python"; file: string; prefix: string[] } | { kind: "cli"; file: string };
export interface DdgsInfo { runner: Runner; version: string }

export function pythonCandidates(env: NodeJS.ProcessEnv, platform = process.platform): Array<{ file: string; prefix: string[] }> {
  const forced = env.COATCARD_DDGS_PYTHON?.trim();
  const c: Array<{ file: string; prefix: string[] }> = [];
  if (forced && !/[\r\n\0]/.test(forced)) c.push({ file: forced, prefix: [] });
  if (platform === "win32") c.push({ file: "py", prefix: ["-3"] }, { file: "python", prefix: [] }, { file: "python3", prefix: [] });
  else c.push({ file: "python3", prefix: [] }, { file: "python", prefix: [] });
  return c;
}

export async function detectDdgs(exec: ExecFn, env: NodeJS.ProcessEnv = process.env, platform = process.platform): Promise<DdgsInfo | undefined> {
  for (const c of pythonCandidates(env, platform)) {
    const r = await exec(c.file, [...c.prefix, "-E", "-c", PROBE], { timeoutMs: 8000 });
    const m = r.code === 0 ? /^ddgs-ok (\S+)/m.exec(r.stdout) : null;
    if (m) return { runner: { kind: "python", file: c.file, prefix: c.prefix }, version: m[1]! };
  }
  const r = await exec("ddgs", ["--version"], { timeoutMs: 8000 });
  if (r.code === 0 && /\d/.test(r.stdout)) return { runner: { kind: "cli", file: "ddgs" }, version: r.stdout.trim().split(/\s+/).pop()! };
  return undefined;
}

const REGION = /^[a-z]{2}-[a-z]{2}$/i;
export function sanitizeQuery(q: string): string {
  const s = q.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!s) throw new WebError("The search query is empty.");
  if (s.length > SEARCH_LIMITS.maxQueryChars) throw new WebError(`Search queries are limited to ${SEARCH_LIMITS.maxQueryChars} characters after whitespace normalization. Shorten the query and try again.`);
  return s;
}

const httpUrl = (u: unknown): string | undefined => { try { const x = new URL(String(u)); return x.protocol === "http:" || x.protocol === "https:" ? x.toString() : undefined; } catch { return undefined; } };
const str = (v: unknown, max = 600) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

export function mapDdgsRows(rows: unknown, kind: "text" | "news"): RawResult[] {
  if (!Array.isArray(rows)) return [];
  const out: RawResult[] = [];
  for (const r of rows) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    const url = httpUrl(o.href ?? o.url);
    const title = str(o.title, 200);
    if (!url || !title) continue;
    out.push({ title, url, snippet: str(o.body), ...(kind === "news" ? { date: str(o.date, 40) || undefined, source: str(o.source, 80) || undefined } : {}) });
  }
  return out;
}

export async function ddgsSearch(info: DdgsInfo, p: SearchParams, exec: ExecFn): Promise<RawResult[]> {
  const region = p.region && REGION.test(p.region) ? p.region.toLowerCase() : "us-en";
  let r: ExecResult;
  if (info.runner.kind === "python") {
    const input = JSON.stringify({ query: p.query, kind: p.kind, region, time: p.time ?? null, max: p.max });
    r = await exec(info.runner.file, [...info.runner.prefix, "-E", "-c", SNIPPET], { input, timeoutMs: SEARCH_LIMITS.timeoutMs });
    if (r.timedOut) throw new WebError("The search timed out.", true);
    if (r.code !== 0) throw new WebError(/ratelimit|202|403|429/i.test(r.stderr) ? "The search engine is rate-limiting requests." : "The ddgs search failed.", true);
    let rows: unknown;
    try { rows = JSON.parse(r.stdout); } catch { throw new WebError("The ddgs search returned unreadable output.", true); }
    return mapDdgsRows(rows, p.kind);
  }
  // CLI fallback (ddgs on PATH, e.g. pipx): the CLI only writes JSON to a file (-o), so use a private temp dir.
  const dir = await mkdtemp(join(tmpdir(), "coatcard-ddgs-"));
  try {
    const file = join(dir, "out.json");
    const args = [p.kind, `--query=${p.query}`, "-r", region, "-m", String(p.max), ...(p.time ? ["-t", p.time] : []), "-o", file, "-nc"];
    r = await exec(info.runner.file, args, { timeoutMs: SEARCH_LIMITS.timeoutMs });
    if (r.timedOut) throw new WebError("The search timed out.", true);
    if (r.code !== 0) throw new WebError("The ddgs search failed.", true);
    return mapDdgsRows(JSON.parse(await readFile(file, "utf8")), p.kind);
  } catch (e) {
    if (e instanceof WebError) throw e;
    throw new WebError("The ddgs search returned unreadable output.", true);
  } finally { await rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

// ---- Native DuckDuckGo HTML backend ---------------------------------------

export interface NativeDeps { hop?: HopFn; resolve?: Resolver; sleep?: (ms: number) => Promise<void>; random?: () => number }
const DDG_URL = "https://html.duckduckgo.com/html/";
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";

export async function nativeSearch(p: SearchParams, d: NativeDeps = {}): Promise<RawResult[]> {
  const hop = d.hop ?? pinnedHop;
  const sleep = d.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const rnd = d.random ?? Math.random;
  const target = await validateUrl(DDG_URL, d.resolve ?? defaultResolver);
  const form = new URLSearchParams({ q: p.query, b: "" });
  form.set("kl", p.region && REGION.test(p.region) ? p.region.toLowerCase() : "wt-wt");
  const time = p.time ?? (p.kind === "news" ? "w" : undefined); // DDG HTML has no news vertical: recent text results instead
  if (time) form.set("df", time);
  for (let attempt = 0; ; attempt++) {
    const res = await hop(target, {
      method: "POST", body: form.toString(), timeoutMs: SEARCH_LIMITS.timeoutMs, maxBytes: 1_500_000,
      headers: { "user-agent": BROWSER_UA, "content-type": "application/x-www-form-urlencoded", accept: "text/html", "accept-language": "en-US,en;q=0.8", referer: "https://html.duckduckgo.com/" },
    });
    const html = res.body.toString("utf8");
    const results = res.status === 200 ? parseDdgHtml(html, p.max) : [];
    if (results.length) return results;
    const blocked = res.status === 202 || res.status === 429 || res.status === 403 || isDdgBlocked(html);
    if (blocked) {
      if (attempt === 0) { await sleep(1500 + Math.floor(rnd() * 1500)); continue; }
      throw new WebError("DuckDuckGo is rate-limiting searches right now (anti-bot check). Try again in a minute.", true);
    }
    if (res.status >= 500) throw new WebError("DuckDuckGo had a server error.", true);
    if (res.status === 200) return []; // genuine "no results"
    throw new WebError(`DuckDuckGo returned HTTP ${res.status}.`, true);
  }
}

// ---- Provider chain, cache, rate limit ------------------------------------

export interface SearchDeps extends NativeDeps {
  exec?: ExecFn;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

export class SearchEngine {
  private cache = new Map<string, { at: number; value: SearchOutcome }>();
  private detected?: Promise<DdgsInfo | undefined>;
  private lastCall = -Infinity;
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private deps: SearchDeps = {}) {}

  private now() { return (this.deps.now ?? Date.now)(); }
  private get exec() { return this.deps.exec ?? defaultExec; }
  private get env() { return this.deps.env ?? process.env; }

  /** Detect once per process (result, including "not installed", is cached). */
  ddgs(): Promise<DdgsInfo | undefined> { return (this.detected ??= detectDdgs(this.exec, this.env).catch(() => undefined)); }

  static key(p: SearchParams) { return [p.kind, p.region ?? "", p.time ?? "", p.max, p.query.toLowerCase().replace(/\s+/g, " ").trim()].join("|"); }

  /** Serialises network calls and keeps >= minGapMs between them. */
  private async throttle(): Promise<void> {
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const prev = this.chain;
    let release!: () => void;
    this.chain = new Promise<void>((r) => (release = r));
    await prev;
    try {
      const wait = this.lastCall + SEARCH_LIMITS.minGapMs - this.now();
      if (wait > 0) await sleep(wait);
      this.lastCall = this.now();
    } finally { release(); }
  }

  async search(raw: SearchParams): Promise<SearchOutcome & { cached?: boolean }> {
    const p: SearchParams = { ...raw, query: sanitizeQuery(raw.query) };
    const key = SearchEngine.key(p);
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < SEARCH_LIMITS.cacheMs) return { ...hit.value, cached: true };
    const pref = (this.env.COATCARD_WEB_BACKEND ?? "auto").toLowerCase();
    const errors: WebError[] = [];
    let outcome: SearchOutcome | undefined;
    if (pref !== "native") {
      const info = await this.ddgs();
      if (info) {
        try {
          await this.throttle();
          const results = await ddgsSearch(info, p, this.exec);
          if (results.length) outcome = { backend: "ddgs", results };
        } catch (e) { errors.push(e instanceof WebError ? e : new WebError("The ddgs search failed.", true)); }
      } else if (pref === "ddgs") errors.push(new WebError("The Python ddgs package is not installed (pip install -U ddgs)."));
    }
    if (!outcome && pref !== "ddgs") {
      try {
        await this.throttle();
        const results = await nativeSearch(p, this.deps);
        outcome = { backend: "native", results, note: p.kind === "news" ? "Native backend: showing recent web results (no dedicated news vertical)." : undefined };
      } catch (e) { errors.push(e instanceof WebError ? e : new WebError("The search failed.", true)); }
    }
    if (!outcome) throw errors[errors.length - 1] ?? new WebError("Search is unavailable right now.", true);
    outcome.results = dedupe(outcome.results).slice(0, p.max);
    if (outcome.results.length) {
      if (this.cache.size >= SEARCH_LIMITS.cacheMax) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(key, { at: this.now(), value: outcome });
    }
    return outcome;
  }
}

function dedupe(rs: RawResult[]): RawResult[] {
  const seen = new Set<string>();
  return rs.filter((r) => { const k = resultUrlKey(r.url); if (seen.has(k)) return false; seen.add(k); return true; });
}
