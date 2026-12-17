import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS_SECTION, SETTINGS_SECTIONS, SETTINGS_SECTION_IDS, isSettingsSection, navPlace, resolveSection, sectionLabel, stepSection } from "./nav.js";
import { MAIL_DEFAULTS, MAX_GEMINI_KEYS, maskSecret, parseList, validateApiKey, validateDecisionModel, validateMail, validateModels, validateToken, type MailForm } from "./secretsForm.js";
import { badgeOf, getSecretsApi } from "../secrets.js";
import { createMockSecrets } from "../../mock/secretsMock.js";
import { createIntents } from "../sidebar/intents.js";
import { ACTIVITY_IDS } from "../layout/schema.js";
import { DEFAULT_PREFS, parsePrefs } from "../workbench/prefs.js";
import { SHORTCUT_GROUPS } from "./shortcuts.js";

describe("settings sections", () => {
  it("lists every section once, starting with General", () => {
    expect(SETTINGS_SECTION_IDS).toEqual(["general", "appearance", "voice", "connections", "files", "agents", "data", "privacy", "shortcuts", "updates", "about"]);
    expect(new Set(SETTINGS_SECTION_IDS).size).toBe(SETTINGS_SECTIONS.length);
    expect(DEFAULT_SETTINGS_SECTION).toBe("general");
    expect(sectionLabel("voice")).toBe("Live Voice");
    expect(sectionLabel("files")).toBe("Files and working folder");
  });
  it("unknown ids fall back to the default", () => {
    expect(isSettingsSection("connections")).toBe(true);
    expect(isSettingsSection("models")).toBe(false);
    expect(resolveSection("nope")).toBe("general");
    expect(resolveSection(undefined)).toBe("general");
    expect(resolveSection("about")).toBe("about");
  });
  it("exactly one navigation: the side bar when it is on screen, the page otherwise", () => {
    expect(navPlace({ narrow: false, sideBarShown: true })).toBe("side-bar");
    expect(navPlace({ narrow: false, sideBarShown: false })).toBe("page");
    expect(navPlace({ narrow: true, sideBarShown: false })).toBe("page");
    expect(navPlace({ narrow: true, sideBarShown: true })).toBe("page"); // an open drawer is an overlay, the page keeps its own list
  });
  it("arrow keys move through the list and wrap", () => {
    expect(stepSection("general", "ArrowDown")).toBe("appearance");
    expect(stepSection("general", "ArrowUp")).toBe("about");
    expect(stepSection("about", "ArrowDown")).toBe("general");
    expect(stepSection("files", "Home")).toBe("general");
    expect(stepSection("files", "End")).toBe("about");
    expect(stepSection("files", "x")).toBeNull();
  });
  it("the selected section lives in the shared intents store", () => {
    const i = createIntents();
    expect(i.get().settingsSection).toBe("general");
    i.setSettingsSection("connections");
    expect(i.get().settingsSection).toBe("connections");
    i.setSettingsSection("garbage");
    expect(i.get().settingsSection).toBe("general");
  });
  it("Connections is no longer an activity", () => {
    expect(ACTIVITY_IDS).not.toContain("connections");
    expect(ACTIVITY_IDS).toContain("settings");
  });
  it("lists the shortcuts, including pasting a picture", () => {
    const all = SHORTCUT_GROUPS.flatMap((g) => g.items.map((s) => s.keys));
    expect(all).toContain("Ctrl+V");
    expect(all).toContain("Ctrl+B");
  });
  it("new preferences have safe defaults and survive junk", () => {
    expect(DEFAULT_PREFS.startPage).toBe("last");
    expect(DEFAULT_PREFS.notifications).toBe(true);
    expect(parsePrefs(JSON.stringify({ startPage: "chat", notifications: false, autoOpenPanel: false }))).toEqual({ ...DEFAULT_PREFS, startPage: "chat", notifications: false, autoOpenPanel: false });
    expect(parsePrefs(JSON.stringify({ startupGuideSeen: true })).startupGuideSeen).toBe(true);
    expect(parsePrefs(JSON.stringify({ startPage: "elsewhere", notifications: "no" }))).toEqual(DEFAULT_PREFS);
    expect(parsePrefs("{not json")).toEqual(DEFAULT_PREFS);
  });
});

