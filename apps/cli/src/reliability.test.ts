import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { launch, offlineArgs } from "../bin/launch.mjs";
import { createSessionSaver, modePersistenceLabel, restoreSessionState, runCliCommand } from "./lifecycle.js";
import { applySelection, CompletionUI, findTrigger, openMenu, renderMenu } from "./complete.js";
import { LineReader } from "./prompt.js";

it("DS31/39 handles help/version without a child and reports failure once while forwarding argv unchanged", () => {
  const output = vi.fn(), error = vi.fn(), exit = vi.fn();
  expect(offlineArgs(["--help"], "fixture-version", output, error)).toBe(0);
  expect(offlineArgs(["--version"], "fixture-version", output, error)).toBe(0);
  expect(output.mock.calls).toEqual([[expect.stringContaining("Usage:")], ["fixture-version"]]);
  const child = new EventEmitter();
  const spawn = vi.fn(() => child);
  launch({ spawn, execPath: "node-fixture", tsx: () => "tsx-fixture", main: "main-fixture", args: ["--flag", "two words"], exit, error });
  expect(spawn).toHaveBeenCalledExactlyOnceWith("node-fixture", ["--import", "tsx-fixture", "main-fixture", "--flag", "two words"], { stdio: "inherit" });
  child.emit("error", new Error("private local detail"));
  child.emit("exit", 1);
  expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  expect(error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Check that Node"));
});

it("DS32 warns once until a successful save without surfacing sensitive errors", async () => {
  const write = vi.fn().mockRejectedValue(new Error("private session fixture"));
  const output = vi.fn();
  const save = createSessionSaver(write, output);
  await save(); await save();
  expect(output).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("still in memory"));
  expect(JSON.stringify(output.mock.calls)).not.toContain("private session fixture");
  write.mockResolvedValueOnce(undefined);
  await save(); await save();
  expect(output).toHaveBeenCalledTimes(2);
});

it("DS33/35 restore session-specific todos and label only actual persisted modes", () => {
  const agent = { history: ["old message"], todos: ["old todo"] };
  restoreSessionState(agent, { history: ["new message"], todos: ["new todo"] });
  expect(agent).toEqual({ history: ["new message"], todos: ["new todo"] });
  restoreSessionState(agent, { history: ["older format"] });
  expect(agent.todos).toEqual([]);
  expect(modePersistenceLabel("allow-all", true)).toBe("this session only");
  expect(modePersistenceLabel("plan", true)).toBe("saved for this folder");
  expect(modePersistenceLabel("auto-edit", false)).toMatch(/could not save/);
});

it("DS34 cleans up a rejected preprocessing step and accepts the next command", async () => {
  const cleanup = vi.fn(), error = vi.fn(), send = vi.fn();
  await runCliCommand(async () => { throw new Error("fixture preprocessing failure"); }, error, cleanup);
  await runCliCommand(async () => { send("next fixture command"); }, error, cleanup);
  expect(error).toHaveBeenCalledOnce();
  expect(cleanup).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledExactlyOnceWith("next fixture command");
});

it("DS36 replaces an entire quoted mention at a middle cursor and preserves later arguments", () => {
  const line = 'inspect @"old path.txt" --brief';
  const trigger = findTrigger(line, 14)!;
  const menu = openMenu(trigger, [{ label: "new file", insertText: '@"new path.txt"', kind: "file" }])!;
  expect(applySelection(line, menu).line).toBe('inspect @"new path.txt" --brief');
});

it("DS37 limits every row and footer on a narrow display with wide labels", () => {
  const menu = openMenu({ kind: "command", start: 0, end: 1, query: "" }, [{ label: "四五六七八九", detail: "long details", kind: "command", insertText: "/next" }])!;
  const rows = renderMenu(menu, 8).map(row => row.replace(/\u001b\[\d+m/g, ""));
  expect(rows).toHaveLength(2);
  expect(rows.every(row => [...row].reduce((n, c) => n + (/\p{Script=Han}/u.test(c) ? 2 : 1), 0) <= 7)).toBe(true);
});

it("DS38 stale rejected fetch cannot erase the newest completion", async () => {
  let fail!: (e: Error) => void;
  const fetch = vi.fn().mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }))
    .mockResolvedValueOnce([{ label: "new result", insertText: "/new", kind: "command" }]);
  const rl = { line: "/a", cursor: 2, _ttyWrite() {}, write: vi.fn(), getCursorPos: () => ({ rows: 0, cols: 2 }) };
  const write = vi.fn();
  const ui = new CompletionUI(rl, { write, columns: 80 }, fetch);
  ui.setEnabled(true);
  (rl._ttyWrite as any)("a", {});
  rl.line = "/b";
  (rl._ttyWrite as any)("b", {});
  await Promise.resolve();
  expect(write.mock.calls[0][0]).toContain("new result");
  fail(new Error("stale fixture"));
  await Promise.resolve();
  expect(write).toHaveBeenCalledOnce();
});

it("DS40 preserves queued input for the next uncanceled read", async () => {
  const terminal = Object.assign(new EventEmitter(), { setPrompt: vi.fn(), prompt: vi.fn() });
  const reader = new LineReader(terminal);
  terminal.emit("line", "queued fixture");
  expect(await reader.read("canceled", AbortSignal.abort())).toBeNull();
  expect(await reader.read("next")).toBe("queued fixture");
});
