import { describe, expect, it, vi } from "vitest";
import { SearchEngine, detectDdgs, ddgsSearch, nativeSearch, pythonCandidates, sanitizeQuery, type ExecFn, type ExecResult } from "./search.js";
import type { HopFn } from "./ssrf.js";

const OK = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: "" });
const FAIL: ExecResult = { code: 1, stdout: "", stderr: "No module named ddgs" };
const rows = JSON.stringify([{ title: "T1", href: "https://a.com/1", body: "b1" }, { title: "T2", href: "javascript:alert(1)", body: "bad" }, { title: "T3", href: "https://c.com/3", body: "b3" }]);

/** exec fake: probe succeeds only for python candidates, then answers the search snippet. */
function fakeExec(opts: { installed?: boolean; out?: string; calls?: Array<{ file: string; args: string[]; input?: string }> } = {}): ExecFn {
  return async (file, args, o) => {
    opts.calls?.push({ file, args, input: o.input });
    if (args.some((a) => a.includes("ddgs-ok"))) return opts.installed === false ? FAIL : OK("ddgs-ok 9.1.0\n");
    if (file === "ddgs") return FAIL;
    return OK(opts.out ?? rows);
  };
}
const ddgHtml = (n: number) => `<html>${Array.from({ length: n }, (_, i) => `<div class="result results_links"><a class="result__a" href="https://site${i}.com/">Site ${i}</a><a class="result__snippet">snip ${i}</a></div>`).join("")}</html>`;
const hopOf = (status: number, html: string): HopFn => async () => ({ status, headers: {}, body: Buffer.from(html), truncated: false });
const pub = async () => [{ address: "52.1.1.1", family: 4 }];
const noSleep = async () => {};

describe("ddgs backend", () => {
  it("detects once and caches (including negative)", async () => {
    const calls: any[] = [];
    const e = new SearchEngine({ exec: fakeExec({ calls }), resolve: pub, hop: hopOf(200, ddgHtml(1)), sleep: noSleep, env: {} });
    await e.search({ query: "a", max: 3, kind: "text" });
    await e.search({ query: "b", max: 3, kind: "text" });
    expect(calls.filter((c) => c.args.some((a: string) => a.includes("ddgs-ok")))).toHaveLength(1);
    const calls2: any[] = [];
    const n = new SearchEngine({ exec: fakeExec({ installed: false, calls: calls2 }), resolve: pub, hop: hopOf(200, ddgHtml(1)), sleep: noSleep, env: {} });
    await n.search({ query: "a", max: 3, kind: "text" });
    await n.search({ query: "b", max: 3, kind: "text" });
    expect(calls2.filter((c) => c.args.some((a: string) => a.includes("ddgs-ok")))).toHaveLength(pythonCandidates({}).length); // probed each candidate once, then cached
  });
  it("hostile query stays inert: JSON via stdin, argv contains only constant code", async () => {
    const calls: any[] = [];
    const exec = fakeExec({ calls });
    const info = (await detectDdgs(exec, {}))!;
    const nasty = `"; rm -rf / #\n' ); import os; os.system("calc") \`$(whoami)\` --help`;
    await ddgsSearch(info, { query: nasty, max: 5, kind: "text" }, exec);
    const call = calls.at(-1);
    expect(call.args.join(" ")).not.toContain("rm -rf");
    expect(call.args.join(" ")).not.toContain("whoami");
    expect(JSON.parse(call.input)).toMatchObject({ query: nasty, kind: "text", region: "us-en", max: 5 });
    expect(call.args).toContain("-c");
  });
  it("invalid region/time are ignored or validated", async () => {
    const calls: any[] = [];
    const exec = fakeExec({ calls });
    const info = (await detectDdgs(exec, {}))!;
    await ddgsSearch(info, { query: "x", max: 3, kind: "news", region: "../../etc", time: "w" }, exec);
    expect(JSON.parse(calls.at(-1).input)).toMatchObject({ region: "us-en", time: "w", kind: "news" });
  });
  it("maps rows, drops non-http URLs, keeps news date/source", async () => {
    const exec = fakeExec({ out: JSON.stringify([{ title: "N", url: "https://n.com/", body: "x", date: "2026-11-01", source: "NewsCo" }]) });
    const info = (await detectDdgs(exec, {}))!;
    expect(await ddgsSearch(info, { query: "x", max: 3, kind: "news" }, exec)).toEqual([{ title: "N", url: "https://n.com/", snippet: "x", date: "2026-11-01", source: "NewsCo" }]);
    const t = await ddgsSearch(info, { query: "x", max: 3, kind: "text" }, fakeExec({ out: rows }));
    expect(t.map((r) => r.url)).toEqual(["https://a.com/1", "https://c.com/3"]);
  });
  it("falls back to the ddgs CLI when no python module (argv only, no shell)", async () => {
    const seen: string[][] = [];
    const exec: ExecFn = async (file, args) => { seen.push([file, ...args]); return file === "ddgs" && args[0] === "--version" ? OK("ddgs 9.0.0") : FAIL; };
    const info = await detectDdgs(exec, {}, "linux");
    expect(info?.runner).toEqual({ kind: "cli", file: "ddgs" });
  });
  it("python candidates: py launcher on Windows, env override first", () => {
    expect(pythonCandidates({}, "win32")[0]).toEqual({ file: "py", prefix: ["-3"] });
    expect(pythonCandidates({ COATCARD_DDGS_PYTHON: "C:\\py\\python.exe" }, "linux")[0]!.file).toBe("C:\\py\\python.exe");
  });
});

