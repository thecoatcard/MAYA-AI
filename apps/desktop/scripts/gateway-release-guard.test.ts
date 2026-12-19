import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { aimagicModel, DEFAULT_AIMAGIC_BASE_URL } from "../../../packages/models/src/aimagic.js";
import { embedderFromEnv } from "../../../packages/rag/src/embed.js";
import { synthesizeSpeech } from "../../../packages/voice/src/speech.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const sdkNames = new Set(["@google/genai", "@google/generative-ai", "@google-cloud/vertexai", "openai", "@anthropic-ai/sdk", "@ai-sdk/google", "@ai-sdk/openai", "@ai-sdk/anthropic", "ollama"]);
const directProvider = /(?:generativelanguage\.googleapis\.com|aiplatform\.googleapis\.com|api\.openai\.com|api\.anthropic\.com|\/api\/embed(?:dings)?\b|localhost:11434\b|127\.0\.0\.1:11434\b)/i;
const fixtureToken = "offline-release-guard-fixture";
const req = { system: "", messages: [{ role: "user" as const, parts: [{ type: "text" as const, text: "offline fixture" }] }], tools: [] };

function runtimeSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((item) => {
    if (item.name.startsWith(".") || ["node_modules", "dist", "release", "fixtures", "__tests__"].includes(item.name)) return [];
    const p = join(dir, item.name);
    if (item.isDirectory()) return runtimeSources(p);
    return item.isFile() && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(item.name) && !/\.(?:test|spec)\./.test(item.name) ? [p] : [];
  });
}

function failingTransport() {
  return vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe(DEFAULT_AIMAGIC_BASE_URL);
    expect(init?.redirect).toBe("error");
    return new Response(null, { status: 503 });
  });
}

describe("Coatcard gateway-only release contract (offline, not a packaged egress capture)", () => {
  it("does not add direct-provider SDKs or client provider endpoint literals", () => {
    const packages = readdirSync(join(root, "packages"), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(root, "packages", e.name));
    const desktop = join(root, "apps", "desktop");
    const cli = join(root, "apps", "cli");
    for (const directory of [desktop, cli, ...packages]) {
      const p = join(directory, "package.json");
      const meta = JSON.parse(readFileSync(p, "utf8"));
      const deps = Object.keys({ ...meta.dependencies, ...meta.optionalDependencies, ...meta.peerDependencies });
      expect(deps.filter((d) => sdkNames.has(d)), p).toEqual([]);
    }
    for (const directory of [join(desktop, "electron"), join(desktop, "sidecar"), join(desktop, "src"), join(cli, "src"), ...packages]) {
      for (const p of runtimeSources(directory)) expect(readFileSync(p, "utf8"), p).not.toMatch(directProvider);
    }
  });

  it("aborts a gateway stream without routing again", async () => {
    const controller = new AbortController();
    const reason = new DOMException("offline cancellation", "AbortError");
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      expect(init?.signal).toBe(controller.signal);
      controller.abort(reason);
      throw reason;
    });
    const model = aimagicModel({ token: fixtureToken, fetchImpl: fetch });
    await expect(model.stream!({ ...req, signal: controller.signal }, vi.fn())).rejects.toBe(reason);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][0]).toBe(DEFAULT_AIMAGIC_BASE_URL + "/v1/generate/stream");
  });

  it("fails closed on backend failure for generation, streaming, speech and embeddings", async () => {
    const mock = failingTransport();
    const env = { AIMAGIC_TOKEN: fixtureToken, AIMAGIC_BASE_URL: DEFAULT_AIMAGIC_BASE_URL, COATCARD_EMBED_PROVIDER: "aimagic" };
    const model = aimagicModel({ token: fixtureToken, fetchImpl: mock });
    vi.stubGlobal("fetch", mock);
    try {
      const imageReq = { ...req, messages: [{ role: "user" as const, parts: [{ type: "image" as const, mime: "image/png", data: "AA==" }] }] };
      await expect(model.generate(imageReq)).rejects.toBeDefined();
      await expect(model.stream!(req, vi.fn())).rejects.toBeDefined();
      await expect(synthesizeSpeech("offline fixture", env, new AbortController().signal)).rejects.toBeDefined();
      await expect(embedderFromEnv(env, { fetch: mock })!.embed(["offline fixture"], "doc")).rejects.toBeDefined();
      expect(mock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
        "/v1/generate", "/v1/generate/stream", "/v1/generate", "/v1/embeddings",
      ]);
      for (const [url, init] of mock.mock.calls) {
        expect(new URL(String(url)).origin).toBe(DEFAULT_AIMAGIC_BASE_URL);
        expect(init?.redirect).toBe("error");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + fixtureToken);
      }
      expect(JSON.parse(String(mock.mock.calls[0][1]?.body))).toMatchObject({ parts: [{ inlineData: { mimeType: "image/png", data: "AA==" } }] });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