const KEY = "AIzaSyExampleKeyForTestsOnly0000001";
const form = (p: Partial<MailForm> = {}): MailForm => ({ provider: "gmail", user: "me@example.com", appPassword: "abcd efgh ijkl mnop", imapHost: "", imapPort: "993", smtpHost: "", smtpPort: "465", ...p });

describe("secrets form validation (mirrors the main process)", () => {
  it("api keys: shape, spaces, count", () => {
    expect(validateApiKey(KEY)).toEqual({ ok: true, fields: { keys: [KEY] } });
    expect(validateApiKey(`  ${KEY}  `).ok).toBe(true);
    expect(validateApiKey("")).toMatchObject({ ok: false, error: expect.stringMatching(/Paste/) });
    expect(validateApiKey("short")).toMatchObject({ ok: false });
    expect(validateApiKey("has space inside the key 123456789")).toMatchObject({ ok: false, error: expect.stringMatching(/spaces/) });
    expect(validateApiKey(KEY, MAX_GEMINI_KEYS)).toMatchObject({ ok: false, error: expect.stringMatching(/up to 10/) });
  });
  it("messages never echo what was typed", () => {
    const secret = "sup3r-secret-value-that-is-long-enough-1234";
    const r = validateApiKey(secret + " x");
    expect(JSON.stringify(r)).not.toContain(secret);
    expect(JSON.stringify(validateToken("bad token with spaces " + secret))).not.toContain(secret);
  });
  it("github / notion tokens", () => {
    expect(validateToken("ghp_" + "a".repeat(36), "GitHub token")).toMatchObject({ ok: true });
    expect(validateToken("", "GitHub token")).toMatchObject({ ok: false, error: expect.stringMatching(/GitHub token/) });
    expect(validateToken("short")).toMatchObject({ ok: false });
    expect(validateToken("x".repeat(256))).toMatchObject({ ok: false });
  });
  it("model lists", () => {
    expect(parseList("a, b  c\nd;e")).toEqual(["a", "b", "c", "d", "e"]);
    expect(validateModels("gemini-2.5-pro, gemini-2.5-flash")).toEqual({ ok: true, fields: { list: ["gemini-2.5-pro", "gemini-2.5-flash"] } });
    expect(validateModels("")).toEqual({ ok: true, fields: { list: null } }); // empty = back to defaults
    expect(validateModels("bad$name")).toMatchObject({ ok: false });
    expect(validateModels(Array.from({ length: 13 }, (_, i) => `m${i}`).join(","))).toMatchObject({ ok: false, error: expect.stringMatching(/at most 12/) });
    expect(validateModels("a a b")).toEqual({ ok: true, fields: { list: ["a", "b"] } });
    expect(validateDecisionModel(" ")).toEqual({ ok: true, fields: { value: null } });
    expect(validateDecisionModel("gemini-2.5-flash")).toEqual({ ok: true, fields: { value: "gemini-2.5-flash" } });
    expect(validateDecisionModel("no spaces")).toMatchObject({ ok: false });
  });
  it("mail: Gmail needs only the address and an app password", () => {
    const r = validateMail(form(), false);
    expect(r).toEqual({ ok: true, fields: { provider: "gmail", user: "me@example.com", appPassword: "abcd efgh ijkl mnop" } });
    expect(validateMail(form({ user: "not-an-email" }), false)).toMatchObject({ ok: false });
    expect(validateMail(form({ appPassword: "" }), false)).toMatchObject({ ok: false, error: expect.stringMatching(/app password/) });
    expect(validateMail(form({ appPassword: "short" }), true)).toMatchObject({ ok: false });
  });
  it("mail: an empty password keeps the stored one", () => {
    const r = validateMail(form({ appPassword: "" }), true);
    expect(r).toEqual({ ok: true, fields: { provider: "gmail", user: "me@example.com" } });
  });
  it("mail: custom servers need valid hosts and ports", () => {
    const ok = validateMail(form({ provider: "custom", imapHost: "imap.example.com", smtpHost: "smtp.example.com", imapPort: "993", smtpPort: "587" }), false);
    expect(ok).toMatchObject({ ok: true, fields: { imapHost: "imap.example.com", smtpHost: "smtp.example.com", imapPort: 993, smtpPort: 587 } });
    expect(validateMail(form({ provider: "custom", imapHost: "", smtpHost: "smtp.example.com" }), false)).toMatchObject({ ok: false, error: expect.stringMatching(/IMAP host/) });
    expect(validateMail(form({ provider: "custom", imapHost: "https://imap.example.com", smtpHost: "smtp.example.com" }), false)).toMatchObject({ ok: false });
    expect(validateMail(form({ provider: "custom", imapHost: "imap.example.com", smtpHost: "smtp x.example.com" }), false)).toMatchObject({ ok: false });
    expect(validateMail(form({ provider: "custom", imapHost: "imap.example.com", smtpHost: "smtp.example.com", imapPort: "70000" }), false)).toMatchObject({ ok: false, error: expect.stringMatching(/IMAP port/) });
    expect(validateMail(form({ provider: "custom", imapHost: "imap.example.com", smtpHost: "smtp.example.com", smtpPort: "abc" }), false)).toMatchObject({ ok: false, error: expect.stringMatching(/SMTP port/) });
  });
  it("outlook / gmail defaults", () => {
    expect(MAIL_DEFAULTS.gmail).toMatchObject({ imapHost: "imap.gmail.com", imapPort: 993, smtpPort: 465 });
    expect(MAIL_DEFAULTS.outlook).toMatchObject({ imapHost: "outlook.office365.com", smtpHost: "smtp.office365.com", smtpPort: 587 });
  });
  it("masks like the main process", () => {
    expect(maskSecret(KEY)).toBe("AI***01");
    expect(maskSecret("short")).toBe("••••");
  });
});

