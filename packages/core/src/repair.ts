import type { Message, Part } from "./types.js";

type Call = Extract<Part, { type: "call" }>;

/**
 * Make a history valid for the model APIs: every model function call must be answered by a result (same
 * order) in the very next user message, and no message may have empty parts. Unanswered calls (crash,
 * abort, resumed session) get an error result. Mutates and returns the array.
 */
export function repairHistory(h: Message[], note = "Interrupted: this action did not complete."): Message[] {
  for (let i = 0; i < h.length; i++) {
    const m = h[i];
    if (m.parts.length === 0) { h.splice(i--, 1); continue; }
    if (m.role !== "model") continue;
    const calls = m.parts.filter((p): p is Call => p.type === "call");
    if (!calls.length) continue;
    const next = h[i + 1];
    const have = new Map<string, Part>();
    const hasResults = next?.role === "user" && next.parts.some((p) => p.type === "result");
    if (hasResults) for (const p of next.parts) if (p.type === "result") have.set(p.id, p);
    const ordered: Part[] = calls.map((c) => have.get(c.id) ?? { type: "result", id: c.id, name: c.name, output: note, isError: true });
    if (hasResults) {
      // Keep any non-result parts (e.g. text) after the results; drop results that match no call.
      next.parts = [...ordered, ...next.parts.filter((p) => p.type !== "result")];
    } else h.splice(i + 1, 0, { role: "user", parts: ordered });
  }
  return h;
}
