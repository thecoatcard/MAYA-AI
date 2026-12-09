/**
 * Lazy KaTeX: the library, its stylesheet (fonts are bundled by Vite and served from 'self') and the mhchem
 * extension load in one dynamic import, only when a message actually contains math.
 */
type KatexApi = { renderToString(tex: string, options?: Record<string, unknown>): string };

let api: KatexApi | null = null;
let loading: Promise<KatexApi> | null = null;

export function katexReady(): boolean { return api !== null; }

export function loadKatex(): Promise<KatexApi> {
  loading ??= (async () => {
    const [k] = await Promise.all([import("katex"), import("katex/dist/katex.min.css")]);
    await import("katex/contrib/mhchem"); // registers \ce and \pu on the shared katex instance
    api = (k.default ?? k) as unknown as KatexApi;
    return api;
  })().catch((e) => { loading = null; throw e; });
  return loading;
}

export type MathResult = { ok: true; html: string } | { ok: false; error: string };

const MAX_CACHE = 400;
const cache = new Map<string, MathResult>();

/** Hard limits so a hostile or runaway expression cannot hang or flood the UI. */
const OPTIONS = { throwOnError: true, trust: false, strict: "ignore", maxExpand: 1000, maxSize: 40, minRuleThickness: 0.04, output: "htmlAndMathml" } as const;

/** Synchronous render once KaTeX has loaded (memoized by source). Never throws. null while KaTeX is not loaded. */
export function renderMath(tex: string, display: boolean): MathResult | null {
  if (!api) return null;
  const key = (display ? "D" : "I") + tex;
  const hit = cache.get(key);
  if (hit) return hit;
  let res: MathResult;
  if (tex.length > 6000) res = { ok: false, error: "Expression too long" };
  else {
    try { res = { ok: true, html: api.renderToString(tex, { ...OPTIONS, displayMode: display }) }; }
    catch (e) { res = { ok: false, error: e instanceof Error ? e.message.replace(/^KaTeX parse error:\s*/, "") : "Invalid LaTeX" }; }
  }
  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value as string);
  cache.set(key, res);
  return res;
}

/** Test hook. */
export function _clearMathCache() { cache.clear(); }
