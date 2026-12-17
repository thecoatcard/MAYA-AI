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
  constructor(message: string, public code: "timeout" | "remote" | "not_sent" | "delivery_unknown" = "remote") { super(message); this.name = "RpcError"; }
}
/** The backend answered but does not implement the method (older sidecar). */
export const isUnsupported = (e: unknown) => e instanceof RpcError && e.code === "remote" && /unknown method/i.test(e.message);

const SEND_UNCERTAIN = "The assistant could not confirm delivery. No request was automatically retried.";
const SEND_REFUSED = "The local assistant did not accept the request. Try again once it is ready.";
// Only these exact native responses are known to be produced before the stdin write.
const nativePrewriteErrors = new Set([
  "forbidden", "bad line", "reserved main message", "AiMagic connection sync is pending.",
  "Desktop service is not ready. Try again once it reconnects.",
  "AiMagic connection changed. Try again once it syncs.",
  "Desktop service disconnected.", "Desktop service is busy. Try again shortly.",
]);

function bridgeDispatchError(error: unknown): RpcError {
  const message = error instanceof Error ? error.message : "";
  const nativeMessage = message.replace(/^Error invoking remote method ['"]rpc_send['"]: (?:Error: )?/, "");
  return nativePrewriteErrors.has(nativeMessage)
    ? new RpcError(SEND_REFUSED, "not_sent")
    : new RpcError(SEND_UNCERTAIN, "delivery_unknown");
}

function sendFailure(error: unknown): RpcError {
  return error instanceof RpcError && (error.code === "not_sent" || error.code === "delivery_unknown")
    ? error : new RpcError(SEND_UNCERTAIN, "delivery_unknown");
}

/** Transport core over a line sender; the caller feeds incoming lines to `dispatch`. */
export function createRpcCore(send: (line: string) => unknown, timeoutMs = 15000) {
  const handlers = new Set<Handler>();
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  let nextId = 1, nextCallId = 1;
  const take = (id: number) => {
    const entry = pending.get(id);
    if (entry) { pending.delete(id); clearTimeout(entry.timer); }
    return entry;
  };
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
          p.reject(new RpcError("The local assistant stopped before responding. No request was automatically retried.", "delivery_unknown"));
        }
      }
      return emit(m.event, m.data);
    }
    const p = typeof m.id === "number" ? take(m.id) : undefined;
    if (p) {
      if (m.error !== undefined) p.reject(new RpcError(String(typeof m.error === "string" ? m.error : m.error?.message ?? m.error)));
      else p.resolve(m.result);
    } else if (m.error && (m.id == null || (typeof m.id === "string" && m.id.startsWith("c:")))) {
      emit("error", { message: String(m.error) });
    }
  };
  const transport: Transport = {
    call(method, params) {
      const fail = (error: unknown) => emit("error", { message: sendFailure(error).message });
      try {
        // Fire-and-forget IDs are disjoint, so late errors cannot notify twice for finished requests.
        void Promise.resolve(send(JSON.stringify({ id: `c:${nextCallId++}`, method, params }))).catch(fail);
      } catch (error) { fail(error); }
    },
    request: <T = any>(method: string, params?: unknown, requestTimeout = timeoutMs) => new Promise<T>((resolve, reject) => {
      const id = nextId++;
      let line: string;
      try { line = JSON.stringify({ id, method, params }); }
      catch { reject(new RpcError("The request could not be prepared and was not sent.", "not_sent")); return; }
      const timer = setTimeout(() => take(id)?.reject(new RpcError(`${method} timed out`, "timeout")), requestTimeout);
      pending.set(id, { resolve, reject, timer });
      const fail = (error: unknown) => take(id)?.reject(sendFailure(error));
      try { void Promise.resolve(send(line)).catch(fail); }
      catch (error) { fail(error); }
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
    core = createRpcCore(async (line) => {
      try { await bridge.send(line); }
      catch (error) { throw bridgeDispatchError(error); }
    });
    bridge.onLine(core.dispatch);
  } else {
    const base = (import.meta as any).env?.VITE_BRIDGE ?? "http://127.0.0.1:8787";
    core = createRpcCore(async (line) => {
      const response = await fetch(`${base}/rpc`, { method: "POST", body: line });
      if (!response.ok) throw new RpcError(SEND_UNCERTAIN, "delivery_unknown");
    });
    new EventSource(`${base}/events`).onmessage = (e) => core.dispatch(e.data);
  }
  return core.transport;
}
