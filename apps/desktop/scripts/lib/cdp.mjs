// Shared helpers for visual-qa.mjs and a11y-check.mjs: headless Chrome over CDP (Node built-ins only, Node 22+ WebSocket),
// a free-port finder and an optional private Vite dev server. check-layout.mjs and check-composer.mjs keep their own copies on purpose.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const scriptsDir = join(desktopRoot, "scripts");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function parseArgs(argv) {
  const flags = {}; const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=");
      if (v !== undefined) flags[k] = v;
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") && ["out", "chrome", "configs", "scenes", "baseline-file"].includes(k)) flags[k] = argv[++i];
      else flags[k] = true;
    } else positional.push(a);
  }
  return { flags, positional };
}

export const freePort = () => new Promise((res, rej) => {
  const s = createServer(); s.unref(); s.on("error", rej);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => res(port)); });
});

function killTree(proc) {
  if (!proc || proc.exitCode !== null || !proc.pid) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
  else { try { proc.kill("SIGKILL"); } catch { /* gone */ } }
}

/** Start `vite` for apps/desktop on a free port. Returns { url, stop }. */
export async function startVite() {
  const port = await freePort();
  const bin = join(desktopRoot, "node_modules", "vite", "bin", "vite.js");
  if (!existsSync(bin)) throw new Error("vite is not installed in apps/desktop/node_modules");
  const proc = spawn(process.execPath, [bin, "--port", String(port), "--strictPort", "--host", "127.0.0.1"], { cwd: desktopRoot, stdio: "ignore" });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(url + "/"); if (r.ok) return { url, stop: () => killTree(proc) }; } catch { /* not up yet */ }
    await sleep(250);
  }
  killTree(proc);
  throw new Error("vite did not start within 30 s");
}

export function findChrome(explicit) {
  const cands = [explicit, process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].filter(Boolean);
  const hit = cands.find((p) => existsSync(p));
  if (!hit) throw new Error("Chrome not found: pass --chrome <path> or set CHROME_PATH");
  return hit;
}

/** Launch headless Chrome and return a small CDP client that also collects console errors and failed requests. */
export async function launchChrome(chromePath) {
  const port = await freePort();
  const profile = mkdtempSync(join(tmpdir(), "coatcard-qa-"));
  const proc = spawn(chromePath, ["--headless=new", "--disable-gpu", "--no-first-run", "--hide-scrollbars", "--force-color-profile=srgb", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
  let ws = null, id = 0; const pend = new Map();
  const logs = { consoleErrors: [], failedRequests: [] };
  const urls = new Map();
  for (let i = 0; ; i++) {
    if (i > 80) { killTree(proc); throw new Error("Chrome did not start"); }
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); const t = list.find((x) => x.type === "page");
      if (t) { ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; }); break; }
    } catch { /* retry */ }
    await sleep(250);
  }
  const short = (s) => String(s ?? "").replace(/\s+/g, " ").slice(0, 240);
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id) { pend.get(m.id)?.(m); pend.delete(m.id); return; }
    const p = m.params ?? {};
    if (m.method === "Runtime.exceptionThrown") logs.consoleErrors.push(short(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text));
    else if (m.method === "Runtime.consoleAPICalled" && p.type === "error") logs.consoleErrors.push(short(p.args.map((a) => a.value ?? a.description).join(" ")));
    else if (m.method === "Log.entryAdded" && p.entry.level === "error" && p.entry.source !== "network") logs.consoleErrors.push(short(p.entry.text));
    else if (m.method === "Network.requestWillBeSent") urls.set(p.requestId, p.request.url);
    else if (m.method === "Network.responseReceived" && p.response.status >= 400) logs.failedRequests.push(`${p.response.status} ${short(p.response.url)}`);
    else if (m.method === "Network.loadingFailed" && !p.canceled && p.errorText !== "net::ERR_ABORTED") logs.failedRequests.push(`${short(p.errorText)} ${short(urls.get(p.requestId))}`);
  };
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const api = {
    send,
    async run(expr) {
      const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.result?.exceptionDetails) throw new Error(String(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text).slice(0, 400));
      return r.result?.result?.value;
    },
    async json(expr) { return JSON.parse(await api.run(`JSON.stringify(${expr})`)); },
    async until(fn, ms = 3000, step = 40) { const t = Date.now(); for (;;) { let v; try { v = await fn(); } catch { v = false; } if (v || Date.now() - t > ms) return v; await sleep(step); } },
    viewport: (width, height, deviceScaleFactor = 1) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor, mobile: false }),
    async key(k, code, vk, modifiers = 0, text) {
      await send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key: k, code, windowsVirtualKeyCode: vk, modifiers, ...(text ? { text } : {}) });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: vk, modifiers });
    },
    async screenshot(file) { const r = await send("Page.captureScreenshot", { format: "png" }); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, Buffer.from(r.result.data, "base64")); },
    takeLogs() { const out = { consoleErrors: [...new Set(logs.consoleErrors)], failedRequests: [...new Set(logs.failedRequests)] }; logs.consoleErrors.length = 0; logs.failedRequests.length = 0; return out; },
    async close() { try { ws.close(); } catch { /* closed */ } killTree(proc); await sleep(300); try { rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch { /* locked */ } },
  };
  for (const d of ["Page", "Runtime", "Network", "Log"]) await send(`${d}.enable`);
  return api;
}

/**
 * Load the mock app in a fresh state: viewport, theme, motion off, optional extra query. localStorage is wiped on every document load,
 * then the theme and motion keys are set, so each scene starts from the same defaults. Resolves when the activity bar rendered.
 */
export function makeApp(cdp, base) {
  let scriptId = null;
  const app = {
    async configure({ width, height, dsf = 1, theme = "coatcard-dark", reducedMotion = false }) {
      await cdp.viewport(width, height, dsf);
      if (scriptId) await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId });
      const src = `try{localStorage.clear();localStorage.setItem('coatcard.theme',${JSON.stringify(theme)});localStorage.setItem('coatcard.motion','off');}catch(e){}`;
      scriptId = (await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: src })).result.identifier;
      await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: reducedMotion ? "reduce" : "no-preference" }] });
    },
    async open(query = "") {
      for (let attempt = 1; attempt <= 2; attempt++) {
        await cdp.run(`window.__stale = true`).catch(() => {});
        await cdp.send("Page.navigate", { url: `${base}/?mock=1${query ? "&" + query : ""}` });
        if (await cdp.until(() => cdp.run(`!window.__stale && !!document.querySelector('.ab-item')`), 25000)) {
          await cdp.run(`document.fonts ? document.fonts.ready.then(() => 1) : 1`).catch(() => {});
          await sleep(300); return;
        }
      }
      throw new Error("the app did not render within two 25 s attempts");
    },
    go: async (idx) => { await cdp.run(`(()=>{const e=document.querySelectorAll('.ab-item')[${idx}]; if(e && !e.classList.contains('active')) e.click()})()`); await sleep(500); },
    async setTextarea(sel, text) {
      await cdp.run(`(() => { const t = document.querySelector(${JSON.stringify(sel)}); t.focus(); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(t, ${JSON.stringify(text)}); t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    },
    async sendChat(text) { await app.go(0); await app.setTextarea(".composer textarea", text); await cdp.key("Enter", "Enter", 13, 0, "\r"); },
    clickText: (sel, reSource, flags = "i") => cdp.run(`(() => { const re = new RegExp(${JSON.stringify(reSource)}, ${JSON.stringify(flags)}); const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => re.test((x.getAttribute('aria-label') || '') + ' ' + x.textContent)); if (e) e.click(); return !!e; })()`),
  };
  return app;
}
