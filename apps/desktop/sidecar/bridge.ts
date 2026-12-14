// Browser-dev bridge: spawns the sidecar, exposes GET /events (SSE) and POST /rpc. Zero deps.
// Hardening: loopback bind, Host allowlist (DNS rebinding), Origin allowlist (CSRF), body size cap.
import { createServer, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const PORT = Number(process.env.BRIDGE_PORT ?? 8787);
const UI_PORT = Number(process.env.VITE_PORT ?? 1420);
const MAX_BODY = 24 * 1024 * 1024; // chat.send with up to 4 images of 5 MB (base64); equals MAX_LINE in rpc.ts
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const ALLOWED_ORIGINS = new Set([
  `http://localhost:${UI_PORT}`,
  `http://127.0.0.1:${UI_PORT}`,
  ...(process.env.BRIDGE_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
]);

const child = spawn(process.execPath, ["--import", "tsx", "sidecar/server.ts"], {
  stdio: ["pipe", "pipe", "inherit"], cwd: process.cwd(),
  // The loopback bridge is not the native approval surface, even when it inherits desktop flags.
  env: { ...process.env, COATCARD_NATIVE_DESKTOP: "0", COATCARD_DESKTOP_FILE_PILOT: "0", COATCARD_DESKTOP_VOICE_FILE_PILOT: "0", COATCARD_DESKTOP_DURABLE_PILOT: "0", COATCARD_DESKTOP_GUARDED_WORKERS: "0" },
});
const clients = new Set<ServerResponse>();
createInterface({ input: child.stdout! }).on("line", (l) => {
  for (const c of clients) c.write(`data: ${l}\n\n`);
});
child.stdin!.on("error", () => {});
child.on("exit", () => process.exit(1));
process.on("exit", () => child.kill());
for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => process.exit(0));

createServer((req, res) => {
  const fail = (code: number, msg: string) => void res.writeHead(code, { "content-type": "text/plain" }).end(msg);
  // DNS rebinding: a rebound hostname arrives with a foreign Host header.
  if (!ALLOWED_HOSTS.has(String(req.headers.host ?? "").toLowerCase())) return fail(403, "bad host");
  // Cross-origin pages (even simple POSTs) are refused. No Origin = non-browser client (curl), allowed on loopback.
  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (!ALLOWED_ORIGINS.has(origin)) return fail(403, "bad origin");
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", "content-type");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  }
  if (req.method === "OPTIONS") return void res.writeHead(204).end();
  if (req.url === "/events" && req.method === "GET") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.write(": ok\n\n");
    if (clients.size >= 8) return fail(429, "too many clients");
    clients.add(res);
    return void req.on("close", () => {
      clients.delete(res);
      // Nobody left to answer permission cards: make the sidecar deny everything pending.
      if (clients.size === 0) child.stdin!.write(JSON.stringify({ method: "client.gone" }) + "\n");
    });
  }
  if (req.url === "/rpc" && req.method === "POST") {
    const declared = Number(req.headers["content-length"] ?? 0);
    if (declared > MAX_BODY) return fail(413, "too large");
    const chunks: Buffer[] = [];
    let size = 0;
    let dead = false;
    req.on("data", (d: Buffer) => {
      if (dead) return;
      size += d.length;
      if (size > MAX_BODY) {
        dead = true;
        fail(413, "too large");
        req.destroy();
        return;
      }
      chunks.push(d);
    });
    req.on("end", () => {
      if (dead) return;
      const body = Buffer.concat(chunks).toString("utf8");
      try { JSON.parse(body); } catch { return fail(400, "bad json"); }
      child.stdin!.write(body.replace(/[\r\n]+/g, " ") + "\n");
      res.writeHead(204).end();
    });
    return;
  }
  fail(404, "not found");
}).listen(PORT, "127.0.0.1", () => console.log(`bridge on http://127.0.0.1:${PORT}`));
