// Electron main process: window + hardened session + Node sidecar (newline-delimited JSON-RPC over stdio).
import { app, BrowserWindow, Menu, ipcMain, session, protocol, net, dialog, shell, screen, safeStorage } from "electron";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { startUpdates } from "./updates.mjs";
import { checkProductWorkspace } from "./productSmoke.mjs";
import { superviseSidecar, createWindowRecovery, writeSidecarLine, shouldRecoverLoad, forwardCurrentLine, rejectOwnedCalls } from "./sidecarStartup.mjs";
import { resolveAppFile } from "./appPath.mjs";
import { classifyOpen, classifyExternalUrl, MAX_PATH } from "./openPolicy.mjs";
import { loadState, saveState, fitNormalBounds, exceedsWorkArea, MIN_WIDTH, MIN_HEIGHT } from "./windowState.mjs";
import { applyPayload, createSecretStore } from "./secretStore.mjs";
import { registerTerminalIpc } from "./terminal.mjs";
import { registerInstagramIpc } from "./instagram.mjs";
import { registerSecretsIpc } from "./secretsIpc.mjs";
import { registerAuthIpc } from "./authIpc.mjs";
import { nativeLiveController, nativeLiveVault } from "./nativeLive.mjs";
import { managedAuthValues, sidecarRuntimeEnv } from "../shared/packagedRuntime.mjs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = (!app.isPackaged && process.env.COATCARD_DESKTOP_DIR) || path.join(here, "..");
const distDir = path.resolve(desktopDir, "dist");
const MAX_LINE = 24 * 1024 * 1024; // one JSON-RPC line from the renderer (chat.send with 4 images of 5 MB; equals MAX_LINE in sidecar/rpc.ts)
const devUrl = app.isPackaged ? "" : process.env.VITE_DEV_SERVER_URL || "";
const PROD_ORIGIN = "app://coatcard";
const appOrigin = devUrl ? new URL(devUrl).origin : PROD_ORIGIN;
// NB: URL.origin is the string "null" for custom schemes like app://, so compare scheme + host for those.
const isAppUrl = (url) => {
  const u = new URL(url);
  return devUrl ? u.origin === appOrigin : u.protocol === "app:" && u.host === "coatcard";
};
const smoke = process.env.COATCARD_SMOKE === "1";
const offlineSmoke = smoke && process.env.COATCARD_SMOKE_OFFLINE === "1";
const productSmoke = smoke && process.env.COATCARD_SMOKE_PRODUCT_ONLY === "1";
if (productSmoke && !offlineSmoke) throw new Error("Product smoke requires an offline isolated profile.");
if (offlineSmoke) {
  const dir = process.env.COATCARD_SMOKE_USER_DATA;
  if (!dir || !path.isAbsolute(dir)) throw new Error("Offline package smoke requires an isolated userData directory");
  app.setPath("userData", dir);
  app.commandLine.appendSwitch("disable-background-networking");
}
const isDurablePilotLaunch = process.env.COATCARD_DESKTOP_DURABLE_PILOT === "1"
  && (process.env.COATCARD_DESKTOP_FILE_PILOT === "1" || process.env.COATCARD_DESKTOP_VOICE_FILE_PILOT === "1");
const WINDOW_TITLE = "Maya AI";

