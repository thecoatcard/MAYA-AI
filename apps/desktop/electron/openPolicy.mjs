// Decides what "open this path" may do. Pure + testable; main.mjs wires it to shell.openPath / showItemInFolder.
import path from "node:path";
import { realpathSync, statSync } from "node:fs";

export const MAX_PATH = 4096;

/**
 * Only document/media types that are inert when opened are handed to the OS default handler.
 * Everything else (executables, scripts, shortcuts, installers, html/svg, macro-enabled Office, unknown types)
 * is only revealed in the file manager, never launched.
 */
export const OPENABLE_EXT = new Set([
  ".pptx", ".docx", ".xlsx", ".pdf", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp",
  ".md", ".txt", ".csv", ".json", ".log", ".ppt", ".doc", ".xls", ".rtf",
]);
/** Documented denylist (belt and braces: wins even if someone later adds one of these to OPENABLE_EXT). */
export const NEVER_OPEN_EXT = new Set([
  ".exe", ".bat", ".cmd", ".com", ".ps1", ".psm1", ".msi", ".msp", ".lnk", ".url", ".scr", ".pif", ".js", ".mjs", ".cjs", ".jse", ".vbs", ".vbe",
  ".wsf", ".wsh", ".hta", ".jar", ".reg", ".msc", ".cpl", ".dll", ".sh", ".py", ".app", ".appref-ms", ".docm", ".xlsm", ".pptm", ".html", ".htm", ".svg",
]);

const insideRoot = (root, p, platform) => {
  const norm = platform === "win32" ? (x) => x.toLowerCase() : (x) => x;
  const r = norm(root), q = norm(p);
  return q === r || q.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
};

/**
 * @returns {{action: "open" | "reveal", path: string}} real path to act on. Throws if the path is not inside the workspace.
 */
export function classifyOpen(workspace, input, platform = process.platform) {
  if (typeof workspace !== "string" || !workspace) throw new Error("no workspace");
  if (typeof input !== "string" || !input || input.length > MAX_PATH || input.includes("\0")) throw new Error("bad path");
  const abs = path.resolve(workspace, input);
  // NTFS alternate data streams ("file.txt:stream") and device-style names.
  const rest = platform === "win32" ? abs.slice(path.parse(abs).root.length) : abs;
  if (platform === "win32" && rest.includes(":")) throw new Error("bad path");
  const rootReal = realpathSync.native(workspace);
  const real = realpathSync.native(abs); // follows links/junctions; throws if missing
  if (!insideRoot(rootReal, real, platform)) throw new Error("path is outside the workspace");
  const st = statSync(real);
  if (st.isDirectory()) return { action: "open", path: real };
  if (!st.isFile()) throw new Error("not a file or folder");
  const ext = path.extname(real).toLowerCase();
  if (NEVER_OPEN_EXT.has(ext) || !OPENABLE_EXT.has(ext)) return { action: "reveal", path: real };
  return { action: "open", path: real };
}

export const MAX_URL = 2048;
const EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/**
 * Validates a renderer-supplied URL for shell.openExternal. Only http/https/mailto, parsed with URL, bounded length,
 * no control characters and no embedded credentials. Returns the normalised URL string; throws otherwise.
 */
export function classifyExternalUrl(input) {
  if (typeof input !== "string" || !input || input.length > MAX_URL) throw new Error("bad url");
  if (/[\u0000-\u001f\u007f\s]/.test(input)) throw new Error("bad url"); // control chars / whitespace (incl. newlines)
  let u;
  try { u = new URL(input); } catch { throw new Error("bad url"); }
  if (!EXTERNAL_PROTOCOLS.has(u.protocol)) throw new Error("url scheme not allowed");
  if (u.username || u.password) throw new Error("credentials in url not allowed");
  if ((u.protocol === "http:" || u.protocol === "https:") && !u.hostname) throw new Error("bad url");
  return u.href;
}
