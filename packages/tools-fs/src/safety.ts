import { lstat } from "node:fs/promises";
import { realpath as realpathCb } from "node:fs";
import { promisify } from "node:util";
const realpathNative = promisify(realpathCb.native);
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** True for workspace paths likely to contain credentials or private material. */
export function isSensitivePath(path: string): boolean {
  const parts = path.replace(/\\/g, "/").replace(/\/{2,}/g, "/").toLowerCase().split("/").filter(Boolean);
  const name = parts.at(-1) ?? "";
  if (parts.includes(".ssh") && parts.indexOf(".ssh") < parts.length - 1 && !name.endsWith(".pub")) return true;
  if (parts.slice(-2).join("/") === ".aws/credentials") return true;
  if ([".npmrc", ".pypirc", ".netrc", "credentials", ".git-credentials"].includes(name)) return true;
  if (/^\.env(?:\..*)?$/.test(name) && ![".env.example", ".env.sample", ".env.template"].includes(name)) return true;
  if (/\.(?:pem|key|p12|pfx|kdbx)$/.test(name) || (/^id_(?:rsa|ed25519)/.test(name) && !name.endsWith(".pub"))) return true;
  return /^secrets\..+/.test(name);
}

/** True when `rel` (result of path.relative) stays inside its base. Note: "..foo" is a legal child name. */
export function isInsideRel(rel: string): boolean {
  if (rel === "") return true;
  if (isAbsolute(rel)) return false; // different drive / UNC share
  return rel !== ".." && !rel.startsWith(".." + sep) && !rel.startsWith("../");
}

/** Lexical guard only (no filesystem access). */
export function insideLexical(cwd: string, p: string): string {
  if (p.includes("\0")) throw new Error("Invalid path");
  const abs = resolve(cwd, p);
  if (!isInsideRel(relative(cwd, abs))) throw new Error(`Path escapes working directory: ${p}`);
  // NTFS alternate data streams ("file.txt:stream") and the like.
  const rel = relative(cwd, abs);
  if (rel.includes(":")) throw new Error(`Invalid path (':' not allowed): ${p}`);
  return abs;
}

/**
 * Resolve a path and refuse anything outside the working directory, following symlinks/junctions:
 * the deepest existing ancestor is realpath'd and must stay inside the real cwd. Dangling links are refused.
 * Returns the real (symlink-free) path to operate on.
 */
export async function resolveInside(cwd: string, p: string): Promise<string> {
  const abs = insideLexical(cwd, p);
  const realCwd = await realpathNative(cwd);
  let cur = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = await realpathNative(cur);
      const full = tail.length ? join(real, ...tail.reverse()) : real;
      if (!isInsideRel(relative(realCwd, full))) throw new Error(`Path escapes working directory: ${p}`);
      return full;
    } catch (e: any) {
      if (e?.message?.startsWith("Path escapes")) throw e;
      if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") throw e;
      // realpath failed: either truly absent, or a dangling link we must not write through.
      let exists = true;
      try { await lstat(cur); } catch { exists = false; }
      if (exists) throw new Error(`Refusing dangling link: ${p}`);
      const parent = dirname(cur);
      if (parent === cur) throw new Error(`Path escapes working directory: ${p}`);
      tail.push(cur.slice(parent.length).replace(/^[\\/]+/, ""));
      cur = parent;
    }
  }
}

// ---- secrets ----
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE)/i;
const SECRET_PREFIX = /^(GEMINI_|GOOGLE_API|GITHUB_|GH_|NOTION_|GMAIL_|ANTHROPIC_|OPENAI_|AWS_|AZURE_|NPM_)/i;

export function isSecretEnvName(name: string): boolean {
  return SECRET_NAME.test(name) || SECRET_PREFIX.test(name);
}

/** Copy of env with credentials removed (child processes spawned by the model must not inherit them). */
export function scrubEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (!isSecretEnvName(k)) out[k] = v;
  return out;
}

