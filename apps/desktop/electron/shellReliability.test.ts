import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { forwardCurrentLine, rejectOwnedCalls, shouldRecoverLoad, superviseSidecar, writeSidecarLine } from "./sidecarStartup.mjs";
import { fitNormalBounds, sanitizeState, saveState } from "./windowState.mjs";
import { releaseNotesText, startUpdates } from "./updates.mjs";
import { registerTerminalIpc } from "./terminal.mjs";
import { createShutdown } from "../sidecar/shutdown.js";

it("DS02 resets the consecutive crash budget after sustained acknowledged health", async () => {
  let now = 0;
  const queue: (() => void)[] = [];
  let proc!: EventEmitter;
  const supervisor = superviseSidecar({ spawn: () => proc = new EventEmitter(), initialize: async () => ({ applied: 1 }),
    attach() {}, retire() {}, publish() {}, reconnected() {},
    schedule: (fn: () => void) => queue.push(fn), now: () => now, healthyMs: 100 });
  supervisor.start();
  for (let i = 0; i < 5; i++) {
    expect(await supervisor.waitReady()).toBe(true);
    now += 101;
    proc.emit("exit");
    expect(supervisor.get()).toMatchObject({ phase: "retrying", failures: 1 });
    queue.shift()!();
  }
  supervisor.stop();
});

it("DS05/07/08 isolate retired generations and reject additional pipe writes until drain", () => {
  const old = {}, current = {};
  const rejectOld = vi.fn(), rejectCurrent = vi.fn(), emit = vi.fn();
  rejectOwnedCalls(new Map([[1, { owner: old, reject: rejectOld }], [2, { owner: current, reject: rejectCurrent }]]), old);
  expect(rejectOld).toHaveBeenCalledOnce();
  expect(rejectCurrent).not.toHaveBeenCalled();
  forwardCurrentLine(old, () => current, emit, "stale");
  forwardCurrentLine(current, () => current, emit, "fresh");
  expect(emit).toHaveBeenCalledExactlyOnceWith("fresh");
  const stdin = { writable: true, writableNeedDrain: false, writableLength: 0, write: vi.fn(() => false) };
  writeSidecarLine({ stdin }, "fixture", 20);
  stdin.writableNeedDrain = true;
  expect(() => writeSidecarLine({ stdin }, "blocked", 20)).toThrow(/busy/);
  stdin.writableNeedDrain = false;
  writeSidecarLine({ stdin }, "after drain", 20);
  expect(stdin.write.mock.calls).toEqual([["fixture"], ["after drain"]]);
});

it("DS10/11/17 clamps oversized or stranded geometry after topology changes without moving unaffected windows", () => {
  const area = { x: 30, y: 20, width: 800, height: 500 };
  expect(sanitizeState({ x: -740, y: -700, width: 1600, height: 1200 }, [area])).toMatchObject(area);
  expect(fitNormalBounds({ x: 2300, y: 400, width: 900, height: 600 }, area)).toEqual(area);
  expect(fitNormalBounds({ x: 31, y: 21, width: 400, height: 300 }, area)).toBeNull();
});

it("DS12 persists rapid geometry writes in order and leaves no temp files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "maya-geometry-test-"));
  try {
    const file = join(dir, "state.json");
    await Promise.all([saveState(file, { x: 1 }), saveState(file, { x: 2 }), saveState(file, { x: 3 })]);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ x: 3 });
    expect(await readdir(dir)).toEqual(["state.json"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("DS13/15 distinguish a failed check from a failed download and label old release facts", async () => {
  const handlers = new Map<string, Function>();
  const updater = Object.assign(new EventEmitter(), { checkForUpdates: vi.fn(async () => ({})) });
  const app = Object.assign(new EventEmitter(), { isPackaged: true, getVersion: () => "1.0" });
  startUpdates(app, { handle: (name: string, f: Function) => handlers.set(name, f) }, () => {}, () => {}, { platform: "win32", autoUpdater: updater });
  try {
    updater.emit("update-not-available", { version: "1.0", releaseNotes: "<p>Old</p>" });
    updater.checkForUpdates.mockRejectedValueOnce(new Error("fixture private error"));
    const failed = await handlers.get("update_check")!({});
    expect(failed).toMatchObject({ state: "error", phase: "check", previous: { latest: "1.0", notes: "Old" } });
    expect(failed.latest).toBeUndefined();
    updater.emit("update-available", { version: "1.1" });
    updater.emit("error", new Error("fixture private error"));
    expect(handlers.get("update_get")!({})).toMatchObject({ state: "error", phase: "download", previous: { latest: "1.1" } });
    expect(JSON.stringify(handlers.get("update_get")!({}))).not.toContain("fixture private error");
  } finally { app.emit("will-quit"); }
});

it("DS16 extracts release notes as inert text with natural line breaks", () => {
  expect(releaseNotesText("<p>First &amp; second</p><script>hide</script><style>omit</style><li>Version &#51;</li>")).toBe("First & second\nVersion 3");
});

it("DS18 refuses stale terminal input without spawning or sending to any shell", () => {
  const handlers = new Map<string, Function>();
  const spawn = vi.fn();
  registerTerminalIpc({ ipcMain: { handle: (name: string, f: Function) => handlers.set(name, f) }, guard() {}, spawn, getDirectory: async () => "fixture" });
  expect(() => handlers.get("terminal_input")!({ sender: {} }, { id: "stale", data: "fixture" })).toThrow(/Open a new terminal/);
  expect(spawn).not.toHaveBeenCalled();
});

it("DS20/21 exits once with failure on rejected, stalled or fatal shutdown", async () => {
  vi.useFakeTimers();
  try {
    for (const type of ["reject", "stall", "fatal", "normal"]) {
      const exit = vi.fn();
      const cleanup = vi.fn(async () => {
        if (type === "reject") throw new Error("fixture");
        if (type === "stall") await new Promise(() => {});
      });
      const stop = createShutdown({ cleanup, exit });
      stop(); stop(type === "fatal");
      await vi.advanceTimersByTimeAsync(1600);
      expect(cleanup).toHaveBeenCalledOnce();
      expect(exit).toHaveBeenCalledExactlyOnceWith(type === "normal" ? 0 : 1);
    }
  } finally { vi.useRealTimers(); }
});

it("DS22 recovers only actual main-frame failures, not canceled navigation or subframes", () => {
  expect(shouldRecoverLoad(-3, true)).toBe(false);
  expect(shouldRecoverLoad(-2, false)).toBe(false);
  expect(shouldRecoverLoad(-2, true)).toBe(true);
});
