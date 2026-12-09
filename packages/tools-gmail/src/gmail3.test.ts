import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { simpleParser } from "mailparser";

const sendMail = vi.fn();
const imap = {
  connect: vi.fn(), logout: vi.fn(), append: vi.fn(),
  getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
  fetchOne: vi.fn(), list: vi.fn(async () => []),
};
vi.mock("imapflow", () => ({ ImapFlow: vi.fn(() => imap) }));
vi.mock("nodemailer", () => ({ default: { createTransport: vi.fn(() => ({ sendMail })) } }));

import { gmailTools } from "./index.js";

const cfg = { user: "fake.sender@example.invalid", appPassword: "abcd efgh ijkl mnop" };
const tool = (n: string) => gmailTools(cfg).find((t) => t.name === n)!;
const dir = () => mkdtempSync(join(tmpdir(), "gm3-"));
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);

beforeEach(() => { vi.clearAllMocks(); sendMail.mockResolvedValue({ messageId: "<m@x>" }); });

describe("tool surface", () => {
  it("registers gmail_preview as a read tool; send/draft keep their risk", () => {
    expect(tool("gmail_preview").risk).toBe("read");
    expect(tool("gmail_send").risk).toBe("external");
    expect(tool("gmail_draft").risk).toBe("write");
  });
  it("descriptions strongly instruct the ask_user -> gmail_preview -> gmail_send flow", () => {
    for (const n of ["gmail_send", "gmail_draft", "gmail_preview"]) {
      const d = tool(n).description;
      expect(d).toMatch(/ask_user/);
      expect(d).toMatch(/Email style/);
      expect(d).toMatch(/Professional \(Recommended\)/);
      expect(d).toMatch(/Custom page/);
      expect(d).toMatch(/Plain text/);
      expect(d).toMatch(/gmail_preview/);
    }
  });
  it("schema is JSON-schema friendly and backward compatible (format defaults to plain, body optional)", () => {
    const s: any = z.toJSONSchema(tool("gmail_send").schema);
    expect(Object.keys(s.properties)).toEqual(expect.arrayContaining(["format", "body", "theme", "preheader", "signature", "blocks", "html", "inlineImages"]));
    expect(s.properties.format.enum).toEqual(["plain", "professional", "custom"]);
    expect(s.required).toEqual(expect.arrayContaining(["to", "subject"]));
    expect(tool("gmail_send").schema.safeParse({ to: "a@b.co", subject: "s", body: "b" }).success).toBe(true);
    expect((tool("gmail_send").schema.parse({ to: "a@b.co", subject: "s", body: "b" }) as any).format).toBe("plain");
  });
});

describe("gmail_send formats", () => {
  it("plain keeps the old behaviour: text only, no html", async () => {
    await tool("gmail_send").run({ to: "a@b.co", subject: "S", body: "B", format: "plain" }, { cwd: dir() });
    const o = sendMail.mock.calls[0][0];
    expect(o.text).toBe("B");
    expect("html" in o).toBe(false);
  });
  it("professional sends html + text alternative", async () => {
    await tool("gmail_send").run({ to: "a@b.co", subject: "S", body: "Hello **there**", format: "professional", signature: "Co", senderName: "Me" }, { cwd: dir() });
    const o = sendMail.mock.calls[0][0];
    expect(o.html).toContain("<strong");
    expect(o.html).toContain("max-width:600px");
    expect(o.text).toContain("Hello *there*");
    expect(o.text).toContain("-- \nMe\nCo");
    expect(o.from).toBe(cfg.user);
  });
  it("custom blocks + local image becomes a CID inline attachment", async () => {
    const cwd = dir();
    mkdirSync(join(cwd, "img"));
    writeFileSync(join(cwd, "img", "logo.png"), PNG);
    await tool("gmail_send").run({ to: "a@b.co", subject: "S", format: "custom", theme: "emerald", blocks: [{ type: "hero", title: "T", imagePath: "img/logo.png", alt: "logo" }, { type: "footer", text: "bye" }], html: '<p>x</p><img src="img/logo.png" alt="l">' }, { cwd });
    const o = sendMail.mock.calls[0][0];
    const att = o.attachments.find((a: any) => a.cid);
    expect(att).toMatchObject({ filename: "logo.png", contentType: "image/png", contentDisposition: "inline" });
    expect(o.html).toContain(`cid:${att.cid}`);
    expect(o.attachments.filter((a: any) => a.cid)).toHaveLength(1); // same file referenced twice, attached once
  });
  it("rejects local images outside cwd, wrong types, fake content and > 5 MB, before sending", async () => {
    const cwd = dir();
    writeFileSync(join(cwd, "a.svg"), "<svg/>");
    writeFileSync(join(cwd, "fake.png"), "not a png");
    writeFileSync(join(cwd, "big.png"), Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]));
    const send = (p: string) => tool("gmail_send").run({ to: "a@b.co", subject: "S", format: "custom", blocks: [{ type: "image", imagePath: p, alt: "x" }] }, { cwd });
    await expect(send("../outside.png")).rejects.toThrow(/escapes/);
    await expect(send("a.svg")).rejects.toThrow(/png, jpg and gif/);
    await expect(send("fake.png")).rejects.toThrow(/not a valid/);
    await expect(send("big.png")).rejects.toThrow(/5 MB/);
    expect(sendMail).not.toHaveBeenCalled();
  });
  it("custom html is sanitised before it is sent", async () => {
    await tool("gmail_send").run({ to: "a@b.co", subject: "S", format: "custom", html: '<h1>Hi</h1><script>steal()</script><a href="javascript:x()">y</a><img src="https://t.example/p.gif" width="1" height="1">' }, { cwd: dir() });
    const o = sendMail.mock.calls[0][0];
    expect(o.html).not.toMatch(/steal|javascript:|p\.gif|<script/);
    expect(o.html).toContain("Hi");
  });
  it("professional needs a body; errors reach the model", async () => {
    await expect(tool("gmail_send").run({ to: "a@b.co", subject: "S", format: "professional" }, { cwd: dir() })).rejects.toThrow(/body is required/);
    await expect(tool("gmail_send").run({ to: "a@b.co", subject: "S", format: "custom", blocks: [{ type: "button", label: "x" }] }, { cwd: dir() })).rejects.toThrow(/url/);
    expect(sendMail).not.toHaveBeenCalled();
  });
  it("threads replies and keeps Re: prefix for html mail", async () => {
    imap.fetchOne.mockResolvedValue({ source: Buffer.from("Message-ID: <orig@x>\r\nSubject: q\r\n\r\nhi") });
    await tool("gmail_send").run({ to: "a@b.co", subject: "Topic", body: "ok", format: "professional", replyToUid: 7 }, { cwd: dir() });
    const o = sendMail.mock.calls[0][0];
    expect(o.subject).toBe("Re: Topic");
    expect(o.inReplyTo).toBe("<orig@x>");
  });
});

