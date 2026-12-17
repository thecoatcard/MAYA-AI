import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { startUpdates, releaseNotesText } from "./updates.mjs";

describe("Windows update controls", () => {
  it("checks, reports progress, and installs only a downloaded update", async () => {
    const update = Object.assign(new EventEmitter(), { checkForUpdates: vi.fn(async () => ({})), quitAndInstall: vi.fn() });
    const handlers = new Map<string, Function>();
    const ipc = { handle: (name: string, fn: Function) => handlers.set(name, fn) };
    const app = Object.assign(new EventEmitter(), { isPackaged: true, getVersion: () => "0.2.0" });
    const guard = vi.fn((event) => { if (!event.trusted) throw new Error("forbidden"); });
    const send = vi.fn();
    startUpdates(app, ipc, guard, send, { platform: "win32", autoUpdater: update });
    await Promise.resolve();
    expect(update.checkForUpdates).toHaveBeenCalledOnce();
    expect(() => handlers.get("update_get")!({ trusted: false })).toThrow("forbidden");
    handlers.get("update_install")!({ trusted: true });
    expect(update.quitAndInstall).not.toHaveBeenCalled();
    update.emit("update-available", { version: "0.3.0", files: [{ size: 123 }], releaseNotes: "<b>New</b>" });
    update.emit("download-progress", { percent: 42.4 });
    expect(handlers.get("update_get")!({ trusted: true })).toMatchObject({ state: "downloading", percent: 42, size: 123 });
    update.emit("update-downloaded", { version: "0.3.0" });
    expect(handlers.get("update_get")!({ trusted: true })).toMatchObject({ state: "ready", size: 123, notes: "New" });
    handlers.get("update_install")!({ trusted: true });
    expect(update.quitAndInstall).toHaveBeenCalledOnce();
    update.emit("update-downloaded", { version: "0.3.0" }); // late duplicate notification must not release the lock
    expect(handlers.get("update_install")!({ trusted: true })).toMatchObject({ state: "installing" });
    expect(update.quitAndInstall).toHaveBeenCalledOnce();
    update.emit("error", new Error("offline"));
    expect(handlers.get("update_get")!({ trusted: true })).toMatchObject({ state: "ready", message: expect.stringContaining("try again") });
    update.quitAndInstall.mockImplementationOnce(() => { throw new Error("mock install refusal"); });
    expect(handlers.get("update_install")!({ trusted: true })).toMatchObject({ state: "ready", message: expect.stringContaining("try again") });
    expect(update.quitAndInstall).toHaveBeenCalledTimes(2);
    app.emit("will-quit");
  });

  it("restores the action if updater never leaves the app or emits an error", async () => {
    vi.useFakeTimers();
    const update = Object.assign(new EventEmitter(), { checkForUpdates: vi.fn(async () => ({})), quitAndInstall: vi.fn() });
    const handlers = new Map<string, Function>();
    const ipc = { handle: (name: string, fn: Function) => handlers.set(name, fn) };
    const app = Object.assign(new EventEmitter(), { isPackaged: true, getVersion: () => "0.2.0" });
    try {
      startUpdates(app, ipc, () => {}, vi.fn(), { platform: "win32", autoUpdater: update });
      update.emit("update-downloaded", { version: "0.3.0" });
      handlers.get("update_install")!({});
      await vi.advanceTimersByTimeAsync(15000);
      expect(handlers.get("update_get")!({})).toMatchObject({ state: "ready", message: expect.stringContaining("try again") });
      expect(update.quitAndInstall).toHaveBeenCalledOnce();
    } finally { app.emit("will-quit"); vi.useRealTimers(); }
  });
});
