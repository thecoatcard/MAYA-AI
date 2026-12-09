import { describe, expect, it } from "vitest";
import { buildSrcDoc, byteSize, detectRemoteImages, EMAIL_CSP, escapeHtml, frameHeight, frameWidth, IFRAME_SANDBOX, isEmailPreview, MAX_HTML_CHARS, planRender } from "./emailPreview.js";

describe("emailPreview", () => {
  it("sandbox is exactly empty and CSP is strict", () => {
    expect(IFRAME_SANDBOX).toBe("");
    expect(EMAIL_CSP).toBe("default-src 'none'; img-src https: data:; style-src 'unsafe-inline'");
    expect(EMAIL_CSP).not.toMatch(/script-src|unsafe-eval/);
  });
  it("buildSrcDoc injects CSP before untrusted content", () => {
    const evil = `<script>alert(1)</script><img src=x onerror="alert(2)">`;
    const doc = buildSrcDoc(evil);
    expect(doc.indexOf("Content-Security-Policy")).toBeGreaterThan(-1);
    expect(doc.indexOf("Content-Security-Policy")).toBeLessThan(doc.indexOf(evil));
    expect(doc).toContain(`content="${EMAIL_CSP}"`);
    expect(doc).toContain('name="referrer" content="no-referrer"');
  });
  it("detects remote https images only", () => {
    expect(detectRemoteImages('<img alt="" src="https://x.com/a.png">')).toBe(true);
    expect(detectRemoteImages("<IMG SRC='https://x.com/a.png'>")).toBe(true);
    expect(detectRemoteImages('<div style="background:url(https://x.com/a.png)">')).toBe(true);
    expect(detectRemoteImages('<img src="data:image/png;base64,AAAA">')).toBe(false);
    expect(detectRemoteImages('<img src="http://x.com/a.png">')).toBe(false);
    expect(detectRemoteImages("<p>https://x.com</p>")).toBe(false);
  });
  it("escapes source", () => {
    expect(escapeHtml(`<a href="x" onclick='y'>&</a>`)).toBe("&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&lt;/a&gt;");
  });
  it("byte size counts utf-8", () => { expect(byteSize("aé€")).toBe(6); });
  it("planRender rules", () => {
    expect(planRender({ text: "t" }).canRender).toBe(false);
    expect(planRender({ text: "t", html: "  " }).canRender).toBe(false);
    const big = planRender({ text: "t", html: "a".repeat(MAX_HTML_CHARS + 1) });
    expect(big.canRender).toBe(false);
    expect(big.note).toMatch(/too large/);
    const ok = planRender({ text: "t", html: '<img src="https://a/b.png">' });
    expect(ok.canRender && ok.remoteImages).toBe(true);
    expect(planRender({ text: "t", html: "a".repeat(MAX_HTML_CHARS) }).canRender).toBe(true);
  });
  it("frame sizes and type guard", () => {
    expect(frameWidth("desktop")).toBe(600); expect(frameWidth("mobile")).toBe(375);
    expect(frameHeight(true)).toBeGreaterThan(frameHeight(false));
    expect(isEmailPreview({ kind: "email", subject: "s", text: "t", to: "a" })).toBe(true);
    expect(isEmailPreview({ kind: "x" })).toBe(false);
    expect(isEmailPreview(undefined)).toBe(false);
  });
});
