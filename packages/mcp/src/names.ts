import { createHash } from "node:crypto";

export const TOOL_PREFIX = "mcp__";
/** Gemini function names: [A-Za-z0-9_.-], at most 64 chars. */
export const MAX_NAME = 64;

const hash = (s: string, n: number) => createHash("sha256").update(s).digest("hex").slice(0, n);
export const sanitizePart = (s: string) => s.replace(/[^A-Za-z0-9_.-]/g, "_");

/**
 * Exposed names for one server's tools: `mcp__<server>__<sanitized tool>`, truncated with a stable hash suffix when too long,
 * collisions resolved deterministically (tools processed in original-name order; the later one gets a hash suffix).
 * Returns a map original name -> exposed name. `taken` collects names across servers.
 */
export function exposedNames(server: string, tools: string[], taken: Set<string> = new Set()): Map<string, string> {
  const out = new Map<string, string>();
  const head = `${TOOL_PREFIX}${sanitizePart(server)}__`;
  // tools whose name is already valid keep it; changed names yield to them on collision
  const order = [...new Set(tools)].sort((a, b) => Number(sanitizePart(a) !== a) - Number(sanitizePart(b) !== b) || (a < b ? -1 : a > b ? 1 : 0));
  for (const orig of order) {
    const full = head + (sanitizePart(orig) || "tool");
    const suffixed = (h: number) => {
      const suffix = `_${hash(`${server}\0${orig}`, h)}`;
      return full.slice(0, MAX_NAME - suffix.length) + suffix;
    };
    let name = full.length > MAX_NAME ? suffixed(4) : full;
    for (let h = 4; taken.has(name) && h <= 32; h += 4) name = suffixed(h);
    out.set(orig, name);
    taken.add(name);
  }
  return out;
}

/** Glob (`*` and `?`) match, case-sensitive. */
export function globMatch(pattern: string, s: string): boolean {
  const re = new RegExp("^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$");
  return re.test(s);
}