describe("native backend", () => {
  it("POSTs the form with query as data and parses", async () => {
    let body = "";
    const hop: HopFn = async (_t, o) => { body = o.body ?? ""; return { status: 200, headers: {}, body: Buffer.from(ddgHtml(3)), truncated: false }; };
    const r = await nativeSearch({ query: "a&b=c", max: 2, kind: "text", region: "uk-en", time: "m" }, { hop, resolve: pub });
    expect(r).toHaveLength(2);
    const f = new URLSearchParams(body);
    expect(f.get("q")).toBe("a&b=c");
    expect(f.get("kl")).toBe("uk-en");
    expect(f.get("df")).toBe("m");
  });
  it("captcha/202: retries once with jitter then a clean retryable error", async () => {
    const sleeps: number[] = [];
    let n = 0;
    const hop: HopFn = async () => { n++; return { status: 202, headers: {}, body: Buffer.from('<div class="anomaly-modal">bots</div>'), truncated: false }; };
    await expect(nativeSearch({ query: "x", max: 3, kind: "text" }, { hop, resolve: pub, sleep: async (ms) => { sleeps.push(ms); }, random: () => 0.5 })).rejects.toMatchObject({ retryable: true, message: expect.stringMatching(/rate-limiting/) });
    expect(n).toBe(2);
    expect(sleeps).toEqual([2250]);
  });
  it("recovers when the retry succeeds", async () => {
    let n = 0;
    const hop: HopFn = async () => (n++ === 0 ? { status: 429, headers: {}, body: Buffer.alloc(0), truncated: false } : { status: 200, headers: {}, body: Buffer.from(ddgHtml(1)), truncated: false });
    expect(await nativeSearch({ query: "x", max: 3, kind: "text" }, { hop, resolve: pub, sleep: noSleep })).toHaveLength(1);
  });
  it("200 with no results is an empty list, 500 is an error", async () => {
    expect(await nativeSearch({ query: "x", max: 3, kind: "text" }, { hop: hopOf(200, "<html>No results.</html>"), resolve: pub })).toEqual([]);
    await expect(nativeSearch({ query: "x", max: 3, kind: "text" }, { hop: hopOf(503, ""), resolve: pub })).rejects.toThrow(/server error/);
  });
});

describe("provider chain", () => {
  it("prefers ddgs, reports backend", async () => {
    const e = new SearchEngine({ exec: fakeExec(), resolve: pub, hop: hopOf(500, ""), sleep: noSleep, env: {} });
    const r = await e.search({ query: "x", max: 5, kind: "text" });
    expect(r.backend).toBe("ddgs");
    expect(r.results).toHaveLength(2);
  });
  it("falls back to native when ddgs missing, errors or returns nothing", async () => {
    for (const exec of [fakeExec({ installed: false }), async (f: string, a: string[]) => (a.some((x) => x.includes("ddgs-ok")) ? OK("ddgs-ok 1") : { code: 1, stdout: "", stderr: "RatelimitException 202" }), fakeExec({ out: "[]" })] as ExecFn[]) {
      const e = new SearchEngine({ exec, resolve: pub, hop: hopOf(200, ddgHtml(2)), sleep: noSleep, env: {} });
      const r = await e.search({ query: "x", max: 5, kind: "text" });
      expect(r.backend).toBe("native");
      expect(r.results).toHaveLength(2);
    }
  });
  it("both fail -> clean error; COATCARD_WEB_BACKEND forces a backend", async () => {
    const e = new SearchEngine({ exec: fakeExec({ installed: false }), resolve: pub, hop: hopOf(202, "anomaly-modal"), sleep: noSleep, env: {} });
    await expect(e.search({ query: "x", max: 5, kind: "text" })).rejects.toThrow(/rate-limiting/);
    const calls: any[] = [];
    const nat = new SearchEngine({ exec: fakeExec({ calls }), resolve: pub, hop: hopOf(200, ddgHtml(1)), sleep: noSleep, env: { COATCARD_WEB_BACKEND: "native" } });
    expect((await nat.search({ query: "x", max: 5, kind: "text" })).backend).toBe("native");
    expect(calls).toHaveLength(0);
    const dd = new SearchEngine({ exec: fakeExec({ installed: false }), resolve: pub, hop: hopOf(200, ddgHtml(1)), sleep: noSleep, env: { COATCARD_WEB_BACKEND: "ddgs" } });
    await expect(dd.search({ query: "x", max: 5, kind: "text" })).rejects.toThrow(/not installed/);
  });
});

