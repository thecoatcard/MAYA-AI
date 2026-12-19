import { describe, expect, it, vi } from "vitest";
import { EMPTY_TERM, TERM_MAX_CHARS, TERM_MAX_COMMANDS, appendCapped, clearFinished, commandAsText, followOutput, isAtBottom, reduceTerminal, runningCommands, searchLines, splitMatches, stripAnsi, type TermState } from "./terminal.js";
import { EMPTY_PROBLEMS, MAX_PROBLEMS, problemCounts, reduceProblems, visibleProblems, type ProblemsState } from "./problems.js";
import { EMPTY_LOG, MAX_LOG, filterLog, logOwners, reduceLog } from "./outputLog.js";
import { EMPTY_TOASTS, MAX_PENDING, MAX_VISIBLE, reduceToasts, toastDuration, type Toast, type ToastState } from "./toasts.js";
import { EMPTY_NOTES, MAX_NOTES, reduceNotes, unreadCount, unreadTone, type NotesState } from "./notifications.js";
import { hiddenStatusItems } from "./statusFit.js";
import { FRESH_MEMORY, autoOpenSize, onPanelVisibility, shouldAutoOpen } from "./autoOpen.js";
import { DEFAULT_PREFS, parsePrefs } from "./prefs.js";
import { createFeed } from "./feed.js";
import { createNotifier } from "./notify.js";
import { artifactScope, chatTargetSelector, clearPreview, previewStore, resetArtifactWorkspace, updateArtifactPath } from "./bus.js";
import { intents } from "../sidebar/intents.js";
import { fmtDuration } from "../format.js";

it("normalizes duration rounding at minute boundaries", () => {
  expect(fmtDuration(59900)).toBe("59.9 s");
  expect(fmtDuration(59950)).toBe("1m 0s");
  expect(fmtDuration(119900)).toBe("2m 0s");
  expect(fmtDuration(75500)).toBe("1m 16s");
});

it("follows a renamed preview, clears a deleted one and preserves a newer selection", () => {
  intents.selectArtifact("outputs/a.md");
  previewStore.set("outputs/a.md");
  updateArtifactPath("outputs/a.md", "outputs/b.md");
  expect(previewStore.get()?.path).toBe("outputs/b.md");
  expect(intents.get()).toMatchObject({ selArtifact: "outputs/b.md", artifact: null });
  updateArtifactPath("outputs/a.md", null);
  expect(previewStore.get()?.path).toBe("outputs/b.md");
  updateArtifactPath("outputs/b.md", null);
  expect(previewStore.get()).toBeNull();
  expect(intents.get().selArtifact).toBeNull();
});

it("clears both the file preview and the sidebar selection on close or workspace change", () => {
  intents.selectArtifact("outputs/a.md");
  previewStore.set("outputs/other.md");
  clearPreview();
  expect(previewStore.get()).toBeNull();
  expect(intents.get()).toMatchObject({ selArtifact: null, artifact: null });
});

it("ignores a completed operation from a prior workspace, even for the same relative path", () => {
  const scope = artifactScope();
  intents.selectArtifact("outputs/a.md");
  previewStore.set("outputs/a.md");
  resetArtifactWorkspace();
  intents.selectArtifact("outputs/a.md");
  previewStore.set("outputs/a.md");
  updateArtifactPath("outputs/a.md", null, scope);
  expect(previewStore.get()?.path).toBe("outputs/a.md");
  expect(intents.get().selArtifact).toBe("outputs/a.md");
  clearPreview();
});

const bashStep = (id: string, detail: string, status = "running", extra: object = {}) => ({ turnId: "t1", id, kind: "tool", tool: "bash", title: "bash", detail, status, startedAt: 1000, ...extra });

