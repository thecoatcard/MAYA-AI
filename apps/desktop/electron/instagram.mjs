import { BrowserWindow, Menu, session } from "electron";
import { INSTAGRAM_MESSAGE_LIMIT } from "../shared/instagram.mjs";

const PARTITION = "persist:maya-instagram";
const INBOX = "https://www.instagram.com/direct/inbox/";

function instagramUrl(value) {
  try {
    const url = new URL(value);
    return !url.username && !url.password &&
      (url.origin === "https://www.instagram.com" || url.origin === "https://instagram.com") ? url : null;
  } catch {
    return null;
  }
}

export function registerInstagramIpc(ipcMain, guard, getAppWindow) {
  let browser;
  let storage;
  let clearing = false;

  function instagramSession() {
    if (storage) return storage;
    storage = session.fromPartition(PARTITION);
    // This partition only serves the remote Instagram window. Never install the app preload.
    storage.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
    storage.setPermissionCheckHandler(() => false);
    storage.setDevicePermissionHandler(() => false);
    storage.setDisplayMediaRequestHandler((_request, respond) => respond({}));
    storage.on("will-download", (event) => event.preventDefault());
    return storage;
  }

  ipcMain.handle("instagram_open", async (event) => {
    guard(event);
    if (clearing) throw new Error("Wait for the local Instagram session to clear.");
    if (browser && !browser.isDestroyed()) {
      if (browser.isMinimized()) browser.restore();
      browser.focus();
      return;
    }

    const window = new BrowserWindow({
      title: "Instagram · Maya AI", width: 1050, height: 780, minWidth: 420, minHeight: 480,
      webPreferences: {
        session: instagramSession(), sandbox: true, contextIsolation: true, nodeIntegration: false,
        nodeIntegrationInSubFrames: false, webSecurity: true, allowRunningInsecureContent: false,
        webviewTag: false, devTools: false, spellcheck: false,
      },
    });
    browser = window;
    window.removeMenu();
    window.on("page-title-updated", (e) => e.preventDefault());
    window.on("closed", () => { if (browser === window) browser = undefined; });
    const contents = window.webContents;
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    const restrictNavigation = (details) => {
      if (!instagramUrl(details.url)) details.preventDefault();
    };
    contents.on("will-frame-navigate", restrictNavigation);
    contents.on("will-redirect", restrictNavigation);
    contents.on("context-menu", (_event, params) => {
      const selection = params.selectionText.trim();
      const inbox = instagramUrl(params.pageURL)?.pathname.startsWith("/direct/");
      const items = [];
      if (inbox && params.frame === contents.mainFrame && selection && !params.isEditable) {
        items.push({
          label: "Draft with Maya",
          enabled: selection.length <= INSTAGRAM_MESSAGE_LIMIT,
          click() {
            const main = getAppWindow();
            if (!main || main.isDestroyed()) return;
            main.webContents.send("instagram_selection", selection);
            if (main.isMinimized()) main.restore();
            main.focus();
          },
        }, { type: "separator" });
      }
      if (params.editFlags.canCopy) items.push({ role: "copy" });
      if (params.isEditable && params.editFlags.canPaste) items.push({ role: "paste" });
      if (items.length) items.push({ type: "separator" });
      items.push(
        { label: "Back", enabled: contents.navigationHistory.canGoBack(), click: () => contents.navigationHistory.goBack() },
        { label: "Reload", click: () => contents.reload() },
        { label: "Open inbox", click: () => { void contents.loadURL(INBOX).catch(() => {}); } },
      );
      Menu.buildFromTemplate(items).popup({ window });
    });
    try {
      await window.loadURL(INBOX);
    } catch {
      // A user closing the window while it loads is normal.
      if (window.isDestroyed()) return;
      window.destroy();
      throw new Error("Instagram could not load. Check your internet connection and try again.");
    }
  });

  ipcMain.handle("instagram_clear", async (event) => {
    guard(event);
    if (clearing) throw new Error("The local Instagram session is already being cleared.");
    clearing = true;
    try {
      if (browser && !browser.isDestroyed()) browser.destroy();
      const profile = instagramSession();
      await profile.clearData();
      await profile.clearAuthCache();
      await profile.cookies.flushStore();
    } finally {
      clearing = false;
    }
  });

  return { close: () => { if (browser && !browser.isDestroyed()) browser.destroy(); } };
}
