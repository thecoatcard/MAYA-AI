import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Permissions, ToolRegistry } from "@coatcard/core";

const connectCalls: Array<{
  apiKey: string;
  model: string;
  callbacks: {
    onmessage: (m: any) => void;
    onerror: (e: any) => void;
    onclose: (e: any) => void;
  };
  session: {
    sendRealtimeInput: ReturnType<typeof vi.fn>;
    sendClientContent: ReturnType<typeof vi.fn>;
    sendToolResponse: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  };
  resolveConnect: (s?: any) => void;
  rejectConnect: (e: unknown) => void;
}> = [];

let autoResolveConnect = true;

vi.mock("@google/genai", () => {
  return {
    Modality: { AUDIO: "AUDIO" },
    GoogleGenAI: class {
      private apiKey: string;
      live: { connect: (params: any) => Promise<any> };
      constructor(opts: { apiKey: string }) {
        this.apiKey = opts.apiKey;
        this.live = {
          connect: (params: any) => {
            const session = {
              sendRealtimeInput: vi.fn(),
              sendClientContent: vi.fn(),
              sendToolResponse: vi.fn(),
              close: vi.fn(),
            };
            let resolveConnect!: (s?: any) => void;
            let rejectConnect!: (e: unknown) => void;
            const p = new Promise<any>((res, rej) => {
              resolveConnect = (s = session) => res(s);
              rejectConnect = rej;
            });
            connectCalls.push({
              apiKey: this.apiKey,
              model: params.model,
              callbacks: params.callbacks,
              session,
              resolveConnect,
              rejectConnect,
            });
            if (autoResolveConnect) resolveConnect(session);
            return p;
          },
        };
      }
    },
  };
});

import { LiveSession } from "./session.js";
import { geminiTransport } from "./transport.js";

const tick = () => new Promise((r) => setTimeout(r, 5));

function makeEvents() {
  return {
    onAudio: vi.fn(),
    onText: vi.fn(),
    onInterrupted: vi.fn(),
    onToolStatus: vi.fn(),
    onReconnect: vi.fn(),
    onClose: vi.fn(),
  };
}