describe("terminal: ANSI + capping", () => {
  it("strips colour codes, OSC and resolves carriage-return progress", () => {
    expect(stripAnsi("\u001b[32m✓ ok\u001b[0m done")).toBe("✓ ok done");
    expect(stripAnsi("\u001b]0;title\u0007text")).toBe("text");
    expect(stripAnsi("10%\r50%\r100%\nnext")).toBe("100%\nnext");
    expect(stripAnsi("a\r\nb")).toBe("a\nb");
  });
  it("caps one command at 20k chars on a line boundary and flags truncation", () => {
    const a = appendCapped("", "x".repeat(TERM_MAX_CHARS + 500));
    expect(a.text.length).toBeLessThanOrEqual(TERM_MAX_CHARS);
    expect(a.truncated).toBe(true);
    const b = appendCapped("line1\n".repeat(4000), "tail\n");
    expect(b.truncated).toBe(true);
    expect(b.text.startsWith("line1")).toBe(true);
    expect(b.text.endsWith("tail\n")).toBe(true);
    expect(appendCapped("ab", "cd")).toEqual({ text: "abcd", truncated: false });
  });
});

describe("terminal reducer", () => {
  it("creates a command from a bash step, folds output and stderr, finishes with the step", () => {
    let s: TermState = EMPTY_TERM;
    s = reduceTerminal(s, "step", bashStep("a", "npm test"), 1000);
    expect(s.items).toHaveLength(1);
    expect(s.items[0]).toMatchObject({ id: 'chat:["t1","a"]', command: "npm test", status: "running" });
    s = reduceTerminal(s, "tool.output", { turnId: "t1", id: "a", stream: "stdout", text: "\u001b[32mgreen\u001b[0m\n" }, 1100);
    s = reduceTerminal(s, "tool.output", { turnId: "t1", id: "a", stream: "stderr", text: "boom\n" }, 1200);
    expect(s.items[0]!.text).toBe("green\nboom\n");
    expect(s.items[0]!.hasErr).toBe(true);
    s = reduceTerminal(s, "step", bashStep("a", "npm test", "done", { endedAt: 2500 }), 2500);
    expect(s.items[0]).toMatchObject({ status: "done", endedAt: 2500 });
    expect(runningCommands(s)).toBe(0);
  });
  it("ignores non-bash and thinking steps, tolerates output before its step, maps error/denied to error", () => {
    let s = reduceTerminal(EMPTY_TERM, "step", { turnId: "t", id: "r", kind: "tool", tool: "read_file", status: "running" });
    expect(s).toBe(EMPTY_TERM);
    s = reduceTerminal(s, "step", { turnId: "t", id: "th", kind: "thinking", tool: "bash", status: "running" });
    expect(s).toBe(EMPTY_TERM);
    s = reduceTerminal(s, "tool.output", { turnId: "t1", id: "early", text: "hi" }, 5);
    expect(s.items[0]).toMatchObject({ id: 'chat:["t1","early"]', command: "", text: "hi", status: "running" });
    s = reduceTerminal(s, "step", bashStep("early", "ls", "error"), 6);
    expect(s.items[0]).toMatchObject({ command: "ls", status: "error" });
    s = reduceTerminal(s, "step", bashStep("d", "rm -rf /", "denied"), 7);
    expect(s.items.find((c) => c.id === 'chat:["t1","d"]')!.status).toBe("error");
  });
  it("keeps only the last 50 commands", () => {
    let s: TermState = EMPTY_TERM;
    for (let i = 0; i < TERM_MAX_COMMANDS + 7; i++) s = reduceTerminal(s, "step", bashStep(`c${i}`, `cmd ${i}`, "done"), i);
    expect(s.items).toHaveLength(TERM_MAX_COMMANDS);
    expect(s.items[0]!.id).toBe('chat:["t1","c7"]');
    expect(s.items.at(-1)!.id).toBe('chat:' + JSON.stringify(["t1", `c${TERM_MAX_COMMANDS + 6}`]));
  });
  it("chat.done / turn.end close the running commands of chat turns, never of tasks", () => {
    let s = reduceTerminal(EMPTY_TERM, "step", bashStep("a", "sleep"), 1);
    s = reduceTerminal(s, "task.step", { taskId: "k", step: { id: "s1", name: "bash", summary: "npm i", status: "running", startedAt: 2 } }, 2);
    expect(runningCommands(s)).toBe(2);
    s = reduceTerminal(s, "chat.done", { turnId: "t1", outcome: "failed" }, 9);
    expect(s.items.find((c) => c.id === 'chat:["t1","a"]')).toMatchObject({ status: "unreported", endedAt: 9 });
    expect(s.items.find((c) => c.id === "k/s1")!.status).toBe("running");
    s = reduceTerminal(s, "task.step", { taskId: "k", step: { id: "s1", name: "bash", summary: "npm i", status: "done", startedAt: 2, ms: 300 } }, 10);
    expect(s.items.find((c) => c.id === "k/s1")).toMatchObject({ status: "done", endedAt: 302, taskId: "k" });
  });
  it("clearFinished keeps running commands only", () => {
    let s = reduceTerminal(EMPTY_TERM, "step", bashStep("a", "x", "done"));
    s = reduceTerminal(s, "step", bashStep("b", "y"));
    expect(clearFinished(s).items.map((c) => c.id)).toEqual(['chat:["t1","b"]']);
    expect(clearFinished(clearFinished(s))).toEqual(clearFinished(s));
  });
  it("commandAsText prefixes the command", () => { expect(commandAsText({ command: "ls", text: "a\n" })).toBe("$ ls\na\n"); expect(commandAsText({ command: "", text: "a" })).toBe("a"); });
});