describe("connection badges and the secrets bridge", () => {
  it("Connected / From .env / Not configured", () => {
    expect(badgeOf({ configured: true, source: "app" })).toEqual({ tone: "ok", label: "Connected" });
    expect(badgeOf({ configured: true, source: "env" })).toEqual({ tone: "env", label: "From .env" });
    expect(badgeOf({ configured: false })).toEqual({ tone: "off", label: "Not configured" });
    expect(badgeOf(undefined)).toEqual({ tone: "off", label: "Not configured" });
  });
  it("without a bridge (dev:web) there is no secrets api", () => {
    expect(getSecretsApi({})).toBeNull();
    const api = createMockSecrets().api;
    expect(getSecretsApi({ secrets: api })).toBe(api);
  });
});

describe("mock secret store (in memory, masked only)", () => {
  it("adds, masks, tests, removes and clears", async () => {
    const m = createMockSecrets();
    expect((await m.api.status()).services.aimagic?.configured).toBe(false);
    expect(m.connections().find((c) => c.id === "aimagic")?.source).toBe("env");
    const r = await m.api.set({ service: "aimagic", fields: { token: KEY, email: "me@example.com" } });
    expect(r.ok).toBe(true);
    const st = await m.api.status();
    expect(st.services.aimagic?.masked).toBeDefined();
    expect(JSON.stringify(st)).not.toContain(KEY);
    expect(m.connections().find((c) => c.id === "aimagic")).toMatchObject({ source: "app" });
    expect(m.test({ service: "aimagic" })).toMatchObject({ ok: true });
    await m.api.clear({ service: "aimagic" });
    expect((await m.api.status()).services.aimagic?.configured).toBe(false);
  });
  it("rejects invalid input with a short message and stores nothing", async () => {
    const m = createMockSecrets();
    const bad = await m.api.set({ service: "github", fields: { token: "nope" } });
    expect(bad).toMatchObject({ ok: false });
    expect(m.connections().find((c) => c.id === "github")?.configured).toBe(false);
    expect(await m.api.set({ service: "mail", fields: { user: "me@example.com" } })).toMatchObject({ ok: false }); // no password yet
  });
  it("saves mail, keeps the password when it is left empty, clears", async () => {
    const changed: number[] = [];
    const m = createMockSecrets(() => changed.push(1));
    expect((await m.api.set({ service: "mail", fields: { provider: "outlook", user: "me@example.com", appPassword: "abcdefgh1234" } })).ok).toBe(true);
    let st = (await m.api.status()).services.mail!;
    expect(st).toMatchObject({ configured: true, provider: "outlook", imapHost: "outlook.office365.com", smtpPort: 587 });
    expect(st.masked).toBe("ab***34");
    expect((await m.api.set({ service: "mail", fields: { user: "other@example.com" } })).ok).toBe(true); // password kept
    st = (await m.api.status()).services.mail!;
    expect(st.user).toBe("other@example.com");
    expect(st.configured).toBe(true);
    await m.api.clear({ service: "mail" });
    expect((await m.api.status()).services.mail?.configured).toBe(false);
    expect(changed.length).toBe(3); // every successful change announces connections.changed
  });
});
