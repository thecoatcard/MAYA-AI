/**
 * Client-side validation of the Connections forms. It mirrors electron/secretStore.mjs (which is the real gate) so a typo is caught
 * before the round trip. Messages never echo the value typed. Pure, unit tested.
 */
export const MAX_GEMINI_KEYS = 10;
export const MAX_MODELS = 12;
const API_KEY = /^[A-Za-z0-9._-]{20,200}$/;
const MODEL = /^[A-Za-z0-9._:/-]{1,80}$/;

export type Result<T> = { ok: true; fields: T } | { ok: false; error: string };
const bad = (error: string): { ok: false; error: string } => ({ ok: false, error });

export function validateApiKey(v: string, existingCount = 0): Result<{ keys: string[] }> {
  const k = v.trim();
  if (!k) return bad("Paste an API key first.");
  if (/\s/.test(k)) return bad("The key must not contain spaces.");
  if (!API_KEY.test(k)) return bad("That does not look like an API key (20 to 200 letters, digits, dots, dashes or underscores).");
  if (existingCount >= MAX_GEMINI_KEYS) return bad(`You can store up to ${MAX_GEMINI_KEYS} keys. Remove one first.`);
  return { ok: true, fields: { keys: [k] } };
}

/** "a, b  c\nd" -> ["a","b","c","d"]. */
export function parseList(text: string): string[] { return text.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean); }

export function validateModels(text: string, label = "Models"): Result<{ list: string[] | null }> {
  const list = parseList(text);
  if (list.length === 0) return { ok: true, fields: { list: null } }; // empty = back to the defaults
  if (list.length > MAX_MODELS) return bad(`${label}: at most ${MAX_MODELS} names.`);
  const wrong = list.find((m) => !MODEL.test(m));
  if (wrong !== undefined) return bad(`${label}: "${wrong.slice(0, 24)}" is not a valid model name.`);
  return { ok: true, fields: { list: [...new Set(list)] } };
}

export function validateDecisionModel(text: string): Result<{ value: string | null }> {
  const t = text.trim();
  if (!t) return { ok: true, fields: { value: null } };
  if (!MODEL.test(t)) return bad("Decision model: not a valid model name.");
  return { ok: true, fields: { value: t } };
}

/** 'ab***yz' for long values, '••••' otherwise (same rule as the main process). */
export const maskSecret = (v: string): string => { const s = v.trim(); return s.length >= 12 ? `${s.slice(0, 2)}***${s.slice(-2)}` : "••••"; };
