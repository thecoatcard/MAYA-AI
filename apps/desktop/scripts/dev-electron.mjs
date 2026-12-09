// Vite dev server + Electron shell (no extra deps). Electron loads the Vite URL.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
const cwd = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const electronPath = createRequire(import.meta.url)("electron");
const url = "http://localhost:1420";
const vite = spawn(process.execPath, ["node_modules/vite/bin/vite.js"], { stdio: "inherit", cwd });
const stop = () => { vite.kill(); process.exit(0); };
vite.on("exit", stop);
for (let i = 0; i < 100; i++) {
  try { if ((await fetch(url)).ok) break; } catch { /* not up yet */ }
  await new Promise((r) => setTimeout(r, 300));
}
// ELECTRON_RUN_AS_NODE (set by some hosts, e.g. VS Code) would make Electron run as plain Node.
// Electron checks that the variable EXISTS (even empty), so it must be removed, not blanked.
const { ELECTRON_RUN_AS_NODE, ...env } = process.env;
// Windows: Electron dies instantly with STATUS_BREAKPOINT (0x80000003) when its binary sits in a folder with
// a restrictive ACL ("Everyone: DENY" / Low integrity label, left by some sandboxed coding tools). The same
// binary runs from a clean folder, so on that early crash copy Electron's dist to local app-data and retry.
const isBreakpoint = (code) => code === -2147483645 || code === 2147483651;
function relocatedElectron() {
  const distDir = path.dirname(electronPath);
  const version = fs.readFileSync(path.join(distDir, "version"), "utf8").trim();
  const base = fs.existsSync(path.join(os.homedir(), "AppData", "Local")) ? path.join(os.homedir(), "AppData", "Local") : os.tmpdir();
  const target = path.join(base, "coatcard", "electron", version);
  const exe = path.join(target, path.basename(electronPath));
  if (!fs.existsSync(exe)) {
    console.warn(`Electron crashed on startup from ${distDir}; copying it to ${target} and retrying...`);
    fs.mkdirSync(target, { recursive: true });
    fs.cpSync(distDir, target, { recursive: true });
  }
  return exe;
}
function launch(exe, onCrash) {
  const startedAt = Date.now();
  const el = spawn(exe, ["."], { stdio: "inherit", cwd, env: { ...env, VITE_DEV_SERVER_URL: url } });
  el.on("exit", (code) => {
    if (onCrash && process.platform === "win32" && Date.now() - startedAt < 15_000 && isBreakpoint(code)) return onCrash();
    stop();
  });
  el.on("error", (error) => { console.error(`Could not start Electron: ${error.message}`); stop(); });
}
launch(electronPath, () => launch(relocatedElectron(), null));
