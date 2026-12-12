import { createMockTransport } from "./mock/mockTransport.js";
import type { SecretsApi } from "./lib/secrets.js";
import type { TerminalBridge } from "./lib/terminalBridge.js";

export type Handler = (event: string, data: any) => void;
export interface Transport {
  /** Fire-and-forget. Errors arrive as `error` events. */
  call(method: string, params?: unknown): void;
  /** Request/response: resolves with `result`, rejects with an Error carrying the sidecar message. */
  request<T = any>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
  onEvent(h: Handler): () => void;
  dispose?(): void;
  /** True for the built-in in-memory mock (?mock=1). */
  mock?: boolean;
  /** In-memory secret store, only on the mock transport (Electron has `window.coatcard.secrets`). */
  secrets?: SecretsApi;
}

export interface WinApi {
  minimize(): void; toggleMaximize(): void; close(): void;
  isMaximized(): Promise<boolean>; onMaximizeChange(cb: (maximized: boolean) => void): () => void;
}
declare global {
  interface Window {
    coatcard?: {
      send(line: string): Promise<void>; onLine(cb: (line: string) => void): () => void;
      terminal?: TerminalBridge;
      instagram?: {
        open(): Promise<void>;
        clear(): Promise<void>;
        onSelection(cb: (text: string) => void): () => void;
      };
      updates?: import("./pages/settings/UpdatesSection.js").UpdatesApi;
      secrets?: SecretsApi; versions?: { electron?: string; chrome?: string; node?: string; platform?: string };
      pickFolder?(): Promise<string | null>; openPath?(path: string): Promise<void>; openExternal?(url: string): Promise<void>; win?: WinApi;
    };
  }
}

export class RpcError extends Error {
  constructor(message: string, public code: "timeout" | "remote" | "disconnected" = "remote") { super(message); this.name = "RpcError"; }
}
/** The backend answered but does not implement the method (older sidecar). */
export const isUnsupported = (e: unknown) => e instanceof RpcError && /unknown method/i.test(e.message);

// IDs must survive remounts. An old account's delayed reply cannot resolve a new request.
let nextBridgeId = 1;
type Subscribe = (dispatch: (line: string) => void, emit: Handler) => () => void;
export function createRpcCore(send: (line: string) => unknown, timeoutMs = 15000, subscribe?: Subscribe) {
  let localId = 1;
  const nextId = () => subscribe ? nextBridgeId++ : localId++;
  const handlers = new Set<Handler>();
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  let off: (() => void) | undefined;
  const disconnect = (message: string) => {
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new RpcError(message, "disconnected")); }
    pending.clear();
  };
  const emit: Handler = (ev, d) => {
    if (ev === "transport.disconnected") disconnect(d?.message || "Connection lost");
    handlers.forEach((h) => h(ev, d));
  };
  const dispatch = (line: string) => {
    let m: any;
    try { m = JSON.parse(line); } catch { return; }
    if (!m || typeof m !== "object") return;
    if (m.event) return emit(m.event, m.data);
    const p = typeof m.id === "number" ? pending.get(m.id) : undefined;
    if (p) {
      pending.delete(m.id); clearTimeout(p.timer);
      if (m.error !== undefined) p.reject(new RpcError(String(typeof m.error === "string" ? m.error : m.error?.message ?? m.error)));
      else p.resolve(m.result);
    } else if (m.error) emit("error", { message: String(m.error) });
  };
  const listen = () => { off ??= subscribe?.(dispatch, emit); };
  const transmit = (id: number, method: string, params: unknown, request: boolean) => {
    const failed = (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (!request) { emit("error", { message }); return; }
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      clearTimeout(p.timer);
      p.reject(new RpcError(message, "disconnected"));
    };
    try { listen(); void Promise.resolve(send(JSON.stringify({ id, method, params }))).catch(failed); }
    catch (e) { failed(e); }
  };
  const transport: Transport = {
    call: (method, params) => transmit(nextId(), method, params, false),
    request: <T = any>(method: string, params?: unknown, requestTimeout = timeoutMs) => new Promise<T>((resolve, reject) => {
      const id = nextId();
      const timer = setTimeout(() => { pending.delete(id); reject(new RpcError(`${method} timed out`, "timeout")); }, requestTimeout);
      pending.set(id, { resolve, reject, timer });
      transmit(id, method, params, true);
    }),
    onEvent: (h) => { listen(); handlers.add(h); return () => handlers.delete(h); },
    dispose() { off?.(); off = undefined; handlers.clear(); disconnect("Connection closed"); },
  };
  return { dispatch, transport, emit };
}

export function createTransport(): Transport {
  if (typeof location !== "undefined" && new URLSearchParams(location.search).get("mock") === "1") return createMockTransport();
  const bridge = typeof window !== "undefined" ? window.coatcard : undefined; // Electron preload API
  if (bridge) {
    return createRpcCore((line) => bridge.send(line), undefined, (dispatch) => bridge.onLine(dispatch)).transport;
  }
  const base = (import.meta as any).env?.VITE_BRIDGE ?? "http://127.0.0.1:8787";
  return createRpcCore(async (line) => {
    const res = await fetch(`${base}/rpc`, { method: "POST", body: line });
    if (!res.ok) throw new Error(`The local bridge rejected the request (HTTP ${res.status}).`);
  }, undefined, (dispatch, emit) => {
    const events = new EventSource(`${base}/events`);
    let disconnected = false;
    events.onmessage = (e) => dispatch(e.data);
    events.onerror = () => {
      if (!disconnected) emit("transport.disconnected", { message: "Lost connection to the local bridge." });
      disconnected = true;
    };
    events.onopen = () => { if (disconnected) emit("transport.ready", {}); disconnected = false; };
    return () => events.close();
  }).transport;
}