protocol.registerSchemesAsPrivileged([
  { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

// ---- sidecar ----
let child = null;
let win = null;
let quitting = false;
const lineListeners = new Set(); // main-process listeners (smoke test)
const pendingCalls = new Map();

// Requests the main process makes itself use string ids "m:<n>"; their responses never reach the renderer.
const MAIN_ID = /^\{"id":"m:/;
function emitLine(line) {
  for (const l of lineListeners) l(line);
  if (MAIN_ID.test(line)) return;
  sendToWindow("sidecar-line", line);
}
let mainCallSeq = 0;
/** Ask the sidecar something on the main process' own behalf (e.g. the current workspace). */
function sidecarCall(method, params = {}, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    if (!child || !child.stdin.writable) return reject(new Error("sidecar not running"));
    const owner = child;
    const id = `m:${++mainCallSeq}`;
    const done = (fn, v) => { clearTimeout(t); lineListeners.delete(h); pendingCalls.delete(id); fn(v); };
    const t = setTimeout(() => done(reject, new Error("sidecar timeout")), timeoutMs);
    const h = (line) => {
      if (child !== owner || !MAIN_ID.test(line)) return;
      let m; try { m = JSON.parse(line); } catch { return; }
      if (m.id !== id) return;
      if (m.error) done(reject, new Error(String(m.error))); else done(resolve, m.result);
    };
    lineListeners.add(h);
    pendingCalls.set(id, { owner, reject: () => done(reject, new Error("Desktop service disconnected.")) });
    try { writeSidecarLine(owner, JSON.stringify({ id, method, params }) + "\n", MAX_LINE + 1); }
    catch (error) { done(reject, error); }
  });
}
function emitError(message) {
  emitLine(JSON.stringify({ event: "error", data: { message } }));
}

function sidecarWrite(obj) {
  const owner = child;
  if (!owner) return;
  try { writeSidecarLine(owner, JSON.stringify(obj) + "\n", MAX_LINE + 1); }
  catch { if (obj.method === "client.gone") try { owner.kill(); } catch { /* already closed */ } }
}

function sendToWindow(channel, data) {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed() && !win.webContents.isCrashed()) {
    try { win.webContents.send(channel, data); } catch { /* renderer navigated or closed */ }
  }
}

function createSidecar() {
  const executable = app.isPackaged ? process.execPath : "node";
  const c = spawn(executable, ["--import", "tsx", "sidecar/server.ts"], {
    cwd: desktopDir,
    env: { ...sidecarRuntimeEnv(process.env, app.isPackaged), ...(app.isPackaged ? { ELECTRON_RUN_AS_NODE: "1" } : {}), COATCARD_USER_DATA: app.getPath("userData"), COATCARD_NATIVE_DESKTOP: "1", COATCARD_DESKTOP_DURABLE_PILOT: isDurablePilotLaunch ? "1" : "0" }, // recent-folders list lives there
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
    shell: false,
  });
  return c;
}

const startup = superviseSidecar({
  spawn: createSidecar,
  attach(c) {
    child = c;
    c.stdin.on("error", () => {});
    createInterface({ input: c.stdout }).on("line", (line) => forwardCurrentLine(c, () => child, emitLine, line));
  },
  initialize(c) {
    const env = managedAuthValues(applyPayload(store()), app.isPackaged);
    return sidecarCall("secrets.apply", { env }, 8000).then((result) => {
      if (child === c && Number.isSafeInteger(result?.applied) && result.applied >= 0) lastLegacyBearer = env.AIMAGIC_TOKEN;
      return result;
    });
  },
  retire(c) {
    if (child === c) child = null;
    rejectOwnedCalls(pendingCalls, c);
    try { c.kill(); } catch { /* it already exited or never launched */ }
    emitLine(JSON.stringify({ event: "sidecar.disconnected", data: {} }));
  },
  publish: (status) => sendToWindow("startup_status", status),
  reconnected() {
    if (isDurablePilotLaunch) emitLine(JSON.stringify({ event: "sidecar.reconnected", data: {} }));
  },
});

// ---- secrets: encrypted store (safeStorage) owned by this process; the sidecar only ever receives them as env values ----
let secretStore;
const store = () => (secretStore ??= createSecretStore({ file: path.join(app.getPath("userData"), "secrets.json"), safeStorage }));
// Only the main frame of our own window, loaded from our own origin, may talk to the sidecar.
function trustedSender(e) {
  if (!win || win.isDestroyed() || e.sender !== win.webContents) return false;
  const f = e.senderFrame;
  if (!f || f !== win.webContents.mainFrame) return false;
  try { return isAppUrl(f.url); } catch { return false; }
}

ipcMain.handle("rpc_send", async (e, line) => {
  if (!trustedSender(e)) throw new Error("forbidden");
  if (typeof line !== "string" || line.length > MAX_LINE) throw new Error("bad line");
  let message; try { message = JSON.parse(line); } catch { throw new Error("bad line"); }
  if (!message || typeof message !== "object" || Array.isArray(message)) throw new Error("bad line");
  if (typeof message.id === "string" && message.id.startsWith("m:") || message.method === "voice.identity") throw new Error("reserved main message");
  if (authSidecarSyncPending) throw new Error("AiMagic connection sync is pending.");
  const authRevision = authSidecarRevision;
  const launched = child;
  if (!(await startup.waitReady()) || child !== launched || quitting || !child?.stdin.writable) throw new Error("Desktop service is not ready. Try again once it reconnects.");
  if (!trustedSender(e)) throw new Error("forbidden");
  if (authSidecarSyncPending || authRevision !== authSidecarRevision) throw new Error("AiMagic connection changed. Try again once it syncs.");
  writeSidecarLine(launched, line.replace(/[\r\n]+/g, " ") + "\n", MAX_LINE + 1);
});

// ---- window controls, folder picker, open-path (all sender-validated, inputs capped) ----
const guard = (e) => { if (!trustedSender(e)) throw new Error("forbidden"); };
ipcMain.handle("startup_get", (e) => { guard(e); return startup.get(); });
const instagram = registerInstagramIpc(ipcMain, guard, () => win);
const terminals = registerTerminalIpc({ ipcMain, guard, getDirectory: async () => {
  try { return (await sidecarCall("workspace.get", {}, 3000)).cwd; }
  catch { return app.getPath("home"); }
} });
const nativeLive = nativeLiveController({
  auth: () => managedAuthValues(store().env(), app.isPackaged),
  vault: {
    available: () => voiceVault().available(),
    ensureWritable: () => voiceVault().ensureWritable(),
    load: () => voiceVault().load(),
    save: (value) => voiceVault().save(value),
    clear: () => voiceVault().clear(),
  },
  async confirm(message) {
    const choice = await dialog.showMessageBox(win, { type: "warning", title: "Enable AiMagic Live",
      message, detail: "Text Chat on this device will stay signed in. Continue only if you want to enable voice here.",
      buttons: ["Cancel", "Enable Live Voice"], defaultId: 0, cancelId: 0, noLink: true });
    return choice.response === 1;
  },
  deliver: async (identity) => {
    const launched = child;
    const authRevision = authSidecarRevision;
    if (authSidecarSyncPending || !(await startup.waitReady()) || child !== launched || quitting ||
        authSidecarSyncPending || authRevision !== authSidecarRevision) throw new Error("The local voice connection is not ready.");
    return sidecarCall("voice.identity", { identity }, 3500);
  },
  platform: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux",
  version: app.getVersion(),
});
const voiceVault = () => nativeLiveVault({ file: path.join(app.getPath("userData"), "native-live.vault"), safeStorage });
let lastLegacyBearer;
let authSidecarSyncPending = false;
let authSidecarRevision = 0;
const applyStoredSecrets = async () => {
  const launched = child;
  if (!(await startup.waitReady()) || child !== launched || quitting) throw new Error("The desktop service is not ready.");
  const env = managedAuthValues(applyPayload(store()), app.isPackaged);
  if (lastLegacyBearer !== env.AIMAGIC_TOKEN) {
    lastLegacyBearer = env.AIMAGIC_TOKEN;
    await nativeLive.invalidate().catch(() => {});
  }
  if (child !== launched || quitting) throw new Error("The desktop service changed during connection sync.");
  return sidecarCall("secrets.apply", { env }, 8000);
};
ipcMain.handle("auth_live_status", (e) => { guard(e); return nativeLive.status(); });
ipcMain.handle("auth_live_enroll", (e) => { guard(e); return nativeLive.enroll(); });
ipcMain.handle("auth_live_cancel", async (e) => { guard(e); await nativeLive.invalidate().catch(() => {}); });
ipcMain.handle("auth_live_prepare", async (e) => {
  guard(e);
  if (authSidecarSyncPending) return { ok: false, error: "AiMagic connection sync is pending." };
  const authRevision = authSidecarRevision;
  const prepared = await nativeLive.prepare();
  if (!trustedSender(e) || authSidecarSyncPending || authRevision !== authSidecarRevision) {
    await nativeLive.invalidate().catch(() => {});
    return { ok: false, error: "Voice start was cancelled." };
  }
  return prepared;
});
registerSecretsIpc({ ipcMain, guard, store: { status: () => store().status(), set: (s, f) => store().set(s, f), clear: (s) => store().clear(s) }, apply: applyStoredSecrets });
registerAuthIpc({
  ipcMain,
  guard,
  packaged: app.isPackaged,
  store: { status: () => store().status(), env: () => store().env(), set: (s, f) => store().set(s, f), clear: (s) => store().clear(s) },
  apply: async () => {
    authSidecarRevision++;
    authSidecarSyncPending = true;
    const ack = await applyStoredSecrets();
    if (!Number.isSafeInteger(ack?.applied) || ack.applied < 0) throw new Error("AiMagic connection sync was not acknowledged.");
    authSidecarSyncPending = false;
  },
  notifySession: (s) => sendToWindow("auth-session-changed", s),
});
ipcMain.handle("win_minimize", (e) => { guard(e); win?.minimize(); });
ipcMain.handle("win_toggle_maximize", (e) => { guard(e); if (!win) return; if (win.isMaximized()) win.unmaximize(); else win.maximize(); });
ipcMain.handle("win_close", (e) => { guard(e); win?.close(); });
ipcMain.handle("win_is_maximized", (e) => { guard(e); return !!win && win.isMaximized(); });

let pickerOpen = false;
ipcMain.handle("pick_folder", async (e) => {
  guard(e);
  if (pickerOpen || !win) return null;
  pickerOpen = true;
  try {
    const r = await dialog.showOpenDialog(win, { properties: ["openDirectory"] });
    return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
  } finally { pickerOpen = false; }
});

ipcMain.handle("open_path", async (e, p) => {
  guard(e);
  if (typeof p !== "string" || !p || p.length > MAX_PATH) throw new Error("bad path");
  const ws = await sidecarCall("workspace.get");
  let target;
  try { target = classifyOpen(ws.cwd, p); } catch { throw new Error("path not allowed"); } // realpath containment in the CURRENT workspace
  if (target.action === "reveal") { shell.showItemInFolder(target.path); return; }
  const err = await shell.openPath(target.path);
  if (err) throw new Error("could not open");
});

ipcMain.handle("open_external", async (e, url) => {
  guard(e);
  let href;
  try { href = classifyExternalUrl(url); } catch { throw new Error("url not allowed"); }
  await shell.openExternal(href);
});

// ---- security ----
function csp() {
  if (devUrl) {
    const ws = appOrigin.replace(/^http/, "ws");
    return `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self' ${ws}; img-src 'self' data: https://logos.composio.dev; media-src 'self' blob:; worklet-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
  }
  return "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: https://logos.composio.dev; media-src 'self' blob:; worklet-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
}

function hardenSession(ses) {
  const fromApp = (wc, origin) => {
    try { return isAppUrl(origin || wc?.getURL() || ""); } catch { return false; }
  };
  ses.setPermissionRequestHandler((wc, permission, cb, details) =>
    cb(permission === "media" && fromApp(wc, details?.requestingUrl)));
  ses.setPermissionCheckHandler((wc, permission, origin) => permission === "media" && fromApp(wc, origin));
  ses.setDevicePermissionHandler(() => false);
  if (offlineSmoke) ses.webRequest.onBeforeRequest((request, callback) => {
    callback({ cancel: /^(?:https?|wss?):/i.test(request.url) });
  });
  ses.webRequest.onHeadersReceived((d, cb) => {
    cb({ responseHeaders: { ...d.responseHeaders, "Content-Security-Policy": [csp()] } });
  });
}

const stateFile = () => path.join(app.getPath("userData"), "window-state.json");

/**
 * Windows only. A frameless (thick-frame) window that is maximised should fill the display's WORK AREA (the screen minus the
 * taskbar). When Windows/Electron hands it a larger rectangle it covers the taskbar and pushes the status bar off screen, so:
 * if the maximised bounds stick out past the work area by more than the invisible sizing border, set them to the work area
 * (the window stays maximised, so the restore button and double-click on the title bar keep working). Never touches fullscreen,
 * minimised, snapped (not "maximised") or normal windows. `exceedsWorkArea` is pure (windowState.mjs, unit tested).
 */
function fitMaximizedToWorkArea(w) {
  if (process.platform !== "win32" || !w || w.isDestroyed() || w.isFullScreen() || w.isMinimized() || !w.isMaximized()) return;
  try {
    const b = w.getBounds();
    const wa = screen.getDisplayMatching(b).workArea;
    if (exceedsWorkArea(b, wa)) w.setBounds({ x: wa.x, y: wa.y, width: wa.width, height: wa.height });
  } catch { /* best effort: never break the window over a layout nicety */ }
}

function createWindow() {
  const primary = screen.getPrimaryDisplay();
  const st = loadState(stateFile(), [primary.workArea, ...screen.getAllDisplays().filter(d => d.id !== primary.id).map(d => d.workArea)]);
  win = new BrowserWindow({
    width: st.width, height: st.height, x: st.x, y: st.y, minWidth: Math.min(MIN_WIDTH, st.width), minHeight: Math.min(MIN_HEIGHT, st.height),
    // Single custom title bar drawn by the renderer: no native caption, no duplicate caption buttons, no menu bar.
    // (Not resizable:false / thickFrame:false, so edge-resize and Windows snap keep working.)
    frame: false, autoHideMenuBar: true, backgroundColor: "#0a0e1b" /* = coatcard-dark surface.base (src/themes/coatcard-dark.json) */,
    show: !smoke, title: WINDOW_TITLE, icon: path.join(here, "icon.png"),
    webPreferences: {
      preload: path.join(here, "preload.cjs"),
      additionalArguments: app.isPackaged ? ["--coatcard-managed-session"] : [],
      contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true,
      webviewTag: false, allowRunningInsecureContent: false, nodeIntegrationInSubFrames: false,
      devTools: !app.isPackaged, // no DevTools in a packaged build
    },
  });
  win.on("page-title-updated", (e) => e.preventDefault());
  win.removeMenu();
  win.setMenuBarVisibility(false);
  if (st.maximized) win.maximize();
  const w = win;
  let timer;
  const persist = () => {
    if (w.isDestroyed()) return;
    const b = w.getNormalBounds(); // un-maximized geometry
    saveState(stateFile(), { ...b, maximized: w.isMaximized() });
  };
  const later = () => { clearTimeout(timer); timer = setTimeout(persist, 400); };
  for (const ev of ["resize", "move"]) w.on(ev, later);
  const maxChange = () => { if (!w.isDestroyed()) w.webContents.send("win-maximize-change", w.isMaximized()); later(); };
  w.on("maximize", () => { maxChange(); fitMaximizedToWorkArea(w); });
  w.on("unmaximize", maxChange);
  // Maximised frameless windows can come out larger than the work area on Windows (taskbar covered, status bar off screen):
  // re-check after every resize while maximised, after the window is shown, and when the display layout changes.
  w.on("resize", () => fitMaximizedToWorkArea(w));
  w.once("show", () => fitMaximizedToWorkArea(w));
  let topologyPending = false;
  const onMetrics = () => {
    if (w.isDestroyed() || w.isFullScreen()) return;
    if (w.isMinimized()) { topologyPending = true; return; }
    topologyPending = false;
    if (w.isMaximized()) { fitMaximizedToWorkArea(w); return; }
    const bounds = w.getBounds();
    const area = screen.getDisplayMatching(bounds).workArea;
    w.setMinimumSize(Math.min(MIN_WIDTH, area.width), Math.min(MIN_HEIGHT, area.height));
    // Existing snapped windows that already fit are not resized on topology changes.
    const fit = fitNormalBounds(bounds, area);
    if (fit) w.setBounds(fit);
  };
  for (const event of ["display-metrics-changed", "display-removed", "display-added"]) screen.on(event, onMetrics);
  w.on("restore", () => { if (topologyPending) onMetrics(); });
  w.on("closed", () => { for (const event of ["display-metrics-changed", "display-removed", "display-added"]) screen.removeListener(event, onMetrics); });
  w.on("close", () => { clearTimeout(timer); persist(); });
  const wc = win.webContents;
  if (!app.isPackaged) {
    // The menu is gone, so keep DevTools reachable in dev builds only.
    wc.on("before-input-event", (e, i) => {
      if (i.type === "keyDown" && (i.key === "F12" || (i.control && i.shift && i.key.toLowerCase() === "i"))) { wc.toggleDevTools(); e.preventDefault(); }
    });
  }
  wc.setWindowOpenHandler(() => ({ action: "deny" }));
  const sameOrigin = (url) => { try { return isAppUrl(url); } catch { return false; } };
  wc.on("will-navigate", (e, url) => { if (!sameOrigin(url)) e.preventDefault(); });
  wc.on("will-redirect", (e, url) => { if (!sameOrigin(url)) e.preventDefault(); });
  wc.on("did-start-navigation", (d) => { if (d.isMainFrame && !d.isSameDocument) terminals.closeAll(); });
  const url = devUrl || `${PROD_ORIGIN}/index.html`;
  const recover = createWindowRecovery({
    usable: () => !smoke && !quitting && !w.isDestroyed(),
    prompt: () => dialog.showMessageBox(w, { type: "error", title: WINDOW_TITLE,
      message: "The Maya AI window stopped responding or could not load.",
      detail: "Reload the app window to recover. Interrupted actions will not be retried automatically.",
      buttons: ["Reload window", "Close app"], defaultId: 0, cancelId: 1, noLink: true }),
    reload: () => w.loadURL(url),
    close: () => w.close(),
  });
  wc.on("render-process-gone", () => { terminals.closeAll(); sidecarWrite({ method: "client.gone" }); void recover(); });
  wc.on("will-attach-webview", (e) => e.preventDefault());
  wc.on("did-fail-load", (_e, code, desc, _url, isMainFrame) => {
    if (shouldRecoverLoad(code, isMainFrame)) { emitError("The Maya AI window could not load."); void recover(); }
  });
  void w.loadURL(url).catch(() => {});
  win.on("closed", () => { terminals.closeAll(); win = null; instagram.close(); sidecarWrite({ method: "client.gone" }); }); // pending permission cards => deny
  return win;
}

// ---- smoke test: COATCARD_SMOKE=1 loads the window, checks the bridge, does a sidecar RPC, exits 0/1 ----
async function runSmoke() {
  const fail = (m) => { console.error("SMOKE FAIL:", m); app.exit(1); };
  const timer = setTimeout(() => fail("timeout"), 45000);
  try {
    await new Promise((r) => win.webContents.once("did-finish-load", r));
    const info = await win.webContents.executeJavaScript(
      `({ bridge: typeof window.coatcard?.send + "/" + typeof window.coatcard?.onLine, node: typeof require, root: !!document.getElementById("root"), url: location.href })`);
    console.log("SMOKE window:", JSON.stringify(info));
    if (info.bridge !== "function/function" || info.node !== "undefined" || !info.root) return fail("bridge/isolation check");
    const rpc = (method, params) => win.webContents.executeJavaScript(`new Promise((resolve) => {
      const id = ${JSON.stringify("s" + Math.random().toString(36).slice(2))};
      const t = setTimeout(() => { off(); resolve({ error: "timeout" }); }, 15000);
      const off = window.coatcard.onLine((l) => { const m = JSON.parse(l); if (m.id === id) { clearTimeout(t); off(); resolve(m); } });
      window.coatcard.send(JSON.stringify({ id, method: ${JSON.stringify(method)}, params: ${JSON.stringify(params ?? {})} }));
    })`);
    if (productSmoke) {
      console.log(await checkProductWorkspace(rpc, { legacy: process.env.COATCARD_SMOKE_LEGACY_FIXTURE === "1" }));
      clearTimeout(timer);
      app.exit(0);
      return;
    }
    const api = await win.webContents.executeJavaScript(
      `({ pick: typeof window.coatcard.pickFolder, open: typeof window.coatcard.openPath, ext: typeof window.coatcard.openExternal, win: ["minimize","toggleMaximize","close","isMaximized","onMaximizeChange"].map((k) => typeof window.coatcard.win?.[k]).join(","), versions: ["electron","chrome","node"].map((k) => typeof window.coatcard.versions?.[k]).join(",") })`);
    console.log("SMOKE api:", JSON.stringify(api));
    if (api.pick !== "function" || api.open !== "function" || api.ext !== "function" || api.win !== "function,function,function,function,function" || api.versions !== "string,string,string") return fail("preload API shape");
    const updateStatus = await win.webContents.executeJavaScript("window.coatcard.updates.get()");
    if (!updateStatus || typeof updateStatus.version !== "string" || typeof updateStatus.state !== "string") return fail("update status bridge");
    console.log("SMOKE updates: bridge checked");
    if (app.isPackaged && typeof createRequire(import.meta.url)("node-pty").spawn !== "function") return fail("packaged terminal module");
    // Frameless + no menu: content area equals the window bounds, and no application/window menu exists.
    const b = win.getBounds(), c = win.getContentBounds();
    console.log("SMOKE chrome:", JSON.stringify({ bounds: [b.width, b.height], content: [c.width, c.height], menu: Menu.getApplicationMenu() === null, menuBar: win.isMenuBarVisible(), title: win.getTitle() }));
    // A native caption adds >= ~39 px of height. A frameless Windows window still reports ~16x17 px of invisible resize
    // borders in getBounds(), so only the height difference tells the two apart.
    if (b.height - c.height > 24) return fail("native frame still present");
    if (Menu.getApplicationMenu() !== null || win.isMenuBarVisible()) return fail("menu bar present");
    if (win.getTitle() !== WINDOW_TITLE) return fail("window title");
    const maxed = await win.webContents.executeJavaScript("window.coatcard.win.isMaximized()");
    if (typeof maxed !== "boolean") return fail("win.isMaximized");
    // Maximise (window is hidden in smoke mode): a maximised frameless window must stay inside the display work area, and restore must work.
    win.maximize(); await new Promise((r) => setTimeout(r, 500));
    const wa = screen.getDisplayMatching(win.getBounds()).workArea;
    console.log("SMOKE maximize:", JSON.stringify({ maximized: win.isMaximized(), bounds: win.getBounds(), workArea: wa }));
    if (win.isMaximized() && exceedsWorkArea(win.getBounds(), wa)) return fail("maximised window covers the taskbar");
    win.unmaximize(); await new Promise((r) => setTimeout(r, 300));
    if (win.isMaximized()) return fail("window did not restore");
    // openPath must refuse anything outside the workspace (renderer-supplied path).
    const esc = await win.webContents.executeJavaScript(`Promise.all([window.coatcard.openPath("C:/Windows/System32/cmd.exe"), window.coatcard.openPath("../../..")].map((p) => p.then(() => "opened", () => "refused"))).then((r) => r.join())`);
    if (esc !== "refused,refused") return fail("openPath escaped the workspace: " + esc);
    const bad = await win.webContents.executeJavaScript(`Promise.all(["file:///C:/Windows/System32/cmd.exe", "javascript:alert(1)", "https://user:pw@example.com/"].map((u) => window.coatcard.openExternal(u).then(() => "opened", () => "refused"))).then((r) => r.join())`);
    if (bad !== "refused,refused,refused") return fail("openExternal accepted a bad url: " + bad);
    const ws = await rpc("workspace.get");
    console.log("SMOKE workspace.get:", JSON.stringify(ws.result)?.slice(0, 200));
    if (!ws.result || typeof ws.result.cwd !== "string" || !Array.isArray(ws.result.recent)) return fail("workspace.get");
    const sl = await rpc("sessions.list");
    console.log("SMOKE sessions.list:", JSON.stringify(sl.result)?.slice(0, 120));
    if (!Array.isArray(sl.result)) return fail("sessions.list");
    // Secrets: IPC is sender-validated and strict; a renderer can neither read a secret nor push one into the sidecar.
    const sec = await win.webContents.executeJavaScript(`(async () => { const s = window.coatcard.secrets; const st = await s.status(); const bad = await s.set({ service: "nope", fields: {} }); const extra = await s.set({ service: "github", fields: { token: "x" } }); return { shape: ["status","set","clear"].map((k) => typeof s[k]).join(), available: typeof st.available, hasServices: typeof st.services, bad, extra }; })()`);
    console.log("SMOKE secrets:", JSON.stringify(sec));
    if (sec.shape !== "function,function,function" || sec.available !== "boolean" || sec.bad.ok !== false || sec.extra.ok !== false) return fail("secrets IPC");
    const apply = await rpc("secrets.apply", { env: { GITHUB_TOKEN: "ghp_" + "z".repeat(36) } }); // a renderer-sent line has no "m:" id
    if (!apply.error) return fail("renderer could push secrets.apply");
    const web = await rpc("secrets.status");
    if (!web.result || web.result.available !== false) return fail("secrets.status rpc fallback");
    if (process.env.COATCARD_SMOKE_SECRETS === "1") { // opt-in end to end check (run with --user-data-dir=<temp dir>): store -> sidecar sees it (masked) -> clear
      const fake = "ghp_" + "s".repeat(36);
      const e2e = await win.webContents.executeJavaScript(`(async () => { const s = window.coatcard.secrets; const st0 = await s.status(); if (!st0.available) return { skipped: st0.reason }; const set = await s.set({ service: "github", fields: { token: ${JSON.stringify(fake)} } }); return { set }; })()`);
      console.log("SMOKE secrets e2e (set):", JSON.stringify(e2e));
      if (!e2e.skipped) {
        const after = (await rpc("connections.status")).result.find((c) => c.id === "github");
        const cleared = await win.webContents.executeJavaScript(`window.coatcard.secrets.clear({ service: "github" })`);
        const gone = (await rpc("connections.status")).result.find((c) => c.id === "github");
        console.log("SMOKE secrets e2e:", JSON.stringify({ after, cleared: cleared.ok, gone }));
        if (JSON.stringify([e2e, after, cleared, gone]).includes(fake)) return fail("secret leaked to the renderer");
        if (!e2e.set.ok || after.source !== "app" || after.masked !== "gh***ss" || cleared.ok !== true || gone.source === "app") return fail("secrets e2e");
      }
    }
    const cs = await rpc("connections.status");
    console.log("SMOKE connections.status:", JSON.stringify(cs.result));
    if (!Array.isArray(cs.result) || cs.result.length !== 4 || /AIza|AQ\.|ghp_|ntn_/.test(JSON.stringify(cs.result))) return fail("connections.status");
    if (offlineSmoke) {
      if (cs.result.some((c) => c.configured)) return fail("offline smoke found a configured connector");
      const guarded = process.env.COATCARD_DESKTOP_GUARDED_WORKERS === "1";
      const worker = (await rpc("agents.workerPolicy")).result;
      const expected = guarded ? ["read_file"] : [];
      if (!worker || worker.enabled !== guarded || JSON.stringify(worker.tools) !== JSON.stringify(expected)) {
        return fail("guarded worker capability mismatch");
      }
      const recovery = (await rpc("chat.filePilot.recovery")).result;
      if (!recovery || recovery.enabled !== false || recovery.blocked !== false || !Array.isArray(recovery.attempts) || recovery.attempts.length) {
        return fail("durable pilot must be disabled in packaging smoke");
      }
      const blockedLive = await rpc("voice.start", {});
      if (!String(blockedLive.error ?? "").startsWith("AiMagic Live isn’t available in this build.")) return fail("Voice without AiMagic enrollment must fail closed");
      const undo = await rpc("chat.filePilot.undo", { id: "fixture-no-receipt" });
      if (!/unknown method/i.test(String(undo.error ?? ""))) return fail("retired file restore RPC must be unavailable");
      console.log(`SMOKE offline capabilities: workers=${guarded ? "read_file" : "off"}; file pilots=off`);
    }
    const reviewed = await rpc("composio.reviewed");
    if (!Array.isArray(reviewed.result)) return fail("composio.reviewed bridge");
    if (!cs.result.find((c) => c.id === "aimagic")?.configured) {
      const catalog = await rpc("composio.toolkits");
      if (!/sign in to aimagic/i.test(String(catalog.error ?? ""))) return fail("composio.toolkits signed-out gate");
    }
    if (process.env.COATCARD_SMOKE_COMPOSIO_LIVE === "1") {
      if (!cs.result.find((c) => c.id === "aimagic")?.configured) return fail("live Composio smoke needs AiMagic sign-in");
      const catalog = await rpc("composio.toolkits", { search: "hackernews" });
      if (catalog.error || !catalog.result?.items?.some((item) => item.slug === "hackernews" && item.isNoAuth))
        return fail("live Composio catalog through packaged bridge");
      console.log("SMOKE composio live: catalog checked");
    }
    console.log("SMOKE composio: bridge checked");
    // Reserved main-process ids must be rejected.
    const spoof = await win.webContents.executeJavaScript(`window.coatcard.send(JSON.stringify({ id: "m:1", method: "workspace.get" })).then(() => "sent", () => "refused")`);
    if (spoof !== "refused") return fail("reserved id accepted");
    // Round trip with the model (needs GEMINI_API_KEYS; skipped when no key is configured).
    if (cs.result.find((c) => c.id === "gemini")?.configured) {
      const res = await win.webContents.executeJavaScript(`new Promise((resolve) => {
        let ack = null; const seen = [];
        const done = () => { off(); resolve({ ack, seen }); };
        const t = setTimeout(done, 25000);
        const off = window.coatcard.onLine((l) => { const m = JSON.parse(l);
          if (m.id === 4242) ack = m;
          else if (m.event === "text" || m.event === "error") { seen.push(m.event + ":" + JSON.stringify(m.data).slice(0, 120)); if (ack) { clearTimeout(t); done(); } } });
        window.coatcard.send(JSON.stringify({ id: 4242, method: "chat.send", params: { text: "Reply with the single word: pong" } }));
      })`);
      console.log("SMOKE ack:", JSON.stringify(res.ack), "events:", JSON.stringify(res.seen));
      if (!res.ack || !res.ack.result) return fail("no chat.send ack");
    } else console.log("SMOKE: no Gemini key configured, skipping chat round trip");
    clearTimeout(timer);
    app.exit(0);
  } catch (e) { fail(String(e)); }
}

app.whenReady().then(() => {
  Menu.setApplicationMenu(null); // no File/Edit/View/Window menu bar
  if (!devUrl) {
    protocol.handle("app", (req) => {
      const notFound = () => new Response("not found", { status: 404 });
      const file = resolveAppFile(distDir, req.url);
      if (!file) return notFound();
      return net.fetch(pathToFileURL(file).toString()).then((r) => {
        const h = new Headers(r.headers);
        h.set("Content-Security-Policy", csp());
        h.set("X-Content-Type-Options", "nosniff");
        return new Response(r.body, { status: r.status, headers: h });
      });
    });
  }
  app.on("web-contents-created", (_e, contents) => {
    // Belt and braces for any web contents ever created (none besides our window expected).
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-attach-webview", (ev) => ev.preventDefault());
  });
  hardenSession(session.defaultSession);
  startup.start();
  createWindow();
  startUpdates(app, ipcMain, guard, (status) => sendToWindow("update_status", status),
    offlineSmoke ? { platform: "offline-smoke" } : {});
  if (smoke) runSmoke();
});

app.on("window-all-closed", () => app.quit());
app.on("before-quit", (event) => {
  terminals.closeAll();
  if (quitting) {
    if (child) event.preventDefault();
    return;
  }
  quitting = true;
  startup.stop();
  const sidecar = child;
  if (!sidecar) return;
  event.preventDefault();
  const finish = () => {
    clearTimeout(timer);
    if (child === sidecar) child = null;
    app.quit();
  };
  const timer = setTimeout(() => {
    sidecar.removeListener("close", finish);
    sidecar.kill();
    finish();
  }, 2000);
  sidecar.once("close", finish);
  sidecar.stdin.end();
});
