import { isUnsupported, RpcError, type Transport } from "../transport.js";
import { APP_NAME } from "./appName.js";
import { parseBlocks, type Block, type Inline } from "./markdown.js";

export const speechSupported = () => typeof AudioContext !== "undefined";

const CHUNK_SIZE = 2400;
const REQUEST_TIMEOUT_MS = 65_000;
let active: AbortController | undefined;

export function stopSpeaking() {
  const playback = active;
  active = undefined;
  playback?.abort();
}

function inlineText(parts: Inline[]): string {
  return parts.map((p) => {
    switch (p.t) {
      case "text": case "math": case "code": return p.v;
      case "img": return p.alt;
      default: return inlineText(p.c);
    }
  }).join("");
}

function blockText(blocks: Block[]): string {
  return blocks.map((b) => {
    switch (b.t) {
      case "p": case "h": return inlineText(b.c);
      case "quote": return blockText(b.blocks);
      case "callout": return [b.title ? inlineText(b.title) : "", blockText(b.blocks)].join(" ");
      case "list": return b.items.map((item) => blockText(item.blocks)).join(" ");
      case "table": return [b.head, ...b.rows].flat().map(inlineText).join(" ");
      case "math": return b.tex;
      case "code": case "hr": return "";
    }
  }).join(" ");
}

export function stripMarkdown(md: string): string {
  return blockText(parseBlocks(md)).replace(/\s+/g, " ").trim();
}

/** Prefer sentence boundaries, then word boundaries, without splitting Unicode surrogate pairs. */
export function* speechChunks(text: string): Generator<string> {
  let rest = stripMarkdown(text);
  while (rest.length > CHUNK_SIZE) {
    const window = rest.slice(0, CHUNK_SIZE);
    const sentences = [...window.matchAll(/[.!?।！？。][”"')\]]*\s/g)];
    const sentence = sentences.at(-1);
    const word = window.lastIndexOf(" ");
    let end = sentence && sentence.index >= CHUNK_SIZE / 2
      ? sentence.index + sentence[0].length
      : word >= CHUNK_SIZE / 2 ? word : CHUNK_SIZE;
    const tail = rest.charCodeAt(end - 1);
    if (tail >= 0xd800 && tail <= 0xdbff) end--;
    yield rest.slice(0, end).trimEnd();
    rest = rest.slice(end).trimStart();
  }
  if (rest) yield rest;
}

interface SpeechAudio { pcmBase64: string; sampleRate: number }

export function speechProblem(error: unknown, requesting: boolean): string {
  if (!requesting) return `${APP_NAME} couldn’t play the speech audio. Check your audio output and try again.`;
  if (isUnsupported(error)) return `Restart ${APP_NAME} to update the Speak backend, then try again.`;
  const message = error instanceof RpcError ? error.message : "";
  if (/quota|rate limit/i.test(message)) return "Speak reached your AiMagic usage limit. Check your AiMagic quota in Settings > Connections, or wait and try again.";
  if (/sign in to aimagic|aiMagic.*sign.in|session.*expired/i.test(message)) return "Sign in to AiMagic in Settings > Connections to use Speak.";
  if (/timed out|too long|did not respond in time/i.test(message)) return "AiMagic took too long to generate speech. Try again.";
  if (/playable speech audio/i.test(message)) return `AiMagic returned audio that ${APP_NAME} couldn't play. Try Speak again.`;
  if (/could not reach AiMagic|offline|connection dropped/i.test(message)) return `${APP_NAME} couldn't connect to AiMagic for speech. Check your connection and try again.`;
  return "AiMagic text-to-speech is temporarily unavailable. Try Speak again in a moment.";
}

function decode(ctx: AudioContext, audio: SpeechAudio): AudioBuffer {
  const raw = atob(audio.pcmBase64);
  const { sampleRate } = audio;
  if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 48000 ||
      !raw.length || raw.length % 2 || raw.length > sampleRate * 2 * 180) {
    throw new Error("Invalid speech audio.");
  }
  const buffer = ctx.createBuffer(1, raw.length / 2, sampleRate);
  const output = buffer.getChannelData(0);
  for (let i = 0; i < output.length; i++) {
    const value = raw.charCodeAt(2 * i) | raw.charCodeAt(2 * i + 1) << 8;
    output[i] = (value << 16 >> 16) / 32768;
  }
  return buffer;
}

/** Start playback from the click gesture and keep only one chat reply speaking at a time. */
export function startSpeech(tp: Transport, chunks: Iterable<string>, onPlaying: () => void, onFinish: (problem?: string) => void): () => void {
  stopSpeaking();
  const play = new AbortController();
  active = play;
  const { signal } = play;
  let ctx: AudioContext | undefined;
  let pendingId: string | undefined;
  let stopChunk: (() => void) | undefined;
  const cancelPending = () => {
    const requestId = pendingId;
    pendingId = undefined;
    if (requestId) void tp.request("speech.cancel", { requestId }).catch(() => {});
  };
  signal.addEventListener("abort", () => {
    cancelPending();
    stopChunk?.();
    void ctx?.close().catch(() => {});
    onFinish();
  }, { once: true });

  type Result = { audio: SpeechAudio; ok: true } | { error: unknown; ok: false };
  const chunkIterator = chunks[Symbol.iterator]();
  function nextAudio(): Promise<Result> | undefined {
    if (signal.aborted) return;
    const next = chunkIterator.next();
    if (next.done) return;
    const requestId = crypto.randomUUID();
    pendingId = requestId;
    // Handle errors immediately, including while preceding audio is still playing.
    return tp.request<SpeechAudio>("speech.synthesize", { text: next.value, requestId }, REQUEST_TIMEOUT_MS)
      .then<Result, Result>((audio) => ({ audio, ok: true }), (error) => ({ error, ok: false }))
      .finally(() => { if (pendingId === requestId) pendingId = undefined; });
  }

  void (async () => {
    let problem: string | undefined;
    let requesting = false;
    try {
      const context = ctx = new AudioContext();
      await context.resume();
      let pending = nextAudio();
      while (!signal.aborted && pending) {
        requesting = true;
        const value = await pending;
        if (signal.aborted) break;
        if (!value.ok) throw value.error;
        requesting = false;
        const source = context.createBufferSource();
        source.buffer = decode(context, value.audio);
        source.connect(context.destination);
        try {
          let started = false;
          const playing = new Promise<void>((resolve, reject) => {
            source.onended = () => resolve();
            stopChunk = () => { try { source.stop(); } catch { /* already ended */ } resolve(); };
            try { source.start(); onPlaying(); started = true; } catch (error) { reject(error); }
          });
          // Only one future chunk is allowed, and never start it if playback was stopped synchronously.
          if (!signal.aborted && started) pending = nextAudio();
          await playing;
        } finally {
          stopChunk = undefined;
          source.onended = null;
          source.disconnect();
        }
      }
    } catch (error) {
      problem = speechProblem(error, requesting);
      cancelPending();
    } finally {
      chunkIterator.return?.();
      if (ctx && ctx.state !== "closed") await ctx.close().catch(() => {});
      if (active === play) active = undefined;
      queueMicrotask(() => { if (!signal.aborted) onFinish(problem); });
    }
  })();
  return () => { if (active === play) play.abort(); };
}
