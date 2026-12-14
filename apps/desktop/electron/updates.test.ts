import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { startUpdates } from "./updates.mjs";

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
    expect(handlers.get("update_get")!({ trusted: true })).toMatchObject({ state: "ready", size: 123, notes: " New " });
    handlers.get("update_install")!({ trusted: true });
    expect(update.quitAndInstall).toHaveBeenCalledOnce();
    update.emit("error", new Error("offline"));
    expect(handlers.get("update_get")!({ trusted: true })).toMatchObject({ state: "error", message: "offline" });
    app.emit("will-quit");
  });
});
