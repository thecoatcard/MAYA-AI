import updater from "electron-updater";

export function startUpdates(app, ipcMain, guard, send, options = {}) {
  const enabled = app.isPackaged && (options.platform ?? process.platform) === "win32";
  const autoUpdater = enabled ? (options.autoUpdater ?? updater.autoUpdater) : null;
  let status = { state: enabled ? "idle" : "unavailable", version: app.getVersion(), checkedAt: null };
  const publish = (state, details = {}) => {
    status = { ...status, ...details, state };
    send(status);
  };
  let installTimer;
  const failInstall = () => {
    clearTimeout(installTimer);
    publish("ready", { message: "Maya AI could not restart to install the update. Save your work and try again." });
  };
  const publishDownload = (state, details) => {
    if (status.state !== "installing") publish(state, details);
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
    if (!autoUpdater || ["checking", "downloading", "ready", "installing"].includes(status.state)) return status;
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
    if (status.state !== "ready") return status;
    publish("installing", { message: null });
    installTimer = setTimeout(failInstall, 15000);
    installTimer.unref?.();
    try { autoUpdater.quitAndInstall(); } catch { if (status.state === "installing") failInstall(); }
    return status;
  });
  if (!autoUpdater) return;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowPrerelease = false;
  autoUpdater.on("error", (error) => {
    if (status.state === "installing") failInstall();
    else publish("error", { message: error.message, checkedAt: Date.now() });
  });
  autoUpdater.on("update-not-available", (value) => publishDownload("uptodate", { ...info(value), checkedAt: Date.now() }));
  autoUpdater.on("update-available", (value) => publishDownload("downloading", { ...info(value), checkedAt: Date.now(), percent: 0 }));
  autoUpdater.on("download-progress", (value) => publishDownload("downloading", { percent: Math.round(value.percent) }));
  autoUpdater.on("update-downloaded", (value) => publishDownload("ready", { ...info(value), percent: 100 }));
  void check();
  const timer = setInterval(check, 24 * 60 * 60 * 1000);
  app.once("will-quit", () => { clearInterval(timer); clearTimeout(installTimer); });
}
