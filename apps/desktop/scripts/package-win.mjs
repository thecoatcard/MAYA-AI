// Build a local Windows ZIP from a filtered pnpm deploy, then smoke-test the packaged app.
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
  runPnpm(["--filter", "@coatcard/desktop", "build"]);
  runPnpm(["--filter", "@coatcard/desktop", "--prod", "deploy", stage]);
  for (const name of [".env", ".env.local", "secrets.json"]) {
    if (existsSync(path.join(stage, name))) throw new Error(`Private file copied into package staging: ${name}`);
  }
  runPnpm(["--filter", "@coatcard/desktop", "exec", "electron-builder", "--projectDir", stage, "--win", "zip", "--x64", "--publish", "never"]);

  const exe = path.join(stage, "release", "win-unpacked", "Maya AI.exe");
  const smoke = spawnSync(exe, [], {
    cwd: stage,
    env: { ...process.env, COATCARD_SMOKE: "1" },
    encoding: "utf8",
    timeout: 90_000,
    windowsHide: true,
  });
  if (smoke.error || smoke.status !== 0 || !smoke.stdout?.includes("SMOKE composio: bridge checked")) {
    throw new Error(`Packaged smoke check failed (${smoke.error?.message ?? smoke.status}).`);
  }

  const zips = readdirSync(path.join(stage, "release")).filter((name) => name.toLowerCase().endsWith(".zip"));
  if (zips.length !== 1) throw new Error("Expected exactly one Windows ZIP artifact.");
  mkdirSync(releaseDir, { recursive: true });
  const source = path.join(stage, "release", zips[0]);
  const target = path.join(releaseDir, zips[0]);
  cpSync(source, target);
  const hash = createHash("sha256").update(readFileSync(target)).digest("hex");
  console.log(`Windows preview: ${target} (${Math.round(statSync(target).size / 1048576)} MiB)`);
  console.log(`SHA256: ${hash}`);
  succeeded = true;
} finally {
  if (succeeded) {
    const realStage = realpathSync(stage);
    const realTemp = realpathSync(tempDir);
    if (path.dirname(realStage) !== realTemp || !path.basename(realStage).startsWith("coatcard-package-")) {
      throw new Error("Refusing to clean an unexpected package staging path.");
    }
    rmSync(realStage, { recursive: true, force: true });
  } else {
    console.error(`Package staging kept for diagnosis: ${stage}`);
  }
}
