// Build an offline Windows installer from a filtered pnpm deploy, then smoke-test the installed app.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { offlineSmokeEnv } from "./offline-smoke-env.mjs";
import { windowsStageRoot } from "./windows-stage-root.mjs";
import { PRODUCT_SMOKE_OK } from "../electron/productSmoke.mjs";

if (process.platform !== "win32") throw new Error("This package target requires Windows.");

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rootDir = path.resolve(desktopDir, "../..");
const tempDir = windowsStageRoot(rootDir, [process.env.RUNNER_TEMP, os.tmpdir()], (candidate) => {
  const canonical = realpathSync(candidate);
  if (!statSync(canonical).isDirectory()) throw new Error("Not a staging directory.");
  return canonical;
});
const stage = mkdtempSync(path.join(tempDir, "coatcard-package-"));
const releaseDir = path.join(desktopDir, "release", process.argv.includes("--file-generation-build") ? "file-generation" : ".");
const directoryOnly = process.argv.includes("--product-only");
const reviewInstaller = process.argv.includes("--review-installer");
let succeeded = false;

function pnpmCli() {
  if (process.env.npm_execpath && existsSync(process.env.npm_execpath)) return process.env.npm_execpath;
  const found = spawnSync("where.exe", ["pnpm.cmd"], { encoding: "utf8", windowsHide: true });
  const shim = found.stdout?.split(/\r?\n/).find(Boolean);
  const cli = shim && path.join(path.dirname(shim), "node_modules", "pnpm", "bin", "pnpm.cjs");
  if (!cli || !existsSync(cli)) throw new Error("Could not locate the pnpm JavaScript entry point.");
  return cli;
}

function runPnpm(args) {
  const result = spawnSync(process.execPath, [pnpmCli(), ...args], { cwd: rootDir, stdio: "inherit" });
  if (result.error || result.status !== 0) throw new Error(`pnpm failed (${result.error?.message ?? result.status}).`);
}

function smokePackage(exe, cwd, label, guarded = false) {
  const profile = path.join(stage, "smoke", label);
  const locations = {
    profile, workspace: path.join(profile, "workspace"), appData: path.join(profile, "roaming"),
    localAppData: path.join(profile, "local"), temp: path.join(profile, "tmp"), userData: path.join(profile, "userdata"),
  };
  for (const dir of Object.values(locations)) mkdirSync(dir, { recursive: true });
  const result = spawnSync(exe, [`--user-data-dir=${locations.userData}`], {
    cwd, env: offlineSmokeEnv(process.env, { ...locations, guarded, productOnly: directoryOnly || reviewInstaller }), encoding: "utf8",
    timeout: 90_000, windowsHide: true,
  });
  const expected = `SMOKE offline capabilities: workers=${guarded ? "read_file" : "off"}; file pilots=off`;
  const passed = directoryOnly || reviewInstaller ? result.stdout?.includes(PRODUCT_SMOKE_OK)
    : result.stdout?.includes("SMOKE composio: bridge checked") && result.stdout.includes(expected);
  if (result.error || result.status !== 0 || !passed) {
    const stderr = result.stderr ?? "";
    const smokeFailure = stderr.split(/\r?\n/).find(line => line.startsWith("SMOKE FAIL:"));
    const detail = [smokeFailure, stderr.trim().slice(-1500)].filter(Boolean).join("\n");
    throw new Error(`${label} offline package smoke failed (${result.error?.message ?? result.status}): ${detail}`);
  }
  console.log(`${label}: ${directoryOnly || reviewInstaller ? PRODUCT_SMOKE_OK : expected}`);
}

try {
  runPnpm(["exec", "tsc", "--noEmit", "-p", "apps/desktop/tsconfig.json"]);
  const office = path.join(rootDir, "packages/tools-office");
  if (!(directoryOnly || reviewInstaller) || !process.argv.includes("--reuse-worker")) {
    const renderer = spawnSync("python", [path.join(office, "worker/bundle.py")], { stdio: "inherit", windowsHide: true });
    if (renderer.status !== 0) throw renderer.error || new Error("Renderer packaging failed");
  }
  runPnpm(["--filter", "@coatcard/desktop", "build"]);
  runPnpm(["--filter", "@coatcard/desktop", "--prod", "deploy", stage]);
  for (const name of [".env", ".env.local", "secrets.json"]) {
    if (existsSync(path.join(stage, name))) throw new Error(`Private file copied into package staging: ${name}`);
  }
  cpSync(path.join(office, "node_modules/.renderer/dist/coat-render"), path.join(stage, "coat-render"), { recursive: true });
  runPnpm(["--filter", "@coatcard/desktop", "exec", "electron-builder", "--projectDir", stage, "--win",
    ...(directoryOnly ? ["--dir"] : ["nsis"]), "--x64", "--publish", "never"]);

  const exe = path.join(stage, "release", "win-unpacked", "Maya AI.exe");
  smokePackage(exe, stage, "unpacked-default");

  if (!directoryOnly) {
    const installers = readdirSync(path.join(stage, "release")).filter((name) => name.toLowerCase().endsWith(".exe"));
    if (installers.length !== 1) throw new Error("Expected exactly one Windows installer EXE.");
    const source = path.join(stage, "release", installers[0]);
    if (!reviewInstaller) {
      const installDir = path.join(stage, "installed");
      const install = spawnSync(source, ["/S", `/D=${installDir}`], { timeout: 600_000, windowsHide: true });
      if (install.error || install.status !== 0) throw new Error(`Installer smoke check failed (${install.error?.message ?? install.status}).`);
      const installedExe = path.join(installDir, "Maya AI.exe");
      if (!existsSync(installedExe)) throw new Error("Installer did not create Maya AI.exe.");
      smokePackage(installedExe, installDir, "installed-default");
      smokePackage(installedExe, installDir, "installed-guarded", true);
      const uninstall = readdirSync(installDir).find((name) => /^uninstall.*\.exe$/i.test(name));
      if (!uninstall) throw new Error("Installer did not create an uninstaller.");
      const removed = spawnSync(path.join(installDir, uninstall), ["/S"], { timeout: 300_000, windowsHide: true });
      if (removed.error || removed.status !== 0) throw new Error(`Uninstaller smoke check failed (${removed.error?.message ?? removed.status}).`);
    }
    mkdirSync(releaseDir, { recursive: true });
    const target = path.join(releaseDir, installers[0]);
    for (const artifact of [installers[0], installers[0] + ".blockmap", "latest.yml"]) {
      cpSync(path.join(stage, "release", artifact), path.join(releaseDir, artifact));
    }
    const hash = createHash("sha256").update(readFileSync(target)).digest("hex");
    console.log(`Windows installer: ${target} (${Math.round(statSync(target).size / 1048576)} MiB)`);
    console.log(`SHA256: ${hash}`);
  }
  succeeded = true;
} finally {
  if (succeeded || directoryOnly) {
    const realStage = realpathSync(stage);
    const realTemp = realpathSync(tempDir);
    if (path.dirname(realStage) !== realTemp || !path.basename(realStage).startsWith("coatcard-package-")) {
      throw new Error("Refusing to clean an unexpected package staging path.");
    }
    try {
      rmSync(realStage, { recursive: true, force: true, maxRetries: 30, retryDelay: 1000 });
    } catch (error) {
      console.warn(`Package staging could not be removed yet: ${realStage} (${error.message})`);
    }
  } else {
    console.error(`Package staging kept for diagnosis: ${stage}`);
  }
}
