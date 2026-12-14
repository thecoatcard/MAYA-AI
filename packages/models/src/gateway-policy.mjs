export const DEFAULT_AIMAGIC_BASE_URL = "https://aimagicbackend.onrender.com";
export class AiMagicOriginError extends Error {
  constructor() {
    super("Only the approved AiMagic Backend origin is allowed.");
    this.name = "AiMagicOriginError";
  }
}
export function normalizeBaseUrl(value) {
  const raw = (value ?? "").trim();
  const origin = raw ? raw.replace(/\/+$/, "") : DEFAULT_AIMAGIC_BASE_URL;
  if (origin !== DEFAULT_AIMAGIC_BASE_URL) throw new AiMagicOriginError();
  return origin;
}
export function gatewayRequestInit(init = {}) {
  return { ...init, redirect: "error" };
}
export async function gatewayFetch(baseUrl, path, init, fetchImpl = globalThis.fetch) {
  const origin = normalizeBaseUrl(baseUrl);
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || path.includes("\\")) {
    throw new AiMagicOriginError();
  }
  const url = new URL(path, origin);
  if (url.origin !== origin) throw new AiMagicOriginError();
  const response = await fetchImpl(url.href, gatewayRequestInit(init));
  if (response.redirected || (response.status >= 300 && response.status < 400)) throw new AiMagicOriginError();
  return response;
}
