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
      startup?: import("./components/DesktopStartup.js").DesktopStartupApi;
      updates?: import("./pages/settings/UpdatesSection.js").UpdatesApi;
      secrets?: SecretsApi; versions?: { electron?: string; chrome?: string; node?: string; platform?: string };
      pickFolder?(): Promise<string | null>; openPath?(path: string): Promise<void>; openExternal?(url: string): Promise<void>; win?: WinApi;
    };
  }
}

export class RpcError extends Error {
  constructor(message: string, public code: "timeout" | "remote" = "remote") { super(message); this.name = "RpcError"; }
}
/** The backend answered but does not implement the method (older sidecar). */
export const isUnsupported = (e: unknown) => e instanceof RpcError && /unknown method/i.test(e.message);

/** Transport core over a line sender; the caller feeds incoming lines to `dispatch`. */
export function createRpcCore(send: (line: string) => void, timeoutMs = 15000) {
  const handlers = new Set<Handler>();
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  let nextId = 1;
  const emit: Handler = (ev, d) => handlers.forEach((h) => h(ev, d));
  const dispatch = (line: string) => {
    let m: any;
    try { m = JSON.parse(line); } catch { return; }
    if (!m || typeof m !== "object") return;
    if (m.event) {
      if (m.event === "sidecar.disconnected") {
        const interrupted = [...pending.values()];
        pending.clear();
        for (const p of interrupted) {
          clearTimeout(p.timer);
          p.reject(new RpcError("The local assistant stopped before responding. No request was automatically retried."));
        }
      }
      return emit(m.event, m.data);
    }
    const p = typeof m.id === "number" ? pending.get(m.id) : undefined;
    if (p) {
      pending.delete(m.id); clearTimeout(p.timer);
      if (m.error !== undefined) p.reject(new RpcError(String(typeof m.error === "string" ? m.error : m.error?.message ?? m.error)));
      else p.resolve(m.result);
    } else if (m.error) emit("error", { message: String(m.error) });
  };
  const transport: Transport = {
    call: (method, params) => send(JSON.stringify({ id: nextId++, method, params })),
    request: <T = any>(method: string, params?: unknown, requestTimeout = timeoutMs) => new Promise<T>((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => { pending.delete(id); reject(new RpcError(`${method} timed out`, "timeout")); }, requestTimeout);
      pending.set(id, { resolve, reject, timer });
      try { send(JSON.stringify({ id, method, params })); } catch (e) { pending.delete(id); clearTimeout(timer); reject(e as Error); }
    }),
    onEvent: (h) => { handlers.add(h); return () => handlers.delete(h); },
  };
  return { dispatch, transport, emit };
}

export function createTransport(): Transport {
  if (typeof location !== "undefined" && new URLSearchParams(location.search).get("mock") === "1") return createMockTransport();
  const bridge = typeof window !== "undefined" ? window.coatcard : undefined; // Electron preload API
  let core: ReturnType<typeof createRpcCore>;
  if (bridge) {
    core = createRpcCore((line) => { bridge.send(line).catch((e) => core.emit("error", { message: String(e?.message ?? e) })); });
    bridge.onLine(core.dispatch);
  } else {
    const base = (import.meta as any).env?.VITE_BRIDGE ?? "http://127.0.0.1:8787";
    core = createRpcCore((line) => { fetch(`${base}/rpc`, { method: "POST", body: line }).catch(() => {}); });
    new EventSource(`${base}/events`).onmessage = (e) => core.dispatch(e.data);
  }
  return core.transport;
}
