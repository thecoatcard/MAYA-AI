// Sandboxed preload (must be CommonJS). Exposes a minimal bridge; nothing else leaks to the page.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("coatcard", {
  managedSession: process.argv.includes("--coatcard-managed-session"),
  /** Send one JSON-RPC line to the sidecar. */
  send: (line) => ipcRenderer.invoke("rpc_send", String(line)),
  /** Subscribe to sidecar stdout lines. Returns an unsubscribe function. */
  onLine: (cb) => {
    const h = (_e, line) => cb(line);
    ipcRenderer.on("sidecar-line", h);
    return () => ipcRenderer.removeListener("sidecar-line", h);
  },
  /** Native folder dialog (directories only). Resolves to the chosen path or null. */
  pickFolder: () => ipcRenderer.invoke("pick_folder"),
  /** Open a path inside the current workspace (executables/scripts are only revealed in the file manager). */
  openPath: (p) => ipcRenderer.invoke("open_path", String(p)),
  /** Open an http(s)/mailto link in the default browser/mail client (validated in the main process). */
  openExternal: (url) => ipcRenderer.invoke("open_external", String(url)),
  instagram: {
    open: () => ipcRenderer.invoke("instagram_open"),
    clear: () => ipcRenderer.invoke("instagram_clear"),
    onSelection: (cb) => {
      const listener = (_event, text) => cb(text);
      ipcRenderer.on("instagram_selection", listener);
      return () => ipcRenderer.removeListener("instagram_selection", listener);
    },
  },
  terminal: {
    profiles: () => ipcRenderer.invoke("terminal_profiles"),
    create: (args) => ipcRenderer.invoke("terminal_create", args),
    input: (args) => ipcRenderer.invoke("terminal_input", args),
    resize: (args) => ipcRenderer.invoke("terminal_resize", args),
    close: (id) => ipcRenderer.invoke("terminal_close", { id }),
    onEvent: (cb) => {
      const listener = (_event, payload) => cb(payload);
      ipcRenderer.on("terminal_event", listener);
      return () => ipcRenderer.removeListener("terminal_event", listener);
    },
  },
  /**
   * Secret store (Electron safeStorage, owned by the main process). A secret is never returned: status carries
   * {available, reason?, services:{gemini:{configured,count,keys:[{index,masked}],models,liveModels,decisionModel,updatedAt},
   * mail:{configured,provider,user,masked,imapHost,imapPort,smtpHost,smtpPort,updatedAt}, github|notion:{configured,masked,updatedAt}}}.
   * set/clear resolve {ok:true,status}|{ok:false,error}.
   */
  secrets: {
    status: () => ipcRenderer.invoke("secrets_status"),
    set: (req) => ipcRenderer.invoke("secrets_set", req),
    clear: (req) => ipcRenderer.invoke("secrets_clear", req),
  },
  /** AiMagic OTP login, logout, session status & live quota tracking (tokens stay in safeStorage). */
  auth: {
    status: () => ipcRenderer.invoke("auth_status"),
    checkBackendCompatibility: () => ipcRenderer.invoke("auth_check_backend_compatibility"),
    requestOtp: (req) => ipcRenderer.invoke("auth_request_otp", req),
    verifyOtp: (req) => ipcRenderer.invoke("auth_verify_otp", req),
    logout: () => ipcRenderer.invoke("auth_logout"),
    quota: (scope) => ipcRenderer.invoke("auth_quota", scope),
    liveStatus: () => ipcRenderer.invoke("auth_live_status"),
    liveEnroll: () => ipcRenderer.invoke("auth_live_enroll"),
    livePrepare: () => ipcRenderer.invoke("auth_live_prepare"),
    liveCancel: () => ipcRenderer.invoke("auth_live_cancel"),
    onRemoteLogoutWarning: (cb) => {
      const h = (_e, status) => { if (status === "unconfirmed") cb(status); };
      ipcRenderer.on("auth-remote-logout", h);
      return () => ipcRenderer.removeListener("auth-remote-logout", h);
    },
    onSessionChanged: (cb) => {
      const h = (_e, s) => cb(s);
      ipcRenderer.on("auth-session-changed", h);
      return () => ipcRenderer.removeListener("auth-session-changed", h);
    },
  },
  startup: {
    get: () => ipcRenderer.invoke("startup_get"),
    onStatus: (cb) => {
      const h = (_event, status) => cb(status);
      ipcRenderer.on("startup_status", h);
      return () => ipcRenderer.removeListener("startup_status", h);
    },
  },
  updates: {
    get: () => ipcRenderer.invoke("update_get"),
    check: () => ipcRenderer.invoke("update_check"),
    install: () => ipcRenderer.invoke("update_install"),
    onStatus: (cb) => {
      const h = (_event, status) => cb(status);
      ipcRenderer.on("update_status", h);
      return () => ipcRenderer.removeListener("update_status", h);
    },
  },
  /** Runtime versions for the About page (read-only, not secret). */
  versions: { electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node, platform: process.platform },
  /** Frameless-window controls for the custom title bar. */
  win: {
    minimize: () => ipcRenderer.invoke("win_minimize"),
    toggleMaximize: () => ipcRenderer.invoke("win_toggle_maximize"),
    close: () => ipcRenderer.invoke("win_close"),
    isMaximized: () => ipcRenderer.invoke("win_is_maximized"),
    onMaximizeChange: (cb) => {
      const h = (_e, v) => cb(!!v);
      ipcRenderer.on("win-maximize-change", h);
      return () => ipcRenderer.removeListener("win-maximize-change", h);
    },
  },
});
