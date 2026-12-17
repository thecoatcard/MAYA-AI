import { afterEach, describe, expect, it, vi } from "vitest";
import { speechChunks, speechProblem, startSpeech, stopSpeaking, stripMarkdown } from "./speech.js";
import { RpcError, type Transport } from "../transport.js";

describe("managed playback", () => {
  afterEach(() => { stopSpeaking(); vi.unstubAllGlobals(); });

  it("V26/V27 directs sign-in and quota to AiMagic Connections", () => {
    expect(speechProblem(new RpcError("Sign in to AiMagic to use Speak."), true)).toMatch(/Sign in to AiMagic.*Connections/);
    const quota = speechProblem(new RpcError("AiMagic quota limit reached."), true);
    expect(quota).toContain("AiMagic quota");
    expect(quota).not.toContain("Gemini");
  });

  it("V28 preserves identifiers and multiplication while speaking emphasis as content", () => {
    expect(stripMarkdown("Use `snake_case` and foo_bar. **Multiply** 2 * 3 and *read* this.")).toBe("Use snake_case and foo_bar. Multiply 2 * 3 and read this.");
  });

  it("V29 overlaps one next chunk, cancels it on Stop, and does not play stale audio", async () => {
    const sources: Array<{ onended?: (() => void) | null; start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = [];
    class Context {
      state = "running";
      destination = {};
      resume = async () => {};
      close = async () => { this.state = "closed"; };
      createBuffer = () => ({ getChannelData: () => new Float32Array(1) });
      createBufferSource() {
        const source = { onended: null, start: vi.fn(), stop: vi.fn(), disconnect: vi.fn(), connect: vi.fn() };
        sources.push(source);
        return source;
      }
    }
    vi.stubGlobal("AudioContext", Context);
    const requests: Array<{ id: string; text: string; resolve: (value: { pcmBase64: string; sampleRate: number }) => void }> = [];
    const cancelled: string[] = [];
    const transport = { request: (method: string, data: { text: string; requestId: string }) => {
      if (method === "speech.cancel") { cancelled.push(data.requestId); return Promise.resolve({}); }
      return new Promise<{ pcmBase64: string; sampleRate: number }>((resolve) => requests.push({ id: data.requestId, text: data.text, resolve }));
    } } as Transport;
    const audio = { pcmBase64: "AQI=", sampleRate: 24000 };
    const finish = vi.fn();
    const stop = startSpeech(transport, ["first", "second", "third"], vi.fn(), finish);
    await vi.waitFor(() => expect(requests.map((r) => r.text)).toEqual(["first"]));
    requests[0]!.resolve(audio);
    await vi.waitFor(() => expect(requests.map((r) => r.text)).toEqual(["first", "second"]));
    expect(sources).toHaveLength(1);
    expect(sources[0]!.start).toHaveBeenCalledOnce();
    stop();
    expect(cancelled).toEqual([requests[1]!.id]);
    requests[1]!.resolve(audio);
    await Promise.resolve();
    expect(sources).toHaveLength(1);
    expect(sources[0]!.stop).toHaveBeenCalledOnce();
    expect(finish).toHaveBeenCalledOnce();
  });
});

describe("stripMarkdown", () => {
  it("removes formatting", () => {
    expect(stripMarkdown("# Title\n\nSome **bold** and `code` and [a link](http://x.y).\n\n- one\n- two\n\n```ts\nconst a=1;\n```\nDone")).toBe("Title Some bold and code and a link. one two Done");
  });
});

describe("speechChunks", () => {
  it("splits long replies at sentence boundaries without dropping text", () => {
    const first = "Gemini can read this aloud. ".repeat(80).trimEnd();
    const second = "दूसरा वाक्य। ".repeat(60).trimEnd();
    const chunks = [...speechChunks(`${first} ${second}`)];
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]).toMatch(/[.।]$/);
    expect(chunks.every((chunk) => chunk.length <= 2400)).toBe(true);
    expect(chunks.join(" ")).toBe(`${first} ${second}`);
  });

  it("keeps surrogate pairs intact when a long token has no word boundary", () => {
    const text = `${"a".repeat(2399)}😀tail`;
    const chunks = [...speechChunks(text)];
    expect(chunks).toEqual(["a".repeat(2399), "😀tail"]);
    expect([...speechChunks("```ts\nconst a = 1;\n```")]).toEqual([]);
  });
});
