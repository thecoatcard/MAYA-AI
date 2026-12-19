import { describe, expect, it } from "vitest";
import { offlineSmokeEnv } from "./offline-smoke-env.mjs";

const fixture = { profile: "fixture-profile", workspace: "fixture-workspace", appData: "fixture-appdata", localAppData: "fixture-localdata", temp: "fixture-temp", userData: "fixture-userdata" };
const inherited = {
  Path: "Windows system path", SystemRoot: "C:/Windows", npm_config__authToken: "fixture-secret",
  GEMINI_API_KEYS: "fixture-secret", GITHUB_TOKEN: "fixture-secret", AIMAGIC_API_KEY: "fixture-secret",
  HTTPS_PROXY: "fixture-secret", HOME: "actual-home", ELECTRON_RUN_AS_NODE: "1",
  COATCARD_SMOKE_COMPOSIO_LIVE: "1", COATCARD_DESKTOP_FILE_PILOT: "1", COATCARD_DESKTOP_VOICE_FILE_PILOT: "1",
  COATCARD_DESKTOP_DURABLE_PILOT: "1", COATCARD_DESKTOP_GUARDED_WORKERS: "1",
};

describe("offline package smoke environment", () => {
  it("uses only isolated paths and never inherits credentials or optional capabilities", () => {
    const result = offlineSmokeEnv(inherited, fixture);
    expect(result).toMatchObject({
      Path: inherited.Path, SystemRoot: inherited.SystemRoot, HOME: fixture.profile, USERPROFILE: fixture.profile,
      TEMP: fixture.temp, APPDATA: fixture.appData, LOCALAPPDATA: fixture.localAppData, COATCARD_SMOKE_USER_DATA: fixture.userData,
      COATCARD_DESKTOP_FILE_PILOT: "0", COATCARD_DESKTOP_VOICE_FILE_PILOT: "0",
      COATCARD_DESKTOP_DURABLE_PILOT: "0", COATCARD_DESKTOP_GUARDED_WORKERS: "0",
    });
    expect(JSON.stringify(result)).not.toMatch(/fixture-secret|actual-home|ELECTRON_RUN_AS_NODE|COMPOSIO_LIVE/);
  });

  it("enables only guarded workers for the isolated synthetic startup", () => {
    const clean = offlineSmokeEnv(inherited, fixture);
    expect(offlineSmokeEnv(inherited, { ...fixture, guarded: true })).toEqual({ ...clean, COATCARD_DESKTOP_GUARDED_WORKERS: "1" });
  });
});
