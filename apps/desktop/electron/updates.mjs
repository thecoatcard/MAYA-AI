import updater from "electron-updater";

export function releaseNotesText(text) {
  const names = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return text.replace(/<!--[\s\S]*?(?:-->|$)|<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, "")
    .replace(/<\/?(?:p|div|li|ul|ol|br|h[1-6])\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (raw, entity) => {
      if (!entity.startsWith("#")) return names[entity.toLowerCase()] ?? raw;
      const code = /^#x/i.test(entity) ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      return code >= 32 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
    }).split("\n").map(line => line.trim()).filter(Boolean).join("\n").slice(0, 4000);
}

export function startUpdates(app, ipcMain, guard, send, options = {}) {
  const enabled = app.isPackaged && (options.platform ?? process.platform) === "win32";
  const autoUpdater = enabled ? (options.autoUpdater ?? updater.autoUpdater) : null;
  let status = { state: enabled ? "idle" : "unavailable", version: app.getVersion(), checkedAt: null };
  let confirmed;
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
      notes: releaseNotesText(Array.isArray(value.releaseNotes) ? value.releaseNotes.map((n) => n.note ?? "").join("\n") : String(value.releaseNotes)),
    }),
  });
  function confirm(state, value, extra = {}) {
    if (status.state === "installing") return;
    confirmed = { ...(confirmed?.latest === value.version ? confirmed : {}), ...info(value), checkedAt: Date.now() };
    status = { version: app.getVersion() };
    publish(state, { ...confirmed, ...extra });
  }
  function fail() {
    if (status.state === "error") return;
    const phase = status.state === "downloading" ? "download" : "check";
    status = { version: app.getVersion(), checkedAt: confirmed?.checkedAt ?? null };
    publish("error", { phase, ...(confirmed && { previous: confirmed }),
      message: phase === "download" ? "Update download failed. Check your connection and retry." : "Could not check for updates. Check your connection and try again." });
  }
  async function check() {
    if (!autoUpdater || ["checking", "downloading", "ready", "installing"].includes(status.state)) return status;
    status = { version: app.getVersion(), checkedAt: confirmed?.checkedAt ?? null };
    publish("checking", { ...(confirmed && { previous: confirmed }) });
    try {
      const result = await autoUpdater.checkForUpdates();
      await result?.downloadPromise;
    } catch {
      fail();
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
  autoUpdater.on("error", () => {
    if (status.state === "installing") failInstall();
    else fail();
  });
  autoUpdater.on("update-not-available", (value) => confirm("uptodate", value));
  autoUpdater.on("update-available", (value) => confirm("downloading", value, { percent: 0 }));
  autoUpdater.on("download-progress", (value) => { if (status.state === "downloading") publishDownload("downloading", { percent: Math.round(value.percent) }); });
  autoUpdater.on("update-downloaded", (value) => confirm("ready", value, { percent: 100 }));
  void check();
  const timer = setInterval(check, 24 * 60 * 60 * 1000);
  app.once("will-quit", () => { clearInterval(timer); clearTimeout(installTimer); });
}
