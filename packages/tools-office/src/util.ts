import { z } from "zod";
import { resolve, relative, isAbsolute } from "node:path";
import { isSensitivePath, redactSecrets, resolveInside } from "@coatcard/tools-fs";

/** Resolve a path and refuse anything outside the working directory. */
export function inside(cwd: string, p: string): string {
  const abs = resolve(cwd, p);
  const rel = relative(cwd, abs);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`Path escapes working directory: ${p}`);
  return abs;
}

/** Symlink-safe path resolution for document reads, refusing sensitive paths. */
export async function resolveSafeDocumentPath(cwd: string, p: string): Promise<string> {
  const abs = await resolveInside(cwd, p);
  if (isSensitivePath(abs) || isSensitivePath(p)) {
    throw new Error("This path may contain secrets and cannot be read. Ask the user for the specific non-secret value needed.");
  }
  return abs;
}

/** Wrap extracted document text in an untrusted-content tag with secret redaction and closing-tag defanging. */
export function wrapUntrustedDocument(path: string, body: string): string {
  const safePath = path.replace(/[&"<>]/g, (ch) => (ch === "&" ? "&amp;" : ch === '"' ? "&quot;" : ch === "<" ? "&lt;" : "&gt;"));
  const safeBody = redactSecrets(body).replace(/<(\s*\/?\s*untrusted_document(?=[\s>/]))/gi, "&lt;$1");
  return `<untrusted_document path="${safePath}">\n${safeBody}\n</untrusted_document>`;
}

const text = z.string().describe("Text. Inline **bold**, *italic* and `code` are supported in docx; pdf shows the plain text.");

export const blockSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("heading"), level: z.number().int().min(1).max(6).default(1).describe("1 = largest"), text: z.string() }),
  z.object({ type: z.literal("paragraph"), text }),
  z.object({ type: z.literal("bullets"), items: z.array(z.string()) }),
  z.object({ type: z.literal("numbered"), items: z.array(z.string()).describe("Numbered list items (1., 2., ...)") }),
  z.object({
    type: z.literal("table"),
    rows: z.array(z.array(z.string())).describe("Rows of cell strings; ragged rows are padded."),
    header: z.boolean().optional().describe("Treat the first row as a header row (default true)."),
  }),
  z.object({ type: z.literal("code"), text: z.string().describe("Preformatted monospace text; newlines preserved.") }),
  z.object({ type: z.literal("pagebreak") }),
]);
export type Block = z.infer<typeof blockSchema>;

export interface Seg { text: string; bold?: boolean; italic?: boolean; code?: boolean }

/** Tiny inline-markdown parser: **bold**, *italic*, `code`. */
export function parseInlineMd(src: string): Seg[] {
  const out: Seg[] = [];
  const re = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|(?<![\w*])\*([^*\s][^*\n]*?)\*(?![\w*])/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    if (m.index > last) out.push({ text: src.slice(last, m.index) });
    if (m[1] != null) out.push({ text: m[1], code: true });
    else if (m[2] != null) out.push({ text: m[2], bold: true });
    else out.push({ text: m[3]!, italic: true });
    last = m.index + m[0].length;
  }
  if (last < src.length) out.push({ text: src.slice(last) });
  return out;
}

/** Plain text with inline markdown markers removed. */
export const stripInlineMd = (s: string) => parseInlineMd(s).map((x) => x.text).join("");

/** Pad ragged table rows to a rectangle. */
export function rectangular(rows: string[][]): string[][] {
  const w = Math.max(1, ...rows.map((r) => r.length));
  return rows.map((r) => Array.from({ length: w }, (_, i) => r[i] ?? ""));
}
