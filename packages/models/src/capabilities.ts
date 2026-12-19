// Exact GenerateContent function-calling models only. A catalogue entry for
// generateContent alone does not prove native tool support. Live uses Bidi.
const agentic = ["gemini-3-flash-preview", "gemini-2.5-flash"];
const fast = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.1-flash-lite-preview", "gemini-2.5-flash-lite"];
export function supportsFunctions(model: string) {
  return agentic.includes(model) || fast.includes(model);
}
export function rankModel(model: string, tools: boolean, reasoning: boolean) {
  if (tools || reasoning) return agentic.includes(model) ? 0 : model === "auto" ? 1 : 2;
  return fast.includes(model) ? 0 : 1;
}
