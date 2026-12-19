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
