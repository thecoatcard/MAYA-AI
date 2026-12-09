import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";

/** Friendly, short, already-safe error (never carries raw upstream text). */
export class WebError extends Error {
  constructor(message: string, readonly retryable = false) { super(message); this.name = "WebError"; }
}

const ALLOWED_PORTS = new Set([80, 443, 8080, 8443]);

// ---- IP classification -----------------------------------------------------

function v4Bytes(s: string): number[] | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return undefined;
  const b = m.slice(1).map(Number);
  return b.every((n) => n <= 255) ? b : undefined;
}

function v6Bytes(input: string): number[] | undefined {
  let s = input.toLowerCase().split("%")[0]!;
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  if (isIP(s) !== 6) return undefined;
  const dq = /(\d+\.\d+\.\d+\.\d+)$/.exec(s); // embedded dotted quad -> two hex groups
  if (dq) {
    const b = v4Bytes(dq[1]!);
    if (!b) return undefined;
    s = s.slice(0, s.length - dq[1]!.length) + (((b[0]! << 8) | b[1]!).toString(16)) + ":" + (((b[2]! << 8) | b[3]!).toString(16));
  }
  const halves = s.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return undefined;
  const groups = [...head, ...Array(fill).fill("0"), ...tail].map((g) => parseInt(g || "0", 16));
  if (groups.length !== 8 || groups.some((g) => Number.isNaN(g) || g < 0 || g > 0xffff)) return undefined;
  return groups.flatMap((g) => [g >> 8, g & 255]);
}

function blockedV4(b: number[]): boolean {
  const [a, c, d] = b as [number, number, number, number];
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && c >= 64 && c <= 127) || // CGNAT
    (a === 169 && c === 254) || // link-local + cloud metadata
    (a === 172 && c >= 16 && c <= 31) ||
    (a === 192 && c === 0) || // 192.0.0/24 + TEST-NET-1
    (a === 192 && c === 168) ||
    (a === 192 && c === 88 && d === 99) ||
    (a === 198 && (c === 18 || c === 19)) ||
    (a === 198 && c === 51 && d === 100) ||
    (a === 203 && c === 0 && d === 113)
  );
}

/** True when the literal IP is loopback/private/link-local/metadata/multicast/reserved (any IPv4 embedding in IPv6 included). Unparseable input is blocked. */
export function isBlockedIp(ip: string): boolean {
  const b4 = v4Bytes(ip);
  if (b4) return blockedV4(b4);
  const b = v6Bytes(ip);
  if (!b) return true;
  const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  if (zero(0, 15) && (b[15] === 0 || b[15] === 1)) return true; // :: and ::1
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) return blockedV4(b.slice(12)); // ::ffff:a.b.c.d
  if (zero(0, 12)) return true; // ::a.b.c.d
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zero(4, 12)) return blockedV4(b.slice(12)); // NAT64
  if (b[0] === 0x20 && b[1] === 0x02) return blockedV4(b.slice(2, 6)); // 6to4
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0 && b[3] === 0) return true; // Teredo
  if ((b[0]! & 0xfe) === 0xfc) return true; // fc00::/7
  if (b[0] === 0xfe && (b[1]! & 0xc0) >= 0x80) return true; // fe80::/10, fec0::/10
  if (b[0] === 0xff) return true; // multicast
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true; // documentation
  return false;
}

const BLOCKED_HOST = /(^|\.)(localhost|local|internal|localdomain|home|lan|corp|intranet|onion)$/i;

// ---- URL validation --------------------------------------------------------

export type Resolver = (host: string) => Promise<Array<{ address: string; family: number }>>;
export const defaultResolver: Resolver = async (host) => (await dnsLookup(host, { all: true, verbatim: true })).map((r) => ({ address: r.address, family: r.family }));

export interface SafeTarget { url: URL; address: string; family: 4 | 6 }