describe("cache and rate limit", () => {
  it("caches ~10 min keyed by normalized query, then expires", async () => {
    let t = 1_000_000;
    const hop = vi.fn(hopOf(200, ddgHtml(1)));
    const e = new SearchEngine({ exec: fakeExec({ installed: false }), resolve: pub, hop, sleep: noSleep, now: () => t, env: {} });
    const a = await e.search({ query: "Node  LTS", max: 5, kind: "text" });
    const b = await e.search({ query: " node lts ", max: 5, kind: "text" });
    expect(hop).toHaveBeenCalledTimes(1);
    expect(b.cached).toBe(true);
    expect(a.cached).toBeUndefined();
    await e.search({ query: "node lts", max: 5, kind: "news" }); // different kind -> different key
    expect(hop).toHaveBeenCalledTimes(2);
    t += 10 * 60_000 + 1;
    await e.search({ query: "node lts", max: 5, kind: "text" });
    expect(hop).toHaveBeenCalledTimes(3);
  });
  it("does not cache empty results or failures", async () => {
    const hop = vi.fn(hopOf(200, "<html></html>"));
    const e = new SearchEngine({ exec: fakeExec({ installed: false }), resolve: pub, hop, sleep: noSleep, env: {} });
    await e.search({ query: "zzz", max: 5, kind: "text" });
    await e.search({ query: "zzz", max: 5, kind: "text" });
    expect(hop).toHaveBeenCalledTimes(2);
  });
  it("enforces >= 1s between network searches", async () => {
    let t = 0;
    const waits: number[] = [];
    const e = new SearchEngine({ exec: fakeExec({ installed: false }), resolve: pub, hop: hopOf(200, ddgHtml(1)), now: () => t, sleep: async (ms) => { waits.push(ms); t += ms; }, env: {} });
    await e.search({ query: "one", max: 5, kind: "text" });
    t += 300;
    await e.search({ query: "two", max: 5, kind: "text" });
    expect(waits).toEqual([700]);
  });
});

describe("sanitizeQuery", () => {
  it("CX28: rejects long normalized queries without touching either provider", async () => {
    const exec = vi.fn(fakeExec({ installed: false }));
    const hop = vi.fn(hopOf(200, ddgHtml(1)));
    const e = new SearchEngine({ exec, resolve: pub, hop, sleep: noSleep, env: {} });
    await expect(e.search({ query: "x".repeat(401), max: 5, kind: "text" })).rejects.toThrow(/400 characters/);
    expect(exec).not.toHaveBeenCalled();
    expect(hop).not.toHaveBeenCalled();
  });
  it("CX30: shares tracker-aware deduplication across DDGS and native but preserves distinct search values and routes", async () => {
    const urls = [
      "https://www.site.test/item?mode=one&utm_source=fixture#heading",
      "http://site.test/item?mode=one&gclid=fixture",
      "https://site.test/item?mode=two",
      "https://site.test/item?mode=one#/route",
    ];
    const rows = urls.map((url, i) => ({ title: `Fixture ${i}`, href: url, body: "" }));
    const html = rows.map((r) => `<div class="result"><a class="result__a" href="${r.href.replace(/&/g, "&amp;")}">${r.title}</a></div>`).join("");
    for (const native of [true, false]) {
      const e = new SearchEngine({ exec: fakeExec({ installed: true, out: JSON.stringify(rows) }), resolve: pub, hop: hopOf(200, html), sleep: noSleep,
        env: { COATCARD_WEB_BACKEND: native ? "native" : "ddgs" } });
      const out = await e.search({ query: "fixture", kind: "text", max: 5 });
      expect(out.results.map((r) => r.title)).toEqual(["Fixture 0", "Fixture 2", "Fixture 3"]);
      expect(out.results[0]?.url).toBe(urls[0]);
    }
  });
  it("collapses control chars/newlines, rejects excessive length and empty input", () => {
    expect(sanitizeQuery("a\nb\t\u0000c   d")).toBe("a b c d");
    expect(sanitizeQuery("x".repeat(400))).toHaveLength(400);
    expect(() => sanitizeQuery("x".repeat(401))).toThrow(/400 characters/);
    expect(() => sanitizeQuery(" \n ")).toThrow(/empty/);
  });
});
