export const DEFAULT_AIMAGIC_BASE_URL: string;
export class AiMagicOriginError extends Error {}
export function normalizeBaseUrl(value?: string): string;
export function gatewayRequestInit(init?: RequestInit): RequestInit;
export function gatewayFetch(baseUrl: string | undefined, path: string, init?: RequestInit, fetchImpl?: typeof fetch): Promise<Response>;
