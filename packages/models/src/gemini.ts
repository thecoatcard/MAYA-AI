import { GoogleGenAI } from "@google/genai";
import { registerSecret, type GenerateRequest, type Message, type ModelProvider, type Part, type StreamDelta } from "@coatcard/core";

/** One client per API key for the whole process: connection reuse (keep-alive) and no per-call setup. */
const clients = new Map<string, GoogleGenAI>();
const clientFor = (apiKey: string) => clients.get(apiKey) ?? (clients.set(apiKey, new GoogleGenAI({ apiKey })), clients.get(apiKey)!);

export function gemini(opts: { apiKey: string; model?: string }): ModelProvider {
  registerSecret(opts.apiKey);
  const ai = clientFor(opts.apiKey);
  const model = opts.model ?? "gemini-3.8-flash";

  const toContent = (m: Message) => {
    // Replay Gemini's own content verbatim (keeps thought signatures valid).
    if (m.raw) return m.raw as any;
    // Gemini 3.x rejects function calls without a thought signature. When the original (model-specific)
    // payload is unavailable (failover to another model, resumed session, compaction), send Google's documented
    // bypass value on the first call of the turn.
    let signed = false;
    return {
      role: m.role,
      parts: m.parts.map((p) =>
        p.type === "text"
          ? { text: p.text }
          : p.type === "image"
            ? p.data ? { inlineData: { mimeType: p.mime, data: p.data } } : { text: `[image: ${p.name ?? "image"}, omitted]` } // Gemini Part.inlineData = Blob {mimeType, data(base64)}
            : p.type === "call"
            ? { functionCall: { id: p.id, name: p.name, args: p.args }, ...(signed ? {} : ((signed = true), { thoughtSignature: "skip_thought_signature_validator" })) }
            : { functionResponse: { id: p.id, name: p.name, response: p.isError ? { error: p.output } : { output: p.output } } },
      ),
    };
  };

  /** Models that rejected thinkingConfig / the thinking level once: never send it again (per adapter = per model). */
  let noThinking = false;
  let noLevel = false;
  const lowDefault = process.env.COATCARD_THINKING_DEFAULT !== "model";
  const wantThoughts = process.env.COATCARD_THOUGHTS !== "off";
  /** thinking:true => high budget; thinking:false => cheap budget (fast turns); undefined => model default. */
  const levelConfig = (thinking?: boolean) => {
    if (thinking === true) return /gemini-3/.test(model) ? { thinkingLevel: "HIGH" as any } : /gemini-2\.5/.test(model) ? { thinkingBudget: 8192 } : {};
    if (thinking === false && lowDefault) return /gemini-3/.test(model) ? { thinkingLevel: "LOW" as any } : /gemini-2\.5/.test(model) ? { thinkingBudget: 1024 } : {};
    return {};
  };
  const thinkingConfig = (thinking: boolean | undefined, withLevel: boolean) => ({
    includeThoughts: wantThoughts,
    ...(withLevel ? levelConfig(thinking) : {}),
  });
  const isThinkingRejection = (e: any) => (e?.status === 400 || e?.code === 400) && /think|thought/i.test(String(e?.message ?? e));

  type Mode = "full" | "basic" | "none";
  /**
   * Runs `call(mode)`. A 400 about thinking (before any output) degrades one step and remembers it:
   * full (level/budget + summaries) -> basic (summaries only) -> none.
   */
  async function withThinkingFallback<T>(thinking: boolean | undefined, call: (mode: Mode) => Promise<T>, started: () => boolean = () => false): Promise<T> {
    const hasLevel = Object.keys(levelConfig(thinking)).length > 0;
    let mode: Mode = noThinking ? "none" : noLevel || !hasLevel ? "basic" : "full";
    for (;;) {
      try {
        return await call(mode);
      } catch (e) {
        if (mode === "none" || !isThinkingRejection(e) || started()) throw e;
        if (mode === "full") { noLevel = true; mode = "basic"; } else { noThinking = true; mode = "none"; }
      }
    }
  }

  const config = ({ system, tools, signal, thinking }: GenerateRequest, mode: Mode = "full") => ({
    systemInstruction: system,
    abortSignal: signal,
    ...(mode !== "none" ? { thinkingConfig: thinkingConfig(thinking, mode === "full") } : {}),
    tools: tools.length
      ? [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters })) }]
      : undefined,
  });

  const usageOf = (u: any): Message["usage"] | undefined =>
    u ? {
      ...(typeof u.promptTokenCount === "number" ? { inputTokens: u.promptTokenCount } : {}),
      ...(typeof u.candidatesTokenCount === "number" ? { outputTokens: u.candidatesTokenCount } : {}),
      ...(typeof u.thoughtsTokenCount === "number" ? { thoughtTokens: u.thoughtsTokenCount } : {}),
      ...(typeof u.cachedContentTokenCount === "number" ? { cachedTokens: u.cachedContentTokenCount } : {}),
    } : undefined;

  const toMessage = (content: any, finishReason?: string, usageMetadata?: any): Message => {
    let n = 0;
    const parts: Part[] = ((content?.parts ?? []) as any[]).flatMap((p): Part[] => {
      if (p.functionCall) {
        return [{ type: "call", id: p.functionCall.id ?? `call_${Date.now()}_${n++}`, name: p.functionCall.name ?? "", args: (p.functionCall.args ?? {}) as Record<string, unknown> }];
      }
      return p.text && !p.thought ? [{ type: "text", text: p.text }] : [];
    });
    const thoughts = ((content?.parts ?? []) as any[]).filter((p) => p.thought && typeof p.text === "string").map((p) => p.text).join("");
    const usage = usageOf(usageMetadata);
    return { role: "model", parts, raw: content, ...(finishReason ? { finishReason } : {}), ...(thoughts ? { thoughts } : {}), ...(usage && Object.keys(usage).length ? { usage } : {}) };
  };

  const reasonOf = (r: any): string | undefined =>
    r?.candidates?.[0]?.finishReason ?? (r?.promptFeedback?.blockReason ? `BLOCKED:${r.promptFeedback.blockReason}` : undefined);

  return {
    async generate(req) {
      const res = await withThinkingFallback(req.thinking, (w) => ai.models.generateContent({ model, contents: req.messages.map(toContent), config: config(req, w) }));
      req.onFirstChunk?.();
      return toMessage(res.candidates?.[0]?.content, reasonOf(res), res.usageMetadata);
    },
    async stream(req, onDelta: (d: StreamDelta) => void) {
      let started = false;
      return withThinkingFallback(req.thinking, async (w) => {
        const it = await ai.models.generateContentStream({ model, contents: req.messages.map(toContent), config: config(req, w) });
        const acc: any[] = [];
        let reason: string | undefined;
        let usage: any;
        for await (const chunk of it) {
          if (!started) req.onFirstChunk?.();
          started = true;
          reason = reasonOf(chunk) ?? reason;
          usage = chunk.usageMetadata ?? usage;
          for (const p of chunk.candidates?.[0]?.content?.parts ?? []) {
            const last = acc[acc.length - 1];
            // Merge consecutive plain text fragments; keep everything else (calls, signatures) verbatim.
            if (typeof p.text === "string" && !p.functionCall && last && typeof last.text === "string" && !last.functionCall && !!last.thought === !!p.thought) {
              last.text += p.text;
              if (p.thoughtSignature) last.thoughtSignature = p.thoughtSignature;
            } else acc.push({ ...p });
            if (p.text && !p.thought) onDelta({ type: "text", text: p.text });
            else if (p.text && p.thought) onDelta({ type: "thought", text: p.text });
          }
        }
        return toMessage({ role: "model", parts: acc }, reason, usage);
      }, () => started);
    },
  };
}

/** Read-only key check for the Connections test: lists one model with this exact key (no generation, no cost). Throws on a rejected key. */
export async function checkGeminiKey(apiKey: string, signal?: AbortSignal): Promise<void> {
  registerSecret(apiKey);
  await clientFor(apiKey).models.list({ config: { pageSize: 1, abortSignal: signal } });
}
