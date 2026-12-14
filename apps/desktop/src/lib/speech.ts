import { isUnsupported, RpcError, type Transport } from "../transport.js";
import { APP_NAME } from "./appName.js";

export const speechSupported = () => typeof AudioContext !== "undefined";

const CHUNK_SIZE = 2400;
const REQUEST_TIMEOUT_MS = 65_000;
let active: AbortController | undefined;

export function stopSpeaking() {
  const playback = active;
  active = undefined;
  playback?.abort();
}

export function stripMarkdown(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*([-*+]|\d+\.)\s+/gm, "")
    .replace(/(\*\*|__|\*|_|~~)/g, "")
    .replace(/\s+/g, " ")
    .trim();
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
  if (/quota|rate limit/i.test(message)) return "Gemini text-to-speech hit a usage limit. Wait and retry, or check your Gemini project’s quota.";
  if (/API key|denied access/i.test(message)) return "Gemini text-to-speech needs an active key with access to speech models. Check Settings → Plugin Marketplace.";
  if (/timed out|too long|did not respond in time/i.test(message)) return "Gemini took too long to generate speech. Try again.";
  if (/playable speech audio/i.test(message)) return `Gemini returned audio that ${APP_NAME} couldn’t play. Try Speak again.`;
  if (/could not reach Gemini|offline|connection dropped/i.test(message)) return `${APP_NAME} couldn’t connect to Gemini for speech. Check your connection and try again.`;
  return "Gemini text-to-speech is temporarily unavailable. Try Speak again in a moment.";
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
  let requestId: string | undefined;
  let endChunk: (() => void) | undefined;
  const cancelRequest = () => {
    if (requestId) void tp.request("speech.cancel", { requestId }).catch(() => {});
  };
  play.signal.addEventListener("abort", () => {
    cancelRequest();
    endChunk?.();
    void ctx?.close().catch(() => {});
    onFinish();
  }, { once: true });

  void (async () => {
    let problem: string | undefined;
    try {
      const context = ctx = new AudioContext();
      await context.resume();
      for (const text of chunks) {
        if (signal.aborted) break;
        requestId = crypto.randomUUID();
        const audio = await tp.request<SpeechAudio>("speech.synthesize", { text, requestId }, REQUEST_TIMEOUT_MS);
        requestId = undefined;
        if (signal.aborted) break;
        const source = context.createBufferSource();
        source.buffer = decode(context, audio);
        source.connect(context.destination);
        await new Promise<void>((resolve, reject) => {
          source.onended = endChunk = () => resolve();
          try { source.start(); onPlaying(); } catch (error) { reject(error); }
        });
        endChunk = undefined;
        source.disconnect();
      }
    } catch (error) {
      problem = speechProblem(error, requestId !== undefined);
      if (!signal.aborted) cancelRequest();
    } finally {
      if (ctx && ctx.state !== "closed") await ctx.close().catch(() => {});
      if (active === play) active = undefined;
      queueMicrotask(() => { if (!signal.aborted) onFinish(problem); });
    }
  })();
  return () => play.abort();
}