describe("gmail_draft with html", () => {
  it("appends a valid multipart/alternative MIME message", async () => {
    await tool("gmail_draft").run({ to: "a@b.co", subject: "Grüße 🎉", body: "Hi", format: "professional" }, { cwd: dir() });
    const raw: Buffer = imap.append.mock.calls[0][1];
    expect(raw.toString()).toMatch(/multipart\/alternative/);
    const p = await simpleParser(raw);
    expect(p.subject).toBe("Grüße 🎉");
    expect(p.text).toContain("Hi");
    expect(String(p.html)).toContain("<table");
    expect(sendMail).not.toHaveBeenCalled();
  });
});

describe("gmail_preview and Tool.preview", () => {
  it("renders without sending, touching IMAP or needing credentials, and hands the preview to the host", async () => {
    const shown: any[] = [];
    const out = await gmailTools({}).find((t) => t.name === "gmail_preview")!.run({ to: "a@b.co", subject: "S", body: "Hello **x**", format: "professional" }, { cwd: dir(), showPreview: (p) => shown.push(p) });
    expect(sendMail).not.toHaveBeenCalled();
    expect(imap.connect).not.toHaveBeenCalled();
    expect(out).toContain("nothing was sent or saved");
    expect(out).toContain("Subject: S");
    expect(out).toContain("Hello *x*");
    expect(out).toContain("gmail_send");
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ kind: "email", to: "a@b.co", subject: "S" });
    expect(shown[0].html).toContain("<html");
    expect(JSON.stringify(shown[0])).not.toContain(cfg.appPassword);
  });
  it("preview of the same args equals what send produces (same code path)", async () => {
    const args = { to: "a@b.co", subject: "S", format: "custom", theme: "sunset", blocks: [{ type: "hero", title: "Hello" }, { type: "paragraph", text: "x" }] };
    const pv = await tool("gmail_send").preview!(args as any, { cwd: dir() });
    await tool("gmail_send").run(args, { cwd: dir() });
    expect(pv!.html).toBe(sendMail.mock.calls[0][0].html);
    expect(pv!.text).toBe(sendMail.mock.calls[0][0].text);
    expect(pv!.from).toBe(cfg.user);
  });
  it("Tool.preview exists on send/draft, lists attachments, plain mail has text only", async () => {
    const cwd = dir();
    writeFileSync(join(cwd, "doc.txt"), "12345");
    for (const n of ["gmail_send", "gmail_draft"]) expect(tool(n).preview).toBeTypeOf("function");
    const pv = await tool("gmail_send").preview!({ to: "a@b.co", subject: "S", body: "plain", cc: "c@d.co", attachments: ["doc.txt"], format: "plain" } as any, { cwd });
    expect(pv).toMatchObject({ kind: "email", cc: "c@d.co", text: "plain", attachments: [{ name: "doc.txt", size: 5 }] });
    expect(pv!.html).toBeUndefined();
  });
  it("Tool.preview never throws: returns undefined on any error", async () => {
    const t = tool("gmail_send");
    expect(await t.preview!({ to: "a", subject: "s", format: "professional" } as any, { cwd: dir() })).toBeUndefined();
    expect(await t.preview!({ to: "a", subject: "s", body: "x", attachments: ["../nope"] } as any, { cwd: dir() })).toBeUndefined();
    expect(await t.preview!(null as any, { cwd: dir() })).toBeUndefined();
  });
  it("inline images in the preview are embedded as data: URIs (small) so a browser can show them", async () => {
    const cwd = dir();
    writeFileSync(join(cwd, "p.png"), PNG);
    const pv = await tool("gmail_send").preview!({ to: "a@b.co", subject: "S", format: "custom", blocks: [{ type: "image", imagePath: "p.png", alt: "x" }] } as any, { cwd });
    expect(pv!.html).toContain("data:image/png;base64,");
    expect(pv!.html).not.toContain("cid:");
    expect(pv!.attachments).toEqual([{ name: "p.png (inline)", size: PNG.length }]);
  });
});
