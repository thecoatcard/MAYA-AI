// Runs CSS, layout, composer and accessibility ratchets; fails if any fails.
//   node scripts/check-all.mjs [viteUrl]      (npm run check:all -- http://127.0.0.1:1420)
// viteUrl: a running `vite` dev server for apps/desktop (default http://localhost:1420). When omitted, a private vite is started on a free port and stopped at the end.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { desktopRoot, scriptsDir, startVite } from "./lib/cdp.mjs";

let vite = null;
const url = process.argv[2] ?? (vite = await startVite()).url;
const steps = [["check-css", []], ["check-layout", [url]], ["check-composer", [url]], ["a11y-check", [url]]];
const results = [];
try {
  for (const [name, args] of steps) {
    console.log(`\n=== ${name} ===`);
    const r = spawnSync(process.execPath, [join(scriptsDir, `${name}.mjs`), ...args], { cwd: desktopRoot, stdio: "inherit" });
    results.push([name, r.status ?? 1]);
  }
} finally { if (vite) await vite.stop(); }
console.log("\n" + results.map(([n, c]) => `${c === 0 ? "ok  " : "FAIL"} ${n}`).join("\n"));
process.exit(results.some(([, c]) => c !== 0) ? 1 : 0);