describe("geminiTransport setupComplete handshake", () => {
  beforeEach(() => {
    connectCalls.length = 0;
    autoResolveConnect = true;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits for setupComplete before resolving LiveSession.start()", async () => {
    let resolved = false;
    const startPromise = LiveSession.start({
      keys: ["k1"],
      models: ["m1"],
      system: "sys",
      tools: new ToolRegistry([]),
      permissions: new Permissions(async () => "allow"),
      ctx: { cwd: "." },
      events: makeEvents(),
      transport: geminiTransport,
      reconnectAfterMs: 0,
      maxWaitMs: 0,
    }).then((s) => {
      resolved = true;
      return s;
    });

    await tick();
    expect(connectCalls).toHaveLength(1);
    // ai.live.connect resolved, but setupComplete has NOT arrived yet
    expect(resolved).toBe(false);

    connectCalls[0].callbacks.onmessage({ setupComplete: { sessionId: "s1" } });
    const session = await startPromise;
    expect(resolved).toBe(true);

    session.sendAudio(new Uint8Array([1, 2, 3]));
    expect(connectCalls[0].session.sendRealtimeInput).toHaveBeenCalledTimes(1);
    session.close();
    expect(connectCalls[0].session.close).toHaveBeenCalledTimes(1);
  });

  it("rejects on error/close before setupComplete so LiveSession fails over to the next slot during start()", async () => {
    const events = makeEvents();
    const startPromise = LiveSession.start({
      keys: ["k1", "k2"],
      models: ["m1"],
      system: "sys",
      tools: new ToolRegistry([]),
      permissions: new Permissions(async () => "allow"),
      ctx: { cwd: "." },
      events,
      transport: geminiTransport,
      reconnectAfterMs: 0,
      maxWaitMs: 0,
    });

    await tick();
    expect(connectCalls).toHaveLength(1);
    expect(connectCalls[0].apiKey).toBe("k1");

    // Slot 1 closes before setupComplete (e.g. quota/policy error on setup)
    connectCalls[0].callbacks.onclose({ code: 1008, reason: "quota exceeded" });
    await tick();

    // Slot 1's socket is closed and LiveSession immediately fails over to slot 2 (k2)
    expect(connectCalls[0].session.close).toHaveBeenCalledTimes(1);
    expect(connectCalls).toHaveLength(2);
    expect(connectCalls[1].apiKey).toBe("k2");

    // Slot 2 fails with onerror before setupComplete
    connectCalls[1].callbacks.onerror({ error: { status: 503, message: "unavailable" } });
    // Now test slot 1/slot 2 exhausted? Wait: we only had 2 slots; let's verify slot 2 closes too!
    expect(connectCalls[1].session.close).toHaveBeenCalledTimes(1);
    await expect(startPromise).rejects.toThrow("Could not open a Gemini Live session on any key/model");
    expect(events.onClose).not.toHaveBeenCalled();
  });

  it("recovers via failover when slot 1 errors before setupComplete and slot 2 sends setupComplete", async () => {
    const startPromise = LiveSession.start({
      keys: ["k1", "k2"],
      models: ["m1"],
      system: "sys",
      tools: new ToolRegistry([]),
      permissions: new Permissions(async () => "allow"),
      ctx: { cwd: "." },
      events: makeEvents(),
      transport: geminiTransport,
      reconnectAfterMs: 0,
      maxWaitMs: 0,
    });

    await tick();
    expect(connectCalls).toHaveLength(1);
    connectCalls[0].callbacks.onerror({ error: { status: 503, message: "unavailable" } });
    await tick();

    expect(connectCalls[0].session.close).toHaveBeenCalledTimes(1);
    expect(connectCalls).toHaveLength(2);
    expect(connectCalls[1].apiKey).toBe("k2");

    connectCalls[1].callbacks.onmessage({ setupComplete: {} });
    const session = await startPromise;
    session.sendText("hello");
    expect(connectCalls[1].session.sendClientContent).toHaveBeenCalledTimes(1);
    session.close();
  });

  it("closes a late-resolving socket if error/close happened before ai.live.connect resolved", async () => {
    autoResolveConnect = false;
    const handlers = {
      onAudio: vi.fn(),
      onText: vi.fn(),
      onInterrupted: vi.fn(),
      onTurnComplete: vi.fn(),
      onToolCalls: vi.fn(),
      onResumeHandle: vi.fn(),
      onGoAway: vi.fn(),
      onError: vi.fn(),
      onClose: vi.fn(),
    };

    const p = geminiTransport({ key: "k1", model: "m1", system: "sys", tools: [], handlers });
    expect(connectCalls).toHaveLength(1);

    connectCalls[0].callbacks.onclose({ code: 1006, reason: "handshake failed" });
    await expect(p).rejects.toThrow("handshake failed");
    expect(handlers.onClose).not.toHaveBeenCalled();

    // Even if ai.live.connect resolves afterwards, the leaked session must be closed
    connectCalls[0].resolveConnect();
    await Promise.resolve();
    expect(connectCalls[0].session.close).toHaveBeenCalledTimes(1);
  });

  it("closes the socket and rejects on 10s timeout before setupComplete", async () => {
    vi.useFakeTimers();
    const handlers = {
      onAudio: vi.fn(),
      onText: vi.fn(),
      onInterrupted: vi.fn(),
      onTurnComplete: vi.fn(),
      onToolCalls: vi.fn(),
      onResumeHandle: vi.fn(),
      onGoAway: vi.fn(),
      onError: vi.fn(),
      onClose: vi.fn(),
    };

    const p = geminiTransport({ key: "k1", model: "m1", system: "sys", tools: [], handlers });
    const rejection = expect(p).rejects.toThrow(/timed out/i);

    await vi.advanceTimersByTimeAsync(9_999);
    expect(connectCalls[0].session.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await rejection;
    expect(connectCalls[0].session.close).toHaveBeenCalledTimes(1);
    expect(handlers.onError).not.toHaveBeenCalled();
    expect(handlers.onClose).not.toHaveBeenCalled();
  });
});
