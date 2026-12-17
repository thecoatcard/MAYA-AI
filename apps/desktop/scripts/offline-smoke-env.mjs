// Allow only the operating-system variables needed to start Electron and its child.
const OS_ENV = new Set(["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "PROCESSOR_ARCHITECTURE", "PROCESSOR_ARCHITEW6432", "NUMBER_OF_PROCESSORS"]);

export function offlineSmokeEnv(source, { profile, workspace, appData, localAppData, temp, userData, guarded = false, productOnly = false, legacy = false }) {
  const env = Object.fromEntries(Object.entries(source).filter(([name]) => OS_ENV.has(name.toUpperCase())));
  return {
    ...env,
    HOME: profile,
    USERPROFILE: profile,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    TEMP: temp,
    TMP: temp,
    COATCARD_SMOKE: "1",
    COATCARD_SMOKE_OFFLINE: "1",
    ...(productOnly && { COATCARD_SMOKE_PRODUCT_ONLY: "1" }),
    ...(productOnly && legacy && { COATCARD_SMOKE_LEGACY_FIXTURE: "1" }),
    COATCARD_SMOKE_USER_DATA: userData,
    COATCARD_CWD: workspace,
    COATCARD_RAG: "off",
    COATCARD_DESKTOP_FILE_PILOT: "0",
    COATCARD_DESKTOP_VOICE_FILE_PILOT: "0",
    COATCARD_DESKTOP_DURABLE_PILOT: "0",
    COATCARD_DESKTOP_GUARDED_WORKERS: guarded ? "1" : "0",
  };
}