/** Parse and vet a URL, resolve DNS and return the validated IP to connect to. Throws WebError. */
export async function validateUrl(raw: string, resolve: Resolver = defaultResolver): Promise<SafeTarget> {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new WebError("That is not a valid URL."); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new WebError("Only http and https URLs can be fetched.");
  if (url.username || url.password) throw new WebError("URLs with embedded credentials are not allowed.");
  if (url.port && !ALLOWED_PORTS.has(Number(url.port))) throw new WebError("That port is not allowed (only 80, 443, 8080, 8443).");
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host) throw new WebError("That is not a valid URL.");
  if (BLOCKED_HOST.test(host)) throw new WebError("That address is private or local and cannot be fetched.");
  if (isIP(host)) { // WHATWG URL already normalised decimal/hex/octal forms to dotted quads
    if (isBlockedIp(host)) throw new WebError("That address is private or local and cannot be fetched.");
    return { url, address: host, family: isIP(host) === 6 ? 6 : 4 };
  }
  let addrs: Array<{ address: string; family: number }>;
  try { addrs = await resolve(host); } catch { throw new WebError("Could not resolve that host.", true); }
  if (!addrs.length) throw new WebError("Could not resolve that host.", true);
  // Refuse if ANY answer is private: a mixed answer is a rebinding signature.
  if (addrs.some((a) => isBlockedIp(a.address))) throw new WebError("That host resolves to a private or local address and cannot be fetched.");
  const first = addrs[0]!;
  return { url, address: first.address, family: isIP(first.address) === 6 ? 6 : 4 };
}

// ---- Pinned single-hop request --------------------------------------------

export interface HopOptions { headers?: Record<string, string>; method?: "GET" | "POST"; body?: string; timeoutMs: number; maxBytes: number }
export interface HopResult { status: number; headers: Record<string, string>; body: Buffer; truncated: boolean }
/** One HTTP request to an already-validated address (no redirects followed). Injectable for tests. */
export type HopFn = (target: SafeTarget, o: HopOptions) => Promise<HopResult>;

const flat = (h: http.IncomingHttpHeaders): Record<string, string> => {
  const o: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) if (v != null) o[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
  return o;
};

/** Connects to the validated IP (custom lookup) while keeping Host/SNI of the original name: defeats DNS rebinding. */
export const pinnedHop: HopFn = (target, o) =>
  new Promise<HopResult>((resolve, reject) => {
    const { url, address, family } = target;
    const mod = url.protocol === "https:" ? https : http;
    const bare = url.hostname.replace(/^\[|\]$/g, "");
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (fn: () => void) => { if (!done) { done = true; if (timer) clearTimeout(timer); fn(); } };
    const headers: Record<string, string> = { "accept-encoding": "gzip, deflate, br", ...o.headers };
    if (o.body != null) headers["content-length"] = String(Buffer.byteLength(o.body));
    const req = mod.request({
      protocol: url.protocol, hostname: bare, port: url.port || undefined, path: url.pathname + url.search,
      method: o.method ?? "GET", headers, servername: isIP(bare) ? undefined : bare,
      lookup: ((_h: string, opts: any, cb: any) => (opts?.all ? cb(null, [{ address, family }]) : cb(null, address, family))) as any,
    }, (res) => {
      const enc = String(res.headers["content-encoding"] ?? "").toLowerCase();
      let stream: NodeJS.ReadableStream = res;
      if (enc === "gzip" || enc === "x-gzip") stream = res.pipe(zlib.createGunzip());
      else if (enc === "deflate") stream = res.pipe(zlib.createInflate());
      else if (enc === "br") stream = res.pipe(zlib.createBrotliDecompress());
      const chunks: Buffer[] = []; let n = 0; let truncated = false;
      const result = () => ({ status: res.statusCode ?? 0, headers: flat(res.headers), body: Buffer.concat(chunks), truncated });
      stream.on("data", (c: Buffer) => {
        if (truncated) return;
        n += c.length;
        if (n > o.maxBytes) { chunks.push(c.subarray(0, c.length - (n - o.maxBytes))); truncated = true; req.destroy(); finish(() => resolve(result())); return; }
        chunks.push(c);
      });
      stream.on("end", () => finish(() => resolve(result())));
      stream.on("error", () => finish(() => reject(new WebError("The page could not be read (bad encoding)."))));
      res.on("error", () => finish(() => (truncated ? resolve(result()) : reject(new WebError("The connection dropped.", true)))));
    });
    timer = setTimeout(() => { req.destroy(); finish(() => reject(new WebError("The request timed out.", true))); }, o.timeoutMs);
    req.on("error", () => finish(() => reject(new WebError("Could not connect to that site.", true))));
    if (o.body != null) req.write(o.body);
    req.end();
  });
