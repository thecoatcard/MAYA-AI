import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, Permissions, ToolRegistry, applyPatch, type Message } from "@coatcard/core";

const sendMail = vi.fn();
vi.mock("imapflow", () => ({ ImapFlow: vi.fn(() => ({})) }));
vi.mock("nodemailer", () => ({ default: { createTransport: vi.fn(() => ({ sendMail })) } }));

import { gmailTools } from "./index.js";

const cfg = { user: "fake.sender@example.invalid", appPassword: "abcd efgh ijkl mnop" };
const send = () => gmailTools(cfg).find((t) => t.name === "gmail_send")!;
const cwd = () => mkdtempSync(join(tmpdir(), "gmr-"));
const base = { to: "a@b.co", subject: "Hello", body: "Hi **there**", format: "professional" as const };
beforeEach(() => { vi.clearAllMocks(); sendMail.mockResolvedValue({ messageId: "<m@x>" }); });

describe("editable", () => {
  it("gmail_send and gmail_draft allow only format/theme/accent; others none", () => {
    const ts = gmailTools(cfg);
    expect(ts.find((t) => t.name === "gmail_send")!.editable).toEqual(["format", "theme", "accent"]);
    expect(ts.find((t) => t.name === "gmail_draft")!.editable).toEqual(["format", "theme", "accent"]);
    expect(ts.filter((t) => t.editable).length).toBe(2);
  });
  it("rejects patching recipient/body/subject", () => {
    const t = send();
    for (const k of ["to", "body", "subject", "cc", "html"]) expect(applyPatch(t, base, { [k]: "x" }).ok).toBe(false);
  });
});

describe("re-render", () => {
  it("preview with a theme patch is deterministic and differs from the original", async () => {
    const t = send();
    const ap = applyPatch(t, t.schema.parse(base), { theme: "emerald" });
    if (!ap.ok) throw new Error(ap.error);
    const a = await t.preview!(ap.args, { cwd: cwd() });
    const b = await t.preview!(ap.args, { cwd: cwd() });
    const orig = await t.preview!(t.schema.parse(base), { cwd: cwd() });
    expect(a!.html).toBe(b!.html);
    expect(a!.html).not.toBe(orig!.html);
    expect(a!.html).toMatch(/#047857/i);
  });
  it("a custom-only call switched to professional falls back to the plain-text of the blocks, with a note", async () => {
    const t = send();
    const args = t.schema.parse({ to: "a@b.co", subject: "S", format: "custom", blocks: [{ type: "hero", title: "Big news", subtitle: "Sub" }, { type: "paragraph", text: "Body paragraph here" }] });
    const ap = applyPatch(t, args, { format: "professional", theme: "slate" });
    if (!ap.ok) throw new Error(ap.error);
    const pv = await t.preview!(ap.args, { cwd: cwd() });
    expect(pv).toBeDefined();
    expect(pv!.text).toMatch(/big news/i);
    expect(pv!.text).toMatch(/Body paragraph here/);
    expect(pv!.note).toMatch(/converted to their plain-text version/);
  });
  it("professional -> custom works with a body; custom -> plain with only html uses its text", async () => {
    const t = send();
    const c = applyPatch(t, t.schema.parse(base), { format: "custom" });
    if (!c.ok) throw new Error(c.error);
    expect((await t.preview!(c.args, { cwd: cwd() }))!.html).toBeTruthy();
    const h = t.schema.parse({ to: "a@b.co", subject: "S", format: "custom", html: "<p>Only html</p>" });
    const p = applyPatch(t, h, { format: "plain" });
    if (!p.ok) throw new Error(p.error);
    const pv = await t.preview!(p.args, { cwd: cwd() });
    expect(pv!.html).toBeUndefined();
    expect(pv!.text).toMatch(/Only html/);
  });
});

describe("allow with patch through the agent (mocked nodemailer)", () => {
  const model = (args: Record<string, unknown>) => { let i = 0; return { generate: async (): Promise<Message> => (i++ === 0 ? { role: "model", parts: [{ type: "call", id: "1", name: "gmail_send", args }] } : { role: "model", parts: [{ type: "text", text: "ok" }] }) }; };
  it("sends the patched theme/accent colour and the result mentions it", async () => {
    const perms = new Permissions(async () => ({ decision: "allow", patch: { accent: "#ff0066" } }));
    const a = new Agent({ model: model(base), tools: new ToolRegistry([send()]), permissions: perms, system: "", ctx: { cwd: cwd() }, compaction: false });
    await a.send("go");
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(sendMail.mock.calls[0][0].html.toLowerCase()).toContain("#ff0066");
    const res = a.history.flatMap((m) => m.parts).find((p) => p.type === "result") as any;
    expect(res.output).toMatch(/format=professional/);
    expect(res.output).toMatch(/accent=#ff0066/);
  });
  it("revise never sends", async () => {
    const perms = new Permissions(async () => ({ decision: "revise", feedback: { text: "shorter" } }));
    const a = new Agent({ model: model(base), tools: new ToolRegistry([send()]), permissions: perms, system: "", ctx: { cwd: cwd() }, compaction: false });
    await a.send("go");
    expect(sendMail).not.toHaveBeenCalled();
  });
});