describe("terminal auto-scroll (stick to bottom unless scrolled up)", () => {
  it("isAtBottom uses a 24px slack", () => {
    expect(isAtBottom(1000, 600, 400)).toBe(true);
    expect(isAtBottom(1000, 580, 400)).toBe(true); // 20px away
    expect(isAtBottom(1000, 500, 400)).toBe(false);
    expect(isAtBottom(300, 0, 400)).toBe(true); // content shorter than the box
  });
  it("followOutput scrolls to the end only while sticking", () => {
    expect(followOutput(true, 1200, 400)).toEqual({ stick: true, scrollTo: 800 });
    expect(followOutput(false, 1200, 400)).toEqual({ stick: false, scrollTo: null });
    expect(followOutput(true, 100, 400).scrollTo).toBe(0);
  });
  it("a user scroll up releases the stick, scrolling back down re-sticks", () => {
    let stick = true;
    const onScroll = (h: number, top: number, c: number) => { stick = isAtBottom(h, top, c); };
    onScroll(1000, 200, 400); expect(followOutput(stick, 1200, 400).scrollTo).toBeNull();
    onScroll(1200, 790, 400); expect(followOutput(stick, 1400, 400).scrollTo).toBe(1000);
  });
});

describe("terminal search", () => {
  it("finds lines and counts hits case-insensitively", () => {
    expect(searchLines("Error one\nok\nerror ERROR", "error")).toEqual({ lines: [0, 2], hits: 3 });
    expect(searchLines("abc", "  ")).toEqual({ lines: [], hits: 0 });
    expect(searchLines("aaaa", "aa")).toEqual({ lines: [0], hits: 2 });
  });
  it("splits a line into plain and matching parts", () => {
    expect(splitMatches("a Err b err", "err")).toEqual([{ text: "a ", hit: false }, { text: "Err", hit: true }, { text: " b ", hit: false }, { text: "err", hit: true }]);
    expect(splitMatches("abc", "")).toEqual([{ text: "abc", hit: false }]);
    expect(splitMatches("abc", "zzz")).toEqual([{ text: "abc", hit: false }]);
  });
});

