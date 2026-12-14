import { z } from "zod";
import type { ModelProvider, Tool } from "@coatcard/core";
import { aimagicPoolFromEnv } from "@coatcard/models";

export const DECISION_GUIDANCE =
  "When you face an analytical trade-off between technical or approach options and need a structured choice before acting (and the user's preference is not what is in question), call `decide` with the question and options; if the user's intent, preference, or approval is needed (especially for destructive, irreversible, or external actions), use `ask_user` instead. `decide` never overrides explicit user instructions.";

export const optionSchema = z.object({ id: z.string(), label: z.string(), pros: z.array(z.string()).optional(), cons: z.array(z.string()).optional() });
export const decideSchema = z.object({ question: z.string(), options: z.array(optionSchema).min(2).refine((o) => new Set(o.map((x) => x.id)).size === o.length, "option ids must be unique"), criteria: z.array(z.string()).optional() });
export type DecideInput = z.infer<typeof decideSchema>;

export const decisionSchema = z.object({
  choice: z.string(),
  ranking: z.array(z.string()),
  rationale: z.string(),
  confidence: z.number().min(0).max(1),
});
export type Decision = z.infer<typeof decisionSchema>;

/** Isolates the decision model's API: takes the prompt, returns raw model text. */
export type DecisionProvider = (prompt: string, signal?: AbortSignal) => Promise<string>;

export function modelDecisionProvider(model: ModelProvider): DecisionProvider {
  return async (prompt, signal) => {
    const r = await model.generate({
      system: "You are a careful decision analyst. Reply with ONLY a JSON object, no prose, no code fences.",
      messages: [{ role: "user", parts: [{ type: "text", text: prompt }] }],
      tools: [],
      signal,
    });
    return r.parts.filter((p) => p.type === "text").map((p) => (p as any).text).join("");
  };
}

/** Default: AiMagic backend pool, optionally pinned to COATCARD_DECISION_MODEL. */
export function defaultDecisionProvider(env = process.env): DecisionProvider {
  const decisionModel = env.COATCARD_DECISION_MODEL?.trim();
  const nextEnv = decisionModel ? { ...env, COATCARD_MODELS: decisionModel } : env;
  let p: DecisionProvider | undefined;
  return (prompt, signal) => (p ??= modelDecisionProvider(aimagicPoolFromEnv(nextEnv)))(prompt, signal);
}

export function buildDecisionPrompt(i: DecideInput): string {
  return [
    `Question: ${i.question}`,
    `Options:\n${i.options.map((o) => `- ${o.id}: ${o.label}${o.pros?.length ? ` | pros: ${o.pros.join("; ")}` : ""}${o.cons?.length ? ` | cons: ${o.cons.join("; ")}` : ""}`).join("\n")}`,
    i.criteria?.length ? `Criteria: ${i.criteria.join("; ")}` : "",
    `Respond with JSON: {"choice": <option id>, "ranking": [<option ids best to worst>], "rationale": string, "confidence": number 0..1}`,
  ].filter(Boolean).join("\n\n");
}

/** Candidate JSON objects in model text: whole text, fenced blocks, then each balanced {...} span. */
function jsonCandidates(text: string): string[] {
  const out = [text.trim()];
  for (const f of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) out.push(f[1].trim());
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "{") continue;
    let depth = 0, inStr = false;
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (inStr) { if (c === "\\") j++; else if (c === '"') inStr = false; }
      else if (c === '"') inStr = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) { out.push(text.slice(i, j + 1)); break; }
    }
  }
  return out;
}

export function parseDecision(text: string, ids: Set<string>): Decision {
  let lastErr = "no JSON object";
  for (const c of jsonCandidates(text)) {
    let raw: any;
    try { raw = JSON.parse(c); } catch { continue; }
    if (!raw || typeof raw !== "object") continue;
    // Be lenient about harmless drift: confidence on a 0-100 scale or out of range, rankings with unknown/missing/duplicate ids.
    if (typeof raw.confidence === "number") raw.confidence = Math.min(1, Math.max(0, raw.confidence > 1 && raw.confidence <= 100 ? raw.confidence / 100 : raw.confidence));
    const r = decisionSchema.safeParse(raw);
    if (!r.success) { lastErr = r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "); continue; }
    const d = r.data;
    if (!ids.has(d.choice)) { lastErr = `choice "${d.choice}" is not an option id`; continue; }
    const ranking = [...new Set([d.choice, ...d.ranking.filter((x) => ids.has(x)), ...ids])];
    return { ...d, ranking };
  }
  throw new Error(lastErr);
}

export function makeDecideTool(provider: DecisionProvider = defaultDecisionProvider()): Tool {
  return {
    name: "decide",
    description: "Ask a dedicated decision model to evaluate analytical trade-offs among technical or approach options when you need a structured choice before acting. Do not use it to bypass asking the user for approval or preferences, and never let it override explicit user instructions.",
    risk: "read",
    schema: decideSchema,
    async run(input: DecideInput, ctx) {
      const ids = new Set(input.options.map((o) => o.id));
      let prompt = buildDecisionPrompt(input);
      let lastErr = "";
      for (let attempt = 0; attempt < 2; attempt++) {
        const text = await provider(prompt, ctx.signal);
        try {
          return JSON.stringify(parseDecision(text, ids));
        } catch (e) {
          lastErr = e instanceof Error ? e.message : String(e);
          prompt += `\n\nYour previous reply was invalid (${lastErr}). Reply with ONLY the JSON object.`;
        }
      }
      throw new Error(`Decision model returned malformed output: ${lastErr}`);
    },
  };
}
