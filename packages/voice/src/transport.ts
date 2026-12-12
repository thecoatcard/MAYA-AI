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
const SETUP_TIMEOUT_MS = 10_000;

/** Real transport over @google/genai ai.live.connect. Waits for `setupComplete` before resolving. */
export const geminiTransport: TransportFactory = (a) => {
  const ai = new GoogleGenAI({ apiKey: a.key });
  const h = a.handlers;
  let closed = false;
  let ready = false;
  let settled = false;
  let session: Session | undefined;

  return new Promise<LiveTransport>((resolve, reject) => {
    const cleanupSession = () => {
      closed = true;
      try { session?.close(); } catch {}
    };
    const failSetup = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupSession();
      reject(err instanceof Error || (err && typeof err === "object") ? err : new Error(String(err ?? "Gemini Live setup failed")));
    };
    const timer = setTimeout(() => {
      failSetup(Object.assign(new Error("DEADLINE_EXCEEDED: Gemini Live setup timed out"), { status: 408 }));
    }, SETUP_TIMEOUT_MS);
    (timer as any).unref?.();

    const maybeResolve = () => {
      if (settled || !ready || !session) return;
      settled = true;
      clearTimeout(timer);
      const s = session;
      resolve({
        sendAudio: (pcm) => s.sendRealtimeInput({ audio: { data: b64(pcm), mimeType: "audio/pcm;rate=16000" } }),
        sendText: (text) => s.sendClientContent({ turns: [{ role: "user", parts: [{ text }] }], turnComplete: true }),
        sendToolResponses: (rs) =>
          s.sendToolResponse({
            functionResponses: rs.map((r) => ({ id: r.id, name: r.name, response: r.isError ? { error: r.output } : { output: r.output } })),
          }),
        close: () => {
          closed = true;
          try { s.close(); } catch {}
        },
      });
    };

    const onMessage = (m: LiveServerMessage) => {
      if (m.setupComplete && !ready) {
        ready = true;
        maybeResolve();
      }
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

    ai.live.connect({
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
        onerror: (e: any) => {
          const err = e?.error ?? e;
          if (!settled) failSetup(err);
          else h.onError(err);
        },
        onclose: (e: any) => {
          const reason = String(e?.reason || `code ${e?.code ?? "?"}`);
          if (!settled) failSetup(new Error(reason));
          else if (!closed) h.onClose(reason);
        },
      },
    }).then(
      (s) => {
        if (settled) {
          try { s.close(); } catch {}
          return;
        }
        session = s;
        maybeResolve();
      },
      (e) => failSetup(e),
    );
  });
};