const TOKEN_PATTERNS: RegExp[] = [
  /AIza[0-9A-Za-z_-]{20,}/g,
  /\bAQ\.[0-9A-Za-z_-]{20,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{20,}/g,
  /\bgithub_pat_[0-9A-Za-z_]{20,}/g,
  /\bntn_[0-9A-Za-z]{20,}/g,
  /\bsecret_[0-9A-Za-z]{30,}/g,
  /\bsk-[0-9A-Za-z_-]{20,}/g,
  /\bBearer\s+[0-9A-Za-z._~+/=-]{20,}/g,
];

/** Mask known token shapes and the literal values of secret-looking env vars. */
export function redactSecrets(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let s = text;
  for (const re of TOKEN_PATTERNS) s = s.replace(re, "[redacted]");
  for (const [k, v] of Object.entries(env)) {
    if (!v || !isSecretEnvName(k)) continue;
    // Values may be comma lists (GEMINI_API_KEYS) or spaced app passwords: mask each piece and the whole.
    const pieces = new Set([v, ...v.split(/[,\s]+/)]);
    for (const piece of pieces) {
      if (piece.length < 8) continue;
      s = s.split(piece).join("[redacted]");
      const esc = JSON.stringify(piece).slice(1, -1);
      if (esc !== piece) s = s.split(esc).join("[redacted]");
    }
  }
  return s;
}

// ---- streaming redaction ----

/** Collect [start,end) spans of every secret match in `text` (token shapes and secret env values). */
function secretSpans(text: string, pieces: string[]): [number, number][] {
  const spans: [number, number][] = [];
  for (const re of TOKEN_PATTERNS) {
    const r = new RegExp(re.source, re.flags);
    for (let m = r.exec(text); m; m = r.exec(text)) {
      spans.push([m.index, m.index + m[0].length]);
      if (m[0].length === 0) r.lastIndex++;
    }
  }
  for (const p of pieces) {
    for (let i = text.indexOf(p); i >= 0; i = text.indexOf(p, i + p.length)) spans.push([i, i + p.length]);
  }
  return spans;
}

function secretPieces(env: NodeJS.ProcessEnv): string[] {
  const out = new Set<string>();
  for (const [k, v] of Object.entries(env)) {
    if (!v || !isSecretEnvName(k)) continue;
    for (const piece of new Set([v, ...v.split(/[,\s]+/)])) {
      if (piece.length < 8) continue;
      out.add(piece);
      const esc = JSON.stringify(piece).slice(1, -1);
      if (esc !== piece) out.add(esc);
    }
  }
  return [...out];
}

export interface StreamRedactor {
  /** Feed text; returns the part that is safe to emit now (a trailing partial word is held back). */
  push(text: string): string;
  /** End of stream: redact and return whatever is still held. */
  flush(): string;
}

/**
 * Redact secrets in a chunked stream. A token split across chunk boundaries is never emitted partially:
 * the trailing partial word (and any match straddling the cut) is held until more text arrives or flush().
 */
export function createStreamRedactor(env: NodeJS.ProcessEnv = process.env): StreamRedactor {
  const pieces = secretPieces(env);
  const spaced = pieces.filter((p) => /\s/.test(p));
  const MAX_HOLD = 64 * 1024;
  let buf = "";
  return {
    push(text) {
      buf += text;
      let cut = Math.max(buf.lastIndexOf("\n"), buf.lastIndexOf(" "), buf.lastIndexOf("\t")) + 1;
      if (buf.length - cut > MAX_HOLD) cut = buf.length;
      // Hold a trailing "Bearer <token>" and prefixes of secrets that contain whitespace.
      const bm = /Bearer\s*\S*$/i.exec(buf);
      if (bm && bm.index < cut) cut = bm.index;
      for (const sp of spaced) {
        for (let k = Math.min(sp.length - 1, buf.length); k > 0; k--) {
          if (buf.endsWith(sp.slice(0, k))) { if (buf.length - k < cut) cut = buf.length - k; break; }
        }
      }
      if (cut <= 0) return "";
      // Never cut through a match.
      for (let moved = true; moved;) {
        moved = false;
        for (const [s, e] of secretSpans(buf, pieces)) if (s < cut && cut < e) { cut = s; moved = true; }
      }
      if (cut <= 0) return "";
      const out = redactSecrets(buf.slice(0, cut), env);
      buf = buf.slice(cut);
      return out;
    },
    flush() { const out = redactSecrets(buf, env); buf = ""; return out; },
  };
}
