import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { checkProductWorkspace, LEGACY_SESSION_ID, LEGACY_SESSION_TEXT, PRODUCT_SMOKE_OK, UPGRADE_SMOKE_OK } from "../electron/productSmoke.mjs";
import { offlineSmokeEnv } from "./offline-smoke-env.mjs";
import { seedLegacyWorkspace } from "./legacy-upgrade-fixture.mjs";

it("product-only smoke dispatches only approved read-only workspace calls", async () => {
  const rpc = vi.fn().mockResolvedValueOnce({ result: { cwd: "fixture" } })
    .mockResolvedValueOnce({ result: { mode: "manual" } }).mockResolvedValueOnce({ result: [] });
  expect(await checkProductWorkspace(rpc)).toBe(PRODUCT_SMOKE_OK);
  expect(rpc.mock.calls).toEqual([["workspace.get", {}], ["mode.get", {}], ["sessions.list", {}]]);
  await expect(checkProductWorkspace(async () => ({ error: "fixture" }))).rejects.toThrow("Product read failed");
});

it("seeds old-format mode and session safely and checks actual mode/list/load response shape", async () => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "coatcard-smoke-fixture-"));
  try {
    seedLegacyWorkspace(root);
    expect(() => seedLegacyWorkspace(root)).toThrow();
    const settings = JSON.parse(await readFile(join(root, ".coatcard", "settings.json"), "utf8"));
    const session = JSON.parse(await readFile(join(root, ".coatcard", "sessions", LEGACY_SESSION_ID + ".json"), "utf8"));
    expect(settings).toEqual({ mode: "auto-edit" });
    expect(session.history[0].parts[0].text).toBe(LEGACY_SESSION_TEXT);
    const rpc = vi.fn().mockResolvedValueOnce({ result: { cwd: root } })
      .mockResolvedValueOnce({ result: { mode: settings.mode } })
      .mockResolvedValueOnce({ result: [{ id: session.id, title: session.title }] })
      .mockResolvedValueOnce({ result: { messages: session.history.map((message: any) => ({ role: message.role, text: message.parts[0].text })) } });
    expect(await checkProductWorkspace(rpc, { legacy: true })).toBe(UPGRADE_SMOKE_OK);
    expect(rpc.mock.calls.at(-1)).toEqual(["sessions.load", { id: LEGACY_SESSION_ID }]);
  } finally {
    const checked = await realpath(root);
    if (dirname(checked) !== temp || !basename(checked).startsWith("coatcard-smoke-fixture-")) throw new Error("Unexpected test directory");
    await rm(checked, { recursive: true, force: true });
  }
});

it("isolates product flags, fixture flags and the process environment", () => {
  const dirs = { profile: "fixture", workspace: "fixture", appData: "fixture", localAppData: "fixture", temp: "fixture", userData: "fixture" };
  const inherited = { AIMAGIC_TOKEN: "fixture-token", COATCARD_SMOKE_SECRETS: "1", COATCARD_SMOKE_PRODUCT_ONLY: "1", COATCARD_SMOKE_LEGACY_FIXTURE: "1" };
  const ordinary = offlineSmokeEnv(inherited, dirs);
  expect(ordinary).not.toHaveProperty("COATCARD_SMOKE_PRODUCT_ONLY");
  expect(ordinary).not.toHaveProperty("COATCARD_SMOKE_LEGACY_FIXTURE");
  const product = offlineSmokeEnv(inherited, { ...dirs, productOnly: true, legacy: true });
  expect(product).toMatchObject({ COATCARD_SMOKE_OFFLINE: "1", COATCARD_SMOKE_PRODUCT_ONLY: "1", COATCARD_SMOKE_LEGACY_FIXTURE: "1" });
  expect(product).not.toHaveProperty("COATCARD_SMOKE_SECRETS");
  expect(product).not.toHaveProperty("AIMAGIC_TOKEN");
});

it("wires product-only before optional smoke scenarios and keeps its installer and publication paths out", async () => {
  const main = await readFile(new URL("../electron/main.mjs", import.meta.url), "utf8");
  const run = main.slice(main.indexOf("async function runSmoke"));
  expect(run.indexOf("if (productSmoke)")).toBeGreaterThan(0);
  expect(run.indexOf("if (productSmoke)")).toBeLessThan(run.indexOf("COATCARD_SMOKE_SECRETS"));
  const productBranch = run.slice(run.indexOf("if (productSmoke)"), run.indexOf("const api ="));
  expect(productBranch).toMatch(/checkProductWorkspace[\s\S]*app\.exit\(0\)[\s\S]*return;/);
  const packageSource = await readFile(new URL("package-win.mjs", import.meta.url), "utf8");
  expect(packageSource).toMatch(/directoryOnly \? \["--dir"\] : \["nsis"\][\s\S]*"--publish", "never"/);
  expect(packageSource).toMatch(/if \(!directoryOnly\) \{[\s\S]*spawnSync\(source,/);
  const all = await readFile(new URL("check-all.mjs", import.meta.url), "utf8");
  expect(all).toMatch(/"a11y-check"[\s\S]*finally[\s\S]*vite\.stop/);
  expect(all).not.toContain("--baseline");
});
