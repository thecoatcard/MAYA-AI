import updater from "electron-updater";

export function startUpdates(app, ipcMain, guard, send, options = {}) {
  const enabled = app.isPackaged && (options.platform ?? process.platform) === "win32";
  const autoUpdater = enabled ? (options.autoUpdater ?? updater.autoUpdater) : null;
  let status = { state: enabled ? "idle" : "unavailable", version: app.getVersion(), checkedAt: null };
  const publish = (state, details = {}) => {
    status = { ...status, ...details, state };
    send(status);
  };
  const info = (value) => ({
    latest: value.version,
    ...(value.releaseDate && { releaseDate: value.releaseDate }),
    ...(value.files?.[0]?.size && { size: value.files[0].size }),
    ...(value.releaseNotes != null && {
      notes: (Array.isArray(value.releaseNotes) ? value.releaseNotes.map((n) => n.note ?? "").join("\n") : String(value.releaseNotes))
        .replace(/<[^>]*>/g, " ").slice(0, 4000),
    }),
  });
  async function check() {
    if (!autoUpdater || ["checking", "downloading", "ready"].includes(status.state)) return status;
    publish("checking", { message: null });
    try {
      const result = await autoUpdater.checkForUpdates();
      await result?.downloadPromise;
    } catch (error) {
      publish("error", { message: error.message, checkedAt: Date.now() });
    }
    return status;
  }
  ipcMain.handle("update_get", (event) => { guard(event); return status; });
  ipcMain.handle("update_check", (event) => { guard(event); return check(); });
  ipcMain.handle("update_install", (event) => {
    guard(event);
    if (status.state === "ready") autoUpdater.quitAndInstall();
  });
  if (!autoUpdater) return;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowPrerelease = false;
  autoUpdater.on("error", (error) => publish("error", { message: error.message, checkedAt: Date.now() }));
  autoUpdater.on("update-not-available", (value) => publish("uptodate", { ...info(value), checkedAt: Date.now() }));
  autoUpdater.on("update-available", (value) => publish("downloading", { ...info(value), checkedAt: Date.now(), percent: 0 }));
  autoUpdater.on("download-progress", (value) => publish("downloading", { percent: Math.round(value.percent) }));
  autoUpdater.on("update-downloaded", (value) => publish("ready", { ...info(value), percent: 100 }));
  void check();
  const timer = setInterval(check, 24 * 60 * 60 * 1000);
  app.once("will-quit", () => clearInterval(timer));
}
