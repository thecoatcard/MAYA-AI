import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { redactSecrets, type ToolPreview } from "@coatcard/core";

const MAX_TEXT_LINES = 40;
const bar = (n = 60) => "-".repeat(n);

/** Bordered plain-text block shown in the permission prompt (and by gmail_preview). `htmlPath` = where the rendered HTML was saved. */
export function formatPreview(p: ToolPreview, htmlPath?: string): string {
  const head = [
    p.from ? `From: ${p.from}` : "",
    `To: ${p.to}`,
    p.cc ? `Cc: ${p.cc}` : "",
    `Subject: ${p.subject}`,
    p.attachments?.length ? `Attachments: ${p.attachments.map((a) => `${a.name} (${Math.max(1, Math.round(a.size / 1024))} KB)`).join(", ")}` : "",
  ].filter(Boolean);
  const all = p.text.replace(/\r\n?/g, "\n").trimEnd().split("\n");
  const body = all.slice(0, MAX_TEXT_LINES);
  if (all.length > body.length) body.push(`... (${all.length - body.length} more lines)`);
  const lines = [
    `  +-- Email preview ${bar(40)}`,
    ...head.map((l) => `  | ${l}`),
    `  +${bar(58)}`,
    ...body.map((l) => `  | ${l}`),
    `  +${bar(58)}`,
  ];
  if (p.note) lines.push(`  Note: ${p.note}`);
  if (htmlPath) lines.push(`  Rendered HTML saved: ${htmlPath}  (open to see the rendered email)`);
  else if (!p.html) lines.push("  (plain-text email: there is no HTML version)");
  return redactSecrets("\n" + lines.join("\n"));
}

const written = new Map<string, string>();
/** Save the HTML to <cwd>/.coatcard/previews/<timestamp>.html (same content reuses the same file). Never throws. */
export async function writePreviewFile(cwd: string, p: ToolPreview): Promise<string | undefined> {
  if (!p.html) return undefined;
  try {
    const key = createHash("sha1").update(cwd).update(p.html).digest("hex");
    const known = written.get(key);
    if (known) return known;
    const dir = join(cwd, ".coatcard", "previews");
    await mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = join(dir, `${stamp}.html`);
    await writeFile(file, p.html, "utf8");
    written.set(key, file);
    return file;
  } catch {
    return undefined;
  }
}

/** Print a preview to the console (block + saved file path). */
export async function printPreview(cwd: string, p: ToolPreview, log: (s: string) => void = console.log): Promise<void> {
  const path = await writePreviewFile(cwd, p);
  log(formatPreview(p, path));
}
