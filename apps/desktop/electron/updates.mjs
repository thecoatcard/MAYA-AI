import updater from "electron-updater";

export function startUpdates(app) {
  if (!app.isPackaged || process.platform !== "win32") return;

  const { autoUpdater } = updater;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowPrerelease = false;
  autoUpdater.on("error", (error) => console.warn("Maya AI update failed:", error.message));

  const check = () => {
    void autoUpdater.checkForUpdates().then((update) => update?.downloadPromise).catch(() => {
      // The updater emits an error event also. A failed check must not interrupt the app.
    });
  };
  void check();
  const timer = setInterval(check, 24 * 60 * 60 * 1000);
  app.once("will-quit", () => clearInterval(timer));
}
