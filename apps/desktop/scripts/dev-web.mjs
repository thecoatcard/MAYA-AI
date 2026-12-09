// Runs the sidecar bridge and vite together (no extra deps).
import { spawn } from "node:child_process";
const run = (args) => spawn(process.execPath, args, { stdio: "inherit", cwd: new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1") });
const bridge = run(["--import", "tsx", "sidecar/bridge.ts"]);
const vite = run(["node_modules/vite/bin/vite.js"]);
for (const c of [bridge, vite]) c.on("exit", () => { bridge.kill(); vite.kill(); process.exit(0); });
