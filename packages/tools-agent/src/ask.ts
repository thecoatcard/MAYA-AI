import { z } from "zod";
import type { Answer, Question, Tool } from "@coatcard/core";

export const ANSWER_MAX_CHARS = 4000;
const SKIPPED = "User skipped the question - proceed with your best judgment and state your assumption.";

export const askOptionSchema = z.object({
  label: z.string().trim().min(1).max(80),
  description: z.string().max(200).optional(),
  value: z.string().min(1).max(200).optional(),
});

export const askUserSchema = z
  .object({
    question: z.string().trim().min(1).max(500),
    header: z.string().max(80).optional().describe("Optional short title shown above the question."),
    options: z.array(askOptionSchema).max(6).optional().describe('Up to 6 choices. Put your recommended one first and end its label with "(Recommended)".'),
    multiSelect: z.boolean().optional().describe("Allow choosing several options."),
    allowFreeText: z.boolean().optional().describe("Let the user type their own answer. Defaults to true when there are no options."),
    placeholder: z.string().max(200).optional(),
    defaultValue: z.string().max(500).optional(),
  })
  .refine((q) => (q.options?.length ?? 0) > 0 || q.allowFreeText !== false, { message: "provide at least one option or allow free text" });
export type AskUserInput = z.infer<typeof askUserSchema>;

export const ASK_USER_DESCRIPTION = [
  "Ask the user a question and wait for the answer. Use it when you need the user's preference, approval, or intent, and a wrong guess would waste work or cause harm.",
  "ASK when: the user's requirements or preferences are genuinely ambiguous; there are several reasonable interpretations that lead to materially different work;",
  "an action is destructive, irreversible or leaves the machine (delete, overwrite, send, push, publish) and the user's intent or approval is unclear;",
  "information is missing and cannot be found with tools (check files, search_codebase and memory FIRST); or you must choose between options with real trade-offs that depend on user preference (for purely technical/analytical trade-offs where user intent is already clear, use `decide` instead).",
  "DO NOT ask: about trivial choices (pick a sensible default and say so); about anything you can discover with tools; or repeatedly in one task.",
  'Batch related unknowns into ONE question. Prefer giving 2-6 concrete options, with your recommended option first and its label ending in "(Recommended)".',
  "With no options the user types a free-text answer. If the user skips, proceed with your best judgment and state your assumption.",
].join(" ");

/** Normalise the renderer/CLI answer (untrusted shape) into a plain-text tool result. */
export function formatAnswer(q: Question, a: Answer | undefined): string {
  if (!a || a.cancelled) return SKIPPED;
  const byValue = new Map((q.options ?? []).map((o) => [o.value ?? o.label, o.label]));
  const selected = (Array.isArray(a.selected) ? a.selected : [])
    .filter((s): s is string => typeof s === "string" && s.length > 0)
    .slice(0, 12)
    .map((s) => byValue.get(s) ?? s.slice(0, 200));
  const text = typeof a.text === "string" ? a.text.trim().slice(0, ANSWER_MAX_CHARS) : "";
  if (selected.length && text) return `User selected: ${selected.join(", ")}\nUser added: ${text}`;
  if (selected.length) return `User selected: ${selected.join(", ")}`;
  if (text) return `User answered: ${text}`;
  return SKIPPED;
}

export function makeAskUserTool(): Tool {
  return {
    name: "ask_user",
    description: ASK_USER_DESCRIPTION,
    risk: "read", // it only talks to the user
    schema: askUserSchema,
    async run(input: AskUserInput, ctx) {
      if (!ctx.ask) return "Error: no user is available to answer right now (headless mode). Do not ask again; proceed with your best stated assumption and say so in your reply.";
      const hasOptions = (input.options?.length ?? 0) > 0;
      const q: Question = { ...input, allowFreeText: input.allowFreeText ?? !hasOptions };
      let a: Answer;
      try {
        a = await ctx.ask(q);
      } catch {
        a = { cancelled: true };
      }
      if (ctx.signal?.aborted) throw new Error("Aborted");
      return formatAnswer(q, a);
    },
  };
}
