import { htmlToReadable, decodeEntities } from "./html.js";
import { WebError, defaultResolver, pinnedHop, validateUrl, type HopFn, type HopResult, type Resolver, type SafeTarget } from "./ssrf.js";

export const FETCH_LIMITS = { maxBytes: 2 * 1024 * 1024, timeoutMs: 15_000, maxRedirects: 5, defaultChars: 12_000, maxChars: 40_000 };

export interface NetDeps { resolve?: Resolver; hop?: HopFn }

const UA = "Mozilla/5.0 (compatible; Coatcard/1.0)";
const TEXTUAL = /^(text\/(html|plain|markdown|xml|csv|tab-separated-values|x-markdown)|application\/(xhtml\+xml|xml|json|ld\+json|rss\+xml|atom\+xml|x-ndjson)|application\/[\w.+-]+\+(json|xml))\b/i;

/**
 * GET with manual redirects: EVERY hop is re-validated (scheme, port, credentials, DNS -> public IP) and the connection is pinned to the validated IP.
 * Whole-request deadline is shared across hops.
 */
export async function safeGet(rawUrl: string, deps: NetDeps = {}, o: { timeoutMs?: number; maxBytes?: number; headers?: Record<string, string> } = {}): Promise<{ res: HopResult; url: URL }> {
  const resolve = deps.resolve ?? defaultResolver;
  const hop = deps.hop ?? pinnedHop;
  const deadline = Date.now() + (o.timeoutMs ?? FETCH_LIMITS.timeoutMs);
  let target: SafeTarget = await validateUrl(rawUrl, resolve);
  for (let n = 0; ; n++) {
    const left = deadline - Date.now();
    if (left <= 0) throw new WebError("The request timed out.", true);
    const res = await hop(target, { timeoutMs: left, maxBytes: o.maxBytes ?? FETCH_LIMITS.maxBytes, headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5", "accept-language": "en-US,en;q=0.8", ...o.headers } });
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      if (n >= FETCH_LIMITS.maxRedirects) throw new WebError("Too many redirects.");
      let next: string;
      try { next = new URL(res.headers.location, target.url).toString(); } catch { throw new WebError("The site sent an invalid redirect."); }
      target = await validateUrl(next, resolve); // re-validate: a redirect to a private address is refused
      continue;
    }
    return { res, url: target.url };
  }
}

function decode(body: Buffer, contentType: string): string {
  let cs = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1];
  if (!cs) cs = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(body.subarray(0, 2048).toString("latin1"))?.[1];
  try { return new TextDecoder(cs ?? "utf-8", { fatal: false }).decode(body); } catch { return new TextDecoder("utf-8").decode(body); }
}

export interface FetchedPage { url: string; status: number; contentType: string; title: string; text: string; downloadTruncated: boolean }

export async function fetchPage(rawUrl: string, deps: NetDeps = {}): Promise<FetchedPage> {
  const { res, url } = await safeGet(rawUrl, deps);
  if (res.status === 404 || res.status === 410) throw new WebError("The page was not found (404).");
  if (res.status === 401 || res.status === 403) throw new WebError(`The site refused access (${res.status}); it may block automated readers.`);
  if (res.status === 429) throw new WebError("The site is rate-limiting requests (429); try again later.", true);
  if (res.status >= 500) throw new WebError(`The site had a server error (${res.status}).`, true);
  if (res.status >= 400 || res.status < 200) throw new WebError(`The site returned HTTP ${res.status}.`);
  const ct = (res.headers["content-type"] ?? "").trim();
  const sniffText = !ct && !res.body.subarray(0, 1024).includes(0);
  if (!sniffText && !TEXTUAL.test(ct)) throw new WebError(`Unsupported content type${ct ? ` (${ct.split(";")[0]})` : ""}: only HTML, text, JSON and XML pages can be read, not binaries or PDFs.`);
  const raw = decode(res.body, ct);
  const isHtml = /html/i.test(ct) || (sniffText && /^\s*(<!doctype html|<html)/i.test(raw));
  if (isHtml) {
    const r = htmlToReadable(raw, url.toString());
    return { url: url.toString(), status: res.status, contentType: ct, title: r.title, text: r.text || r.description, downloadTruncated: res.truncated };
  }
  return { url: url.toString(), status: res.status, contentType: ct, title: "", text: /xml/i.test(ct) ? decodeEntities(raw.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim() : raw.trim(), downloadTruncated: res.truncated };
}