describe("problems aggregation", () => {
  const ev = (s: ProblemsState, e: string, d: unknown, now = 100) => reduceProblems(s, { type: "event", ev: e, d, now });
  it("a failed tool step becomes an error pointing at its turn; same report twice is one row", () => {
    let s = ev(EMPTY_PROBLEMS, "step", { turnId: "t9", id: "k", tool: "bash", status: "error", detail: "npm test" });
    expect(s.items).toHaveLength(1);
    expect(s.items[0]).toMatchObject({ severity: "error", source: "tool", target: { kind: "chat", turnId: "t9" } });
    expect(ev(s, "step", { turnId: "t9", id: "k", tool: "bash", status: "error", detail: "npm test" })).toBe(s);
    expect(problemCounts(s)).toEqual({ errors: 1, warnings: 0, total: 1 });
  });
  it("denied permission is a warning; running/done steps are not problems", () => {
    let s = ev(EMPTY_PROBLEMS, "step", { turnId: "t", id: "d", tool: "write_file", status: "denied" });
    expect(s.items[0]).toMatchObject({ severity: "warning", source: "permission" });
    s = ev(s, "step", { turnId: "t", id: "ok", tool: "bash", status: "done" });
    s = ev(s, "step", { turnId: "t", id: "r", tool: "bash", status: "running" });
    s = ev(s, "step", { turnId: "t", id: "th", kind: "thinking", status: "error" });
    expect(s.items).toHaveLength(1);
  });
  it("mcp errors are keyed by server and resolve when the server recovers", () => {
    let s = ev(EMPTY_PROBLEMS, "mcp.status", { server: "docs", status: "error", error: "ENOENT" });
    expect(s.items[0]).toMatchObject({ key: "mcp:docs", severity: "error", source: "mcp", target: { kind: "mcp", server: "docs" } });
    s = ev(s, "mcp.status", { server: "docs", status: "error", error: "ENOENT again" });
    expect(s.items).toHaveLength(1);
    expect(s.items[0]!.message).toBe("ENOENT again");
    s = ev(s, "mcp.status", { server: "docs", status: "ready" });
    expect(s.items).toHaveLength(0);
  });
  it("task failures come from the task list and go away when the task is re-run", () => {
    let s = reduceProblems(EMPTY_PROBLEMS, { type: "tasks", tasks: [{ id: "a", title: "Refactor", status: "failed", result: "EACCES" }, { id: "b", title: "x", status: "done" }], now: 5 });
    expect(s.items).toHaveLength(1);
    expect(s.items[0]).toMatchObject({ key: "task:a", severity: "error", source: "task", target: { kind: "task", id: "a" }, message: "EACCES" });
    expect(reduceProblems(s, { type: "tasks", tasks: [{ id: "a", title: "Refactor", status: "failed" }] })).toBe(s);
    s = reduceProblems(s, { type: "tasks", tasks: [{ id: "a", title: "Refactor", status: "running" }] });
    expect(s.items).toHaveLength(0);
  });
  it("task tool errors point at the task", () => {
    const s = ev(EMPTY_PROBLEMS, "task.step", { taskId: "k", step: { id: "s2", name: "edit_file", status: "error", error: "EACCES" } });
    expect(s.items[0]).toMatchObject({ source: "tool", severity: "error", target: { kind: "task", id: "k" }, message: "EACCES" });
  });
  it("chat notices: errors vs warnings, deduped by item id, cleared with the chat", () => {
    let s = reduceProblems(EMPTY_PROBLEMS, { type: "notice", id: "i1", text: "@x.md missing", ts: 1 });
    s = reduceProblems(s, { type: "notice", id: "i2", text: "Quota used up", error: true, ts: 2 });
    expect(reduceProblems(s, { type: "notice", id: "i1", text: "@x.md missing" })).toBe(s);
    expect(problemCounts(s)).toEqual({ errors: 1, warnings: 1, total: 2 });
    s = reduceProblems(s, { type: "tasks", tasks: [{ id: "a", title: "t", status: "failed" }] });
    s = reduceProblems(s, { type: "resetChat" });
    expect(s.items.map((p) => p.key)).toEqual(["task:a"]);
  });
  it("visibleProblems sorts newest first and filters by severity; clear and dismiss", () => {
    let s = reduceProblems(EMPTY_PROBLEMS, { type: "notice", id: "a", text: "w", ts: 1 });
    s = reduceProblems(s, { type: "notice", id: "b", text: "e", error: true, ts: 3 });
    s = reduceProblems(s, { type: "notice", id: "c", text: "w2", ts: 2 });
    expect(visibleProblems(s).map((p) => p.message)).toEqual(["e", "w2", "w"]);
    expect(visibleProblems(s, "warning").map((p) => p.message)).toEqual(["w2", "w"]);
    expect(reduceProblems(s, { type: "dismiss", key: "notice:b" }).items).toHaveLength(2);
    expect(reduceProblems(s, { type: "clear" })).toBe(EMPTY_PROBLEMS);
    expect(reduceProblems(EMPTY_PROBLEMS, { type: "clear" })).toBe(EMPTY_PROBLEMS);
  });
  it("is capped", () => {
    let s = EMPTY_PROBLEMS;
    for (let i = 0; i < MAX_PROBLEMS + 20; i++) s = reduceProblems(s, { type: "notice", id: `n${i}`, text: "t", ts: i });
    expect(s.items).toHaveLength(MAX_PROBLEMS);
    expect(s.items[0]!.key).toBe("notice:n20");
  });
});

