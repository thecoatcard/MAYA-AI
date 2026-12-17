import { describe, expect, it } from "vitest";
import { desktopDotenvPaths, managedAuthValues, sidecarRuntimeEnv } from "./packagedRuntime.mjs";

const inherited = {
  Path: "fixture-system-path", APPDATA: "fixture-profile", unrelated: "unchanged",
  Aimagic_Token: "inherited-legacy-session", AIMAGIC_BASE_URL: "https://example.invalid",
  GEMINI_API_KEYS: "inherited-model-key", OPENAI_API_KEY: "another-model-key",
  COMPOSIO_API_KEY: "must-stay-server-side", GITHUB_TOKEN: "inherited-github-token",
  GMAIL_APP_PASSWORD: "inherited-mail-password", NOTION_TOKEN: "inherited-notion-token",
  COATCARD_MODELS: "model-override", COATCARD_LIVE_MODELS: "live-override",
  COATCARD_EMBED_URL: "http://localhost:9999", COATCARD_RAG: "off",
  COATCARD_DESKTOP_DIR: "overridden-entry", COATCARD_PACKAGED: "0", NODE_OPTIONS: "developer-option",
};

describe("packaged desktop default environment", () => {
  it("forwards OS context but not inherited credentials, provider settings or injected Node options", () => {
    const actual = sidecarRuntimeEnv(inherited, true);
    expect(actual).toEqual({ Path: "fixture-system-path", APPDATA: "fixture-profile", unrelated: "unchanged", COATCARD_PACKAGED: "1" });
    expect(desktopDotenvPaths(actual)).toEqual([]);
    expect(inherited.AIMAGIC_BASE_URL).toBe("https://example.invalid");
  });

  it("starts packaged with no local config and does not load dotenv even beside the sidecar", () => {
    expect(sidecarRuntimeEnv({}, true)).toEqual({ COATCARD_PACKAGED: "1" });
    expect(desktopDotenvPaths({ COATCARD_PACKAGED: "1" })).toEqual([]);
    expect(desktopDotenvPaths({ COATCARD_SMOKE_OFFLINE: "1" })).toEqual([]);
  });

  it("retains deliberate developer configuration with no ability to confuse the managed marker", () => {
    const actual = sidecarRuntimeEnv({ ...inherited, COATCARD_PACKAGED: "1" }, false);
    expect(actual.COATCARD_PACKAGED).toBe("0");
    expect(actual.GEMINI_API_KEYS).toBe("inherited-model-key");
    expect(desktopDotenvPaths(actual)).toEqual([".env", "../../.env"]);
  });

  it("permits vault credentials but removes stored routing overrides for the packaged backend defaults", () => {
    const saved = { AIMAGIC_TOKEN: "vault-session", AIMAGIC_EMAIL: "fixture@example.test", AIMAGIC_BASE_URL: "https://example.invalid",
      COATCARD_MODELS: "opt", COATCARD_LIVE_MODELS: "live", COATCARD_DECISION_MODEL: "dec", NOTION_TOKEN: "explicit-optional-vault-connector" };
    const policy = managedAuthValues(saved, true);
    expect(policy).toEqual({ AIMAGIC_TOKEN: "vault-session", AIMAGIC_EMAIL: "fixture@example.test", AIMAGIC_BASE_URL: null,
      COATCARD_MODELS: null, COATCARD_LIVE_MODELS: null, COATCARD_DECISION_MODEL: null, NOTION_TOKEN: "explicit-optional-vault-connector" });
    expect(managedAuthValues(saved, false)).toBe(saved);
  });
});
