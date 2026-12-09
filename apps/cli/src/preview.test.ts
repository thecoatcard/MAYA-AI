import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatPreview, printPreview, writePreviewFile } from "./preview.js";

const pv = { kind: "email" as const, from: "me@example.com", to: "you@example.com", subject: "Hello", text: "Line 1\nLine 2", html: "<html><body>hi</body></html>", attachments: [{ name: "a.pdf", size: 2048 }], note: "Gmail clips" };

describe("formatPreview", () => {
  it("shows headers, bordered plain-text body, note and the html path", () => {
    const t = formatPreview(pv, "C:/w/.coatcard/previews/x.html");
    expect(t).toContain("+-- Email preview");
    expect(t).toContain("| To: you@example.com");
    expect(t).toContain("| Subject: Hello");
    expect(t).toContain("| Attachments: a.pdf (2 KB)");
    expect(t).toContain("| Line 2");
    expect(t).toContain("Note: Gmail clips");
    expect(t).toContain("C:/w/.coatcard/previews/x.html");
    expect(t).toContain("open to see the rendered email");
  });
  it("truncates long bodies and says so for plain-text mail", () => {
    const t = formatPreview({ ...pv, html: undefined, text: Array.from({ length: 100 }, (_, i) => `row ${i}`).join("\n") });
    expect(t).toContain("... (60 more lines)");
    expect(t).toContain("no HTML version");
  });
  it("redacts secrets", () => {
    expect(formatPreview({ ...pv, text: "key AIzaSyA1234567890abcdefghijklmnopqrstu" })).not.toContain("AIza");
  });
});

describe("writePreviewFile", () => {
  it("writes <cwd>/.coatcard/previews/<timestamp>.html and reuses it for identical html", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pv-"));
    const f = await writePreviewFile(cwd, pv);
    expect(f).toMatch(/\.coatcard[\\/]previews[\\/][\dT-]+Z\.html$/);
    expect(readFileSync(f!, "utf8")).toBe(pv.html);
    expect(await writePreviewFile(cwd, pv)).toBe(f);
    expect(await writePreviewFile(cwd, { ...pv, html: undefined })).toBeUndefined();
  });
  it("never throws (unwritable location)", async () => {
    expect(await writePreviewFile(join(tmpdir(), "no", "\0bad"), { ...pv, html: "<p>x</p>" })).toBeUndefined();
  });
  it("printPreview logs the block with the file path", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pv-"));
    const out: string[] = [];
    await printPreview(cwd, { ...pv, html: "<p>unique</p>" }, (s) => out.push(s));
    expect(out[0]).toContain(".coatcard");
    expect(existsSync(join(cwd, ".coatcard", "previews"))).toBe(true);
  });
});