describe("output log", () => {
  it("records chat and task steps, updates them in place and groups owners", () => {
    let s = reduceLog(EMPTY_LOG, "step", { turnId: "t1", id: "a", kind: "tool", tool: "bash", detail: "ls", status: "running", startedAt: 10 }, 10);
    s = reduceLog(s, "step", { turnId: "t1", id: "a", kind: "tool", tool: "bash", detail: "ls", status: "done", startedAt: 10, endedAt: 20 }, 20);
    s = reduceLog(s, "task.step", { taskId: "k", step: { id: "x", name: "edit_file", summary: "a.ts", status: "error", startedAt: 30, ms: 5 } }, 30);
    s = reduceLog(s, "step", { turnId: "t1", id: "th", kind: "thinking", status: "done" }, 31);
    expect(s.entries).toHaveLength(2);
    expect(s.entries[0]!.step).toMatchObject({ status: "done", endedAt: 20, detail: "ls" });
    expect(s.entries[1]!.step).toMatchObject({ tool: "edit_file", status: "error", detail: "a.ts", endedAt: 35 });
    expect(logOwners(s)).toEqual([{ id: "t1", source: "chat", count: 1, startedAt: 10, failed: 0 }, { id: "k", source: "task", count: 1, startedAt: 30, failed: 1 }]);
    expect(filterLog(s, "all")).toHaveLength(2);
    expect(filterLog(s, "chat").map((e) => e.owner)).toEqual(["t1"]);
    expect(filterLog(s, "task:k")).toHaveLength(1);
    expect(filterLog(s, "chat:nope")).toHaveLength(0);
  });
  it("chat.done closes running chat steps and the log is capped", () => {
    let s = reduceLog(EMPTY_LOG, "step", { turnId: "t", id: "a", kind: "tool", tool: "bash", status: "running", startedAt: 1 }, 1);
    s = reduceLog(s, "chat.done", { turnId: "t", outcome: "cancelled" }, 50);
    expect(s.entries[0]!.step).toMatchObject({ status: "unreported", endedAt: 50 });
    for (let i = 0; i < MAX_LOG + 5; i++) s = reduceLog(s, "step", { turnId: "another", id: `s${i}`, kind: "tool", tool: "bash", status: "done", startedAt: i }, i);
    expect(s.entries).toHaveLength(MAX_LOG);
  });
});

