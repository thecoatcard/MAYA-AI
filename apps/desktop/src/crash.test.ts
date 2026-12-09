import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CrashCard, CrashView, ErrorBoundary } from "./components/ErrorBoundary.js";
import { _resetCrashProbe, consumeCrashRequest, crashDetails, isChunkError, maybeCrash, redact, reportCrash, retryImport } from "./lib/crash.js";
import { createFeed } from "./lib/workbench/feed.js";

const chunkErr = () => new TypeError("Failed to fetch dynamically imported module: http://localhost:1420/src/pages/TasksPage.tsx?t=123");
const view = (error: unknown, scope: "root" | "page" | "zone", name: string) => renderToStaticMarkup(createElement(CrashView, { error, scope, name, copied: false, onRetry: () => {}, onCopy: () => {} }));

describe("crash helpers", () => {
  it("recognises chunk-load failures only", () => {
    expect(isChunkError(chunkErr())).toBe(true);
    expect(isChunkError(Object.assign(new Error("Loading chunk 7 failed."), { name: "ChunkLoadError" }))).toBe(true);
    expect(isChunkError(new Error("x is undefined"))).toBe(false);
  });
  it("redacts paths, e-mail, key-like tokens and URL queries, and never includes a stack", () => {
    const e = new Error("failed reading C:\\Users\\Anand\\secret.txt for a.b@corp.com with sk-abcdefghijklmnop1234 at https://x.test/a?token=abc and /Users/anand/x");
    e.stack = "Error: boom\n    at secretFn (C:\\Users\\Anand\\app.js:1:1)";
    const d = crashDetails(e, "page", "Tasks", 0);
    expect(d).not.toMatch(/Anand|corp\.com|sk-abc|token=abc|secretFn|\n\s+at /);
    expect(d).toContain("<path>");
    expect(d).toContain("Where: page / Tasks");
    expect(d.length).toBeLessThan(600);
    expect(redact("Bearer abcdefgh12345678")).toBe("Bearer <key>");
  });
  it("retryImport retries a chunk failure once, then surfaces the original error", async () => {
    const ok = vi.fn().mockRejectedValueOnce(chunkErr()).mockResolvedValueOnce("m");
    await expect(retryImport(ok, 1)).resolves.toBe("m");
    expect(ok).toHaveBeenCalledTimes(2);
    const bad = vi.fn().mockRejectedValue(chunkErr());
    await expect(retryImport(bad, 1)).rejects.toThrow(/dynamically imported/);
    expect(bad).toHaveBeenCalledTimes(2);
    const other = vi.fn().mockRejectedValue(new Error("syntax"));
    await expect(retryImport(other, 1)).rejects.toThrow("syntax");
    expect(other).toHaveBeenCalledTimes(1);
  });
  it("reportCrash logs one redacted line into the Problems feed and the bell list (sinks injected, a failing sink never throws)", () => {
    const problems: string[] = [], notes: string[] = [];
    reportCrash(new Error("boom at C:\\Users\\Anand\\x.ts"), "page", "Tasks", { problem: (t) => problems.push(t), record: (t) => notes.push(t) });
    expect(problems).toEqual(["Tasks crashed: boom at <path>"]);
    expect(notes).toEqual(problems);
    // what the real problem sink does with it
    const probe = createFeed();
    probe.problem({ type: "notice", id: "crash-x", text: problems[0]!, error: true });
    expect(probe.get().problems.items[0]).toMatchObject({ severity: "error", message: "Tasks crashed: boom at <path>" });
    expect(() => reportCrash(new Error("x"), "root", "App", { problem: () => { throw new Error("sink"); }, record: () => {} })).not.toThrow();
  });
});

describe("mock crash trigger", () => {
  afterEach(() => { vi.unstubAllGlobals(); _resetCrashProbe(); });
  const at = (search: string) => vi.stubGlobal("location", { search });
  it("is inert without ?mock=1", () => { at("?crash=tasks"); expect(() => maybeCrash("tasks")).not.toThrow(); });
  it("keeps throwing until a boundary caught it (React re-renders once after an error), then works; a trailing ! is sticky", () => {
    at("?mock=1&crash=tasks,other!");
    expect(() => maybeCrash("tasks")).toThrow(/Test crash/);
    expect(() => maybeCrash("tasks")).toThrow(/Test crash/);
    consumeCrashRequest("Tasks");
    expect(() => maybeCrash("tasks")).not.toThrow();
    expect(() => maybeCrash("memory")).not.toThrow();
    consumeCrashRequest("other");
    expect(() => maybeCrash("other")).toThrow();
  });
});

describe("ErrorBoundary", () => {
  it("renders its children while healthy", () => {
    expect(renderToStaticMarkup(createElement(ErrorBoundary, { scope: "page", name: "Tasks", children: createElement("p", null, "hello") }))).toBe("<p>hello</p>");
  });
  it("a caught render error becomes the recovery card for that scope and name", () => {
    const b = new ErrorBoundary({ scope: "page", name: "Tasks", children: null });
    b.state = { ...b.state, ...ErrorBoundary.getDerivedStateFromError(new Error("render exploded")) } as any;
    const el = b.render() as ReactElement<any>;
    expect(el.type).toBe(CrashCard);
    expect(el.props).toMatchObject({ scope: "page", name: "Tasks" });
  });
  it("the card: title, one line, Try again, Copy details, no stack or raw error text", () => {
    const err = new Error("render exploded");
    err.stack = "Error: render exploded\n    at Secret (file.js:1:1)";
    const html = view(err, "page", "Tasks");
    expect(html).toContain('role="alert"');
    expect(html).toContain("Tasks could not be shown");
    expect(html).toContain("Try again");
    expect(html).toContain("Copy details");
    expect(html).not.toContain("Reload app");
    expect(html).not.toMatch(/Secret|file\.js|render exploded/);
  });
  it("offers Reload app for a chunk failure and for the root", () => {
    expect(view(chunkErr(), "page", "Tasks")).toContain("Reload app");
    expect(view(new Error("x"), "root", "App")).toContain("Reload app");
  });
});
