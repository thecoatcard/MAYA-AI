// Maps an app:// URL to a file strictly inside distDir (or null). Pure + testable; main.mjs wires it into protocol.handle.
import path from "node:path";
import { realpathSync, statSync } from "node:fs";

export function resolveAppFile(distDir, reqUrl, platform = process.platform) {
  try {
    const u = new URL(reqUrl);
    if (u.protocol !== "app:" || u.host !== "coatcard") return null;
    const rel = decodeURIComponent(u.pathname === "/" ? "/index.html" : u.pathname);
    if (rel.includes("\0") || rel.includes("\\") || rel.split("/").includes("..")) return null;
    const norm = platform === "win32" ? (x) => x.toLowerCase() : (x) => x;
    const root = path.resolve(distDir);
    let file = path.resolve(root, "." + rel);
    if (!norm(file).startsWith(norm(root + path.sep))) return null;
    file = realpathSync(file); // follow links, then re-check containment
    if (!norm(file).startsWith(norm(realpathSync(root) + path.sep)) || !statSync(file).isFile()) return null;
    return file;
  } catch {
    return null;
  }
}
