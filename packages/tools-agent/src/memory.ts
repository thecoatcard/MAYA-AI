import { z } from "zod";
import { MEMORY_LIMITS, looksSecret, type MemoryStore, type Tool } from "@coatcard/core";

export { MEMORY_GUIDANCE } from "@coatcard/core";

const errText = (e: unknown) => `Error: ${e instanceof Error ? e.message : String(e)}`;

/** remember / forget / list_memories over a persistent per-user MemoryStore. All "read" risk (no prompt): they only touch the user's own notes and show up in the step log. */
export function makeMemoryTools(store: MemoryStore): Tool[] {
  const remember: Tool = {
    name: "remember",
    description: "Save one short fact or preference about the user to persistent memory (kept across chats and folders). Use when the user says remember / note / keep in mind. NEVER pass passwords, API keys, tokens or other secrets: they are refused.",
    risk: "read",
    schema: z.object({
      text: z.string().min(1).max(2000).describe(`One concise sentence (max ${MEMORY_LIMITS.text} characters).`),
      tags: z.array(z.string().max(MEMORY_LIMITS.tag)).max(MEMORY_LIMITS.tags).optional(),
    }),
    async run(a: { text: string; tags?: string[] }) {
      try {
        if (looksSecret(a.text)) return "Error: refused, that looks like a secret. Tell the user you do not store credentials.";
        const { entry, duplicate } = store.add({ text: a.text, source: "agent", tags: a.tags });
        return duplicate ? `Already remembered (${entry.id}); refreshed.` : `Remembered (${entry.id}): ${entry.text}`;
      } catch (e) { return errText(e); }
    },
  };
  const forget: Tool = {
    name: "forget",
    description: "Delete memories: pass a memory id, or words that appear in the memory text (every match is removed).",
    risk: "read",
    schema: z.object({ idOrQuery: z.string().min(1).max(MEMORY_LIMITS.query) }),
    async run(a: { idOrQuery: string }) {
      try {
        const gone = store.forget(a.idOrQuery);
        return gone.length ? `Forgot ${gone.length}: ${gone.map((g) => `"${g.text.slice(0, 80)}"`).join("; ")}` : "No matching memory.";
      } catch (e) { return errText(e); }
    },
  };
  const list: Tool = {
    name: "list_memories",
    description: "List the persistent memories (newest first) with their ids.",
    risk: "read",
    schema: z.object({}),
    async run() {
      const items = store.list().slice(0, 50);
      return items.length ? items.map((m) => `${m.id} [${m.source}] ${m.text}`).join("\n") : "No memories saved.";
    },
  };
  return [remember, forget, list];
}
