import { GoogleGenAI, Modality, type LiveServerMessage, type Session } from "@google/genai";
import type { ToolSpec } from "@coatcard/core";

export interface ToolCallReq { id: string; name: string; args: Record<string, unknown> }
export interface ToolResp { id: string; name: string; output: string; isError?: boolean }

export interface TransportHandlers {
  onAudio(pcm24k: Uint8Array): void;
  onText(text: string, role: "user" | "model"): void;
  onInterrupted(): void;
  onTurnComplete(): void;
  onToolCalls(calls: ToolCallReq[]): void;
  onResumeHandle(handle: string): void;
  /** Server says the session will end soon. */
  onGoAway(): void;
  onError(e: unknown): void;
  onClose(reason: string): void;
}
export interface ConnectArgs {
  key: string; model: string; system: string; tools: ToolSpec[]; resumeHandle?: string; handlers: TransportHandlers;
}
export interface LiveTransport {
  sendAudio(pcm16k: Uint8Array): void;
  sendText(text: string): void;
  sendToolResponses(r: ToolResp[]): void;
  close(): void;
}
export type TransportFactory = (a: ConnectArgs) => Promise<LiveTransport>;

const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");

/** Real transport over @google/genai ai.live.connect. */
export const geminiTransport: TransportFactory = async (a) => {
  const ai = new GoogleGenAI({ apiKey: a.key });
  const h = a.handlers;
  let closed = false;
  const onMessage = (m: LiveServerMessage) => {
    const sc = m.serverContent;
    if (sc) {
      if (sc.interrupted) h.onInterrupted();
      for (const p of sc.modelTurn?.parts ?? []) {
        const d = p.inlineData?.data;
        if (d) h.onAudio(new Uint8Array(Buffer.from(d, "base64")));
      }
      if (sc.inputTranscription?.text) h.onText(sc.inputTranscription.text, "user");
      if (sc.outputTranscription?.text) h.onText(sc.outputTranscription.text, "model");
      if (sc.turnComplete) h.onTurnComplete();
    }
    if (m.toolCall?.functionCalls?.length) {
      h.onToolCalls(
        m.toolCall.functionCalls.map((c, i) => ({ id: c.id ?? `${c.name}-${i}`, name: c.name ?? "", args: (c.args ?? {}) as Record<string, unknown> })),
      );
    }
    const u = m.sessionResumptionUpdate;
    if (u?.resumable && u.newHandle) h.onResumeHandle(u.newHandle);
    if (m.goAway) h.onGoAway();
  };
  const session: Session = await ai.live.connect({
    model: a.model,
    config: {
      responseModalities: [Modality.AUDIO],
      systemInstruction: a.system,
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      sessionResumption: a.resumeHandle ? { handle: a.resumeHandle } : {},
      tools: a.tools.length
        ? [{ functionDeclarations: a.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters })) }]
        : undefined,
    },
    callbacks: {
      onmessage: onMessage,
      onerror: (e: any) => h.onError(e?.error ?? e),
      onclose: (e: any) => {
        if (!closed) h.onClose(String(e?.reason || `code ${e?.code ?? "?"}`));
      },
    },
  });
  return {
    sendAudio: (pcm) => session.sendRealtimeInput({ audio: { data: b64(pcm), mimeType: "audio/pcm;rate=16000" } }),
    sendText: (text) => session.sendClientContent({ turns: [{ role: "user", parts: [{ text }] }], turnComplete: true }),
    sendToolResponses: (rs) =>
      session.sendToolResponse({
        functionResponses: rs.map((r) => ({ id: r.id, name: r.name, response: r.isError ? { error: r.output } : { output: r.output } })),
      }),
    close: () => {
      closed = true;
      try { session.close(); } catch {}
    },
  };
};
