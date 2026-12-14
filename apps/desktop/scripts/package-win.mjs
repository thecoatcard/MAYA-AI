// Build an offline Windows installer from a filtered pnpm deploy, then smoke-test the installed app.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32") throw new Error("This package target requires Windows.");

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rootDir = path.resolve(desktopDir, "../..");
const tempDir = path.join(os.homedir(), "AppData", "Local", "Temp");
const stage = mkdtempSync(path.join(tempDir, "coatcard-package-"));
const releaseDir = path.join(desktopDir, "release");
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

try {
  runPnpm(["exec", "tsc", "--noEmit", "-p", "apps/desktop/tsconfig.json"]);
  runPnpm(["--filter", "@coatcard/desktop", "build"]);
  runPnpm(["--filter", "@coatcard/desktop", "--prod", "deploy", stage]);
  for (const name of [".env", ".env.local", "secrets.json"]) {
    if (existsSync(path.join(stage, name))) throw new Error(`Private file copied into package staging: ${name}`);
  }
  runPnpm(["--filter", "@coatcard/desktop", "exec", "electron-builder", "--projectDir", stage, "--win", "nsis", "--x64", "--publish", "never"]);

  const exe = path.join(stage, "release", "win-unpacked", "Maya AI.exe");
  for (const skill of ["docx", "xlsx"]) {
    const unpackedSkill = path.join(stage, "release", "win-unpacked", "resources", "app", "node_modules", "@coatcard", "tools-office", "skills", skill, "SKILL.md");
    if (!existsSync(unpackedSkill)) throw new Error(`Missing packaged built-in ${skill} skill: ${unpackedSkill}`);
  }
  const smoke = spawnSync(exe, [], {
    cwd: stage,
    env: { ...process.env, COATCARD_SMOKE: "1" },
    encoding: "utf8",
    timeout: 90_000,
    windowsHide: true,
  });
  if (smoke.error || smoke.status !== 0 || (!smoke.stdout?.includes("SMOKE composio: bridge checked") || !smoke.stdout?.includes("SMOKE updates: bridge checked"))) {
    throw new Error(`Packaged smoke check failed (${smoke.error?.message ?? smoke.status}).`);
  }

  const installers = readdirSync(path.join(stage, "release")).filter((name) => name.toLowerCase().endsWith(".exe"));
  if (installers.length !== 1) throw new Error("Expected exactly one Windows installer EXE.");
  const source = path.join(stage, "release", installers[0]);
  const installDir = path.join(stage, "installed");
  const install = spawnSync(source, ["/S", `/D=${installDir}`], { timeout: 600_000, windowsHide: true });
  if (install.error || install.status !== 0) throw new Error(`Installer smoke check failed (${install.error?.message ?? install.status}).`);
  const installedExe = path.join(installDir, "Maya AI.exe");
  if (!existsSync(installedExe)) throw new Error("Installer did not create Maya AI.exe.");
  for (const skill of ["docx", "xlsx"]) {
    const installedSkill = path.join(installDir, "resources", "app", "node_modules", "@coatcard", "tools-office", "skills", skill, "SKILL.md");
    if (!existsSync(installedSkill)) throw new Error(`Missing installed built-in ${skill} skill: ${installedSkill}`);
  }
  const installedSmoke = spawnSync(installedExe, [], {
    cwd: installDir,
    env: { ...process.env, COATCARD_SMOKE: "1" },
    encoding: "utf8",
    timeout: 90_000,
    windowsHide: true,
  });
  if (installedSmoke.error || installedSmoke.status !== 0 || (!installedSmoke.stdout?.includes("SMOKE composio: bridge checked") || !installedSmoke.stdout?.includes("SMOKE updates: bridge checked"))) {
    throw new Error(`Installed app smoke check failed (${installedSmoke.error?.message ?? installedSmoke.status}).`);
  }
  const uninstall = readdirSync(installDir).find((name) => /^uninstall.*\.exe$/i.test(name));
  if (!uninstall) throw new Error("Installer did not create an uninstaller.");
  const removed = spawnSync(path.join(installDir, uninstall), ["/S"], { timeout: 300_000, windowsHide: true });
  if (removed.error || removed.status !== 0) throw new Error(`Uninstaller smoke check failed (${removed.error?.message ?? removed.status}).`);
  mkdirSync(releaseDir, { recursive: true });
  const target = path.join(releaseDir, installers[0]);
  for (const artifact of [installers[0], installers[0] + ".blockmap", "latest.yml"]) {
    cpSync(path.join(stage, "release", artifact), path.join(releaseDir, artifact));
  }
  const hash = createHash("sha256").update(readFileSync(target)).digest("hex");
  console.log(`Windows installer: ${target} (${Math.round(statSync(target).size / 1048576)} MiB)`);
  console.log(`SHA256: ${hash}`);
  succeeded = true;
} finally {
  if (succeeded) {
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