const toast = (id: string, extra: Partial<Toast> = {}): Toast => ({ id, text: id, tone: "info", ms: 1000, ...extra });
describe("toast queue", () => {
  it("shows at most three; the rest wait and are promoted in order as toasts leave", () => {
    let s: ToastState = EMPTY_TOASTS;
    for (const id of ["a", "b", "c", "d", "e"]) s = reduceToasts(s, { type: "push", toast: toast(id) });
    expect(s.visible.map((t) => t.id)).toEqual(["a", "b", "c"]);
    expect(s.pending.map((t) => t.id)).toEqual(["d", "e"]);
    expect(s.visible.length).toBe(MAX_VISIBLE);
    s = reduceToasts(s, { type: "dismiss", id: "b" });
    expect(s.visible.map((t) => t.id)).toEqual(["a", "c", "d"]);
    expect(s.pending.map((t) => t.id)).toEqual(["e"]);
    s = reduceToasts(s, { type: "dismiss", id: "e" }); // a waiting toast can be dismissed too
    expect(s.pending).toEqual([]);
    expect(reduceToasts(s, { type: "dismiss", id: "zzz" })).toBe(s);
  });
  it("a toast with the same key replaces the earlier one instead of stacking", () => {
    let s = reduceToasts(EMPTY_TOASTS, { type: "push", toast: toast("a", { key: "undo", text: "one" }) });
    s = reduceToasts(s, { type: "push", toast: toast("b", { key: "undo", text: "two" }) });
    expect(s.visible).toHaveLength(1);
    expect(s.visible[0]).toMatchObject({ id: "a", text: "two" }); // keeps the id, so the element is not re-created
    for (const id of ["c", "d", "e"]) s = reduceToasts(s, { type: "push", toast: toast(id, { key: id === "e" ? "k" : undefined }) });
    s = reduceToasts(s, { type: "push", toast: toast("f", { key: "k", text: "newer" }) });
    expect(s.pending).toHaveLength(1);
    expect(s.pending[0]).toMatchObject({ id: "e", text: "newer" });
  });
  it("caps the waiting list, supports actions, clear and durations", () => {
    let s = EMPTY_TOASTS;
    for (let i = 0; i < MAX_VISIBLE + MAX_PENDING + 4; i++) s = reduceToasts(s, { type: "push", toast: toast(`t${i}`) });
    expect(s.pending).toHaveLength(MAX_PENDING);
    expect(s.pending[0]!.id).toBe(`t${MAX_VISIBLE + 4}`);
    const run = vi.fn();
    s = reduceToasts(EMPTY_TOASTS, { type: "push", toast: toast("x", { action: { label: "Undo", run } }) });
    s.visible[0]!.action!.run();
    expect(run).toHaveBeenCalledOnce();
    expect(reduceToasts(s, { type: "clear" })).toBe(EMPTY_TOASTS);
    expect(reduceToasts(EMPTY_TOASTS, { type: "clear" })).toBe(EMPTY_TOASTS);
    expect(toastDuration("error", false)).toBeGreaterThan(toastDuration("info", false));
    expect(toastDuration("info", true)).toBeGreaterThan(toastDuration("info", false));
  });
});

describe("notification list", () => {
  const add = (s: NotesState, id: string, text: string, ts: number, tone: "info" | "ok" | "warn" | "error" = "info") => reduceNotes(s, { type: "add", note: { id, text, tone, ts } });
  it("newest first, unread counting, mark read, clear", () => {
    let s = add(EMPTY_NOTES, "1", "a", 1000);
    s = add(s, "2", "b", 9000, "error");
    expect(s.items.map((n) => n.text)).toEqual(["b", "a"]);
    expect(unreadCount(s)).toBe(2);
    expect(unreadTone(s)).toBe("error");
    s = reduceNotes(s, { type: "read" });
    expect(unreadCount(s)).toBe(0);
    expect(unreadTone(s)).toBeNull();
    expect(reduceNotes(s, { type: "read" })).toBe(s);
    expect(reduceNotes(s, { type: "remove", id: "1" }).items).toHaveLength(1);
    expect(reduceNotes(s, { type: "clear" })).toBe(EMPTY_NOTES);
  });
  it("repeats within two seconds collapse into one entry with a count; later ones do not", () => {
    let s = add(EMPTY_NOTES, "1", "Copied", 1000, "ok");
    s = add(s, "2", "Copied", 1500, "ok");
    expect(s.items).toHaveLength(1);
    expect(s.items[0]).toMatchObject({ count: 2, ts: 1500 });
    s = add(s, "3", "Copied", 5000, "ok");
    expect(s.items).toHaveLength(2);
  });
  it("keeps the newest 50", () => {
    let s = EMPTY_NOTES;
    for (let i = 0; i < MAX_NOTES + 10; i++) s = add(s, `n${i}`, `text ${i}`, i * 10_000);
    expect(s.items).toHaveLength(MAX_NOTES);
    expect(s.items[0]!.text).toBe(`text ${MAX_NOTES + 9}`);
  });
  it("the notifier pushes a toast and a bell entry, records inline notices without a toast", () => {
    const n = createNotifier(() => 1);
    const id = n.push({ text: "Files restored", tone: "ok" });
    expect(n.get().toasts.visible.map((t) => t.id)).toEqual([id]);
    expect(n.get().notes.items).toHaveLength(1);
    n.record("Plan mode is on", "info");
    expect(n.get().toasts.visible).toHaveLength(1);
    expect(n.get().notes.items).toHaveLength(2);
    n.dismiss(id);
    expect(n.get().toasts.visible).toHaveLength(0);
    n.markRead(); expect(unreadCount(n.get().notes)).toBe(0);
    n.clearNotes(); expect(n.get().notes.items).toHaveLength(0);
  });
});

