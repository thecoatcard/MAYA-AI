/**
 * Make a server-supplied JSON Schema safe for the model API: inline local $ref, drop keywords the API rejects, cap size.
 * Throws when the schema cannot be made valid (the tool is then dropped with a warning; other tools are unaffected).
 */
const MAX_SCHEMA_CHARS = 20_000;
const MAX_DEPTH = 12;
const DROP_KEYS = new Set(["$schema", "$id", "$comment", "additionalProperties", "unevaluatedProperties", "patternProperties", "propertyNames", "$defs", "definitions", "examples", "default", "title", "contentEncoding", "contentMediaType"]);
const FORMATS = new Set(["date-time", "date", "time", "enum", "int32", "int64", "float", "double"]);

export function sanitizeSchema(input: unknown): Record<string, unknown> {
  const root = (input && typeof input === "object" && !Array.isArray(input) ? input : { type: "object", properties: {} }) as Record<string, any>;
  const defs: Record<string, any> = { ...(root.$defs ?? {}), ...(root.definitions ?? {}) };
  const walk = (node: any, depth: number, stack: string[]): any => {
    if (depth > MAX_DEPTH) throw new Error("schema is nested too deeply");
    if (Array.isArray(node)) return node.map((n) => walk(n, depth + 1, stack));
    if (!node || typeof node !== "object") return node;
    if (typeof node.$ref === "string") {
      const m = /^#\/(?:\$defs|definitions)\/(.+)$/.exec(node.$ref);
      if (!m || !(m[1] in defs)) throw new Error(`unsupported $ref ${String(node.$ref).slice(0, 60)}`);
      if (stack.includes(m[1])) throw new Error("recursive $ref");
      const { $ref: _r, ...rest } = node;
      return walk({ ...defs[m[1]], ...rest }, depth + 1, [...stack, m[1]]);
    }
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(node)) {
      if (DROP_KEYS.has(k)) continue;
      if (k === "const") { out.enum = [v]; continue; }
      if (k === "format") { if (typeof v === "string" && FORMATS.has(v)) out.format = v; continue; }
      if (k === "type" && Array.isArray(v)) {
        const nonNull = v.filter((t) => t !== "null");
        out.type = nonNull[0] ?? "string";
        if (v.includes("null")) out.nullable = true;
        continue;
      }
      if (k === "properties" && v && typeof v === "object") {
        out.properties = Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, walk(pv, depth + 1, stack)]));
        continue;
      }
      out[k] = walk(v, depth + 1, stack);
    }
    return out;
  };
  const clean = walk(root, 0, []);
  if (clean.type !== "object" && clean.type !== undefined) throw new Error("input schema must be an object schema");
  clean.type = "object";
  clean.properties ??= {};
  if (Array.isArray(clean.required)) clean.required = clean.required.filter((r: unknown) => typeof r === "string" && r in clean.properties);
  if (JSON.stringify(clean).length > MAX_SCHEMA_CHARS) throw new Error("schema is too large");
  return clean;
}