describe("status bar fitting", () => {
  const it4 = [
    { id: "ws", width: 100, priority: 80, index: 0 }, { id: "branch", width: 60, priority: 40, index: 1 },
    { id: "theme", width: 70, priority: 35, index: 2 }, { id: "backend", width: 80, priority: 100, index: 3 },
  ];
  it("keeps everything when it fits and hides the lowest priority first when it does not", () => {
    expect(hiddenStatusItems(it4, 400, 4).size).toBe(0);
    expect([...hiddenStatusItems(it4, 260, 4)]).toEqual(["theme"]); // 100+60+80+8 = 248 <= 260
    expect([...hiddenStatusItems(it4, 200, 4)].sort()).toEqual(["branch", "theme"]);
    expect([...hiddenStatusItems(it4, 100, 4)].sort()).toEqual(["branch", "theme", "ws"]); // never hides the last one
  });
  it("ties go to the later item", () => {
    const eq = [{ id: "a", width: 50, priority: 5, index: 0 }, { id: "b", width: 50, priority: 5, index: 1 }];
    expect([...hiddenStatusItems(eq, 60, 4)]).toEqual(["b"]);
    expect(hiddenStatusItems([], 10, 4).size).toBe(0);
  });
});

describe("panel auto-open rules", () => {
  const base = { enabled: true, narrow: false, panelVisible: false, dismissed: false };
  it("opens only when enabled, wide, closed and not dismissed", () => {
    expect(shouldAutoOpen(base)).toBe(true);
    expect(shouldAutoOpen({ ...base, enabled: false })).toBe(false);
    expect(shouldAutoOpen({ ...base, narrow: true })).toBe(false);
    expect(shouldAutoOpen({ ...base, panelVisible: true })).toBe(false);
    expect(shouldAutoOpen({ ...base, dismissed: true })).toBe(false);
    expect(shouldAutoOpen({ ...base, bodyHeight: 716 })).toBe(true);
    expect(shouldAutoOpen({ ...base, bodyHeight: 516 })).toBe(false);
    expect(autoOpenSize(240, 716)).toBe(215);
    expect(autoOpenSize(500, 900)).toBe(270);
  });
  it("closing an automatically opened panel dismisses; opening it by hand resets", () => {
    let m = onPanelVisibility(FRESH_MEMORY, true, true);
    expect(m).toEqual({ autoOpened: true, dismissed: false });
    m = onPanelVisibility(m, false, false);
    expect(m).toEqual({ autoOpened: false, dismissed: true });
    m = onPanelVisibility(m, false, false);
    expect(m.dismissed).toBe(true);
    m = onPanelVisibility(m, true, false);
    expect(m).toEqual({ autoOpened: false, dismissed: false });
    // a user-opened panel that is closed again is not a dismissal of auto-open
    expect(onPanelVisibility(onPanelVisibility(FRESH_MEMORY, true, false), false, false).dismissed).toBe(false);
  });
});

describe("workbench prefs", () => {
  it("defaults, partial and corrupt values", () => {
    expect(parsePrefs(null)).toEqual(DEFAULT_PREFS);
    expect(DEFAULT_PREFS.autoOpenPanel).toBe(true);
    expect(parsePrefs('{"autoOpenPanel":false}')).toEqual({ ...DEFAULT_PREFS, autoOpenPanel: false });
    expect(parsePrefs('{"autoOpenPanel":"no","followTask":true}')).toEqual({ ...DEFAULT_PREFS, autoOpenPanel: true, followTask: true });
    expect(parsePrefs("{nope")).toEqual(DEFAULT_PREFS);
  });
});

describe("feed store", () => {
  it("folds one event stream into terminal, problems and log, notifies once per change", () => {
    const f = createFeed({ sync: true });
    const seen = vi.fn();
    const off = f.subscribe(seen);
    f.event("step", bashStep("a", "npm test"), 10);
    f.event("tool.output", { turnId: "t1", id: "a", stream: "stderr", text: "fail\n" }, 11);
    f.event("step", bashStep("a", "npm test", "error", { endedAt: 20 }), 20);
    f.event("mcp.status", { server: "s", status: "error", error: "x" }, 21);
    f.event("unrelated", {}, 22);
    expect(seen).toHaveBeenCalledTimes(4);
    const st = f.get();
    expect(st.term.items[0]).toMatchObject({ status: "error", text: "fail\n" });
    expect(problemCounts(st.problems).errors).toBe(2); // the failed command + the mcp server
    expect(st.log.entries).toHaveLength(1);
    f.clearTerminal(); expect(f.get().term.items).toHaveLength(0);
    f.problem({ type: "clear" }); expect(f.get().problems.items).toHaveLength(0);
    f.clearLog(); expect(f.get().log.entries).toHaveLength(0);
    off(); f.reset();
  });
});

describe("jump targets", () => {
  it("builds selectors for notices and turns", () => {
    expect(chatTargetSelector({ kind: "chat", itemId: "i12" })).toBe('[data-item-id="i12"]');
    expect(chatTargetSelector({ kind: "chat", turnId: "turn5" })).toBe('[data-turn-id="turn5"]');
    expect(chatTargetSelector({ kind: "chat" })).toBeNull();
  });
});

describe("scoped terminal activity", () => {
  const step = (turnId: string, id: string, status = "running") => ({ turnId, id, kind: "tool", tool: "bash", status });
  it.each(["completed", "failed", "cancelled", "interrupted"])("closes only the reported turn with no inferred command result (%s)", (outcome) => {
    const feed = createFeed({ sync: true });
    feed.event("step", step("old", "one"), 1);
    feed.event("step", step("new", "two"), 2);
    feed.event("task.step", { taskId: "task", step: { id: "three", name: "bash", status: "running" } }, 3);
    feed.event("chat.done", {}, 4);
    expect(feed.get().term.items.map((x) => x.status)).toEqual(["running", "running", "running"]);
    feed.event("chat.done", { turnId: "old", sessionId: "fixture", outcome }, 5);
    expect(feed.get().term.items.map((x) => x.status)).toEqual(["unreported", "running", "running"]);
    expect(feed.get().log.entries.map((x) => x.step.status)).toEqual(["unreported", "running", "running"]);
    feed.event("step", step("old", "one"), 6);
    feed.event("tool.output", { turnId: "old", id: "missed", text: "late" }, 7);
    expect(feed.get().term.items).toHaveLength(3);
    feed.clearTerminal();
    feed.event("step", step("old", "one"), 8);
    expect(feed.get().term.items).toHaveLength(2);
    expect(feed.get().log.entries[0]?.step.status).toBe("unreported");
    feed.clearLog();
    feed.event("step", step("old", "late after clear"), 9);
    expect(feed.get().log.entries).toHaveLength(0);
  });
  it("ignores late progress for an unseen ended scope; a disconnect settles only open chat rows", () => {
    const feed = createFeed({ sync: true });
    feed.event("turn.end", { turnId: "unseen", outcome: "cancelled", endedAt: 10 }, 11);
    feed.event("step", step("unseen", "orphan"), 12);
    feed.event("step", step("active", "active"), 13);
    feed.event("step", step("active", "confirmed", "done"), 14);
    feed.event("task.step", { taskId: "task", step: { id: "background", name: "bash", status: "running" } }, 15);
    feed.event("sidecar.disconnected", {}, 16);
    feed.event("tool.output", { turnId: "active", id: "active", text: "late" }, 17);
    expect(feed.get().term.items.map((x) => [x.status, x.text])).toEqual([["unreported", ""], ["done", ""], ["running", ""]]);
    expect(feed.get().log.entries.map((x) => x.step.status)).toEqual(["unreported", "done", "running"]);
  });
});
