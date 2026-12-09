import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Rpc, type Deps } from "./rpc.js";

function setup() {
  const events: any[] = [];
  let vh: any;
  let ah: any;
  const deps: Deps = {
    makeAgent: (h) => { ah = h; return { send: () => new Promise<string>(() => {}) }; }, // send never finishes: a turn end must not auto-deny pending approvals },
    startVoice: async (h) => { vh = h; return { sendAudio: vi.fn(), sendText: vi.fn(), close: vi.fn() } as any; },
  };
  const rpc = new Rpc(deps, (event, data) => events.push({ event, data }));
  return { rpc, events, vh: () => vh, ah: () => ah };
}
type S = ReturnType<typeof setup>;
const pv = { kind: "email", from: "me@example.com", to: "a@b.co", subject: "Hi", html: "<html><body>x</body></html>", text: "x" };
const schema = z.object({ to: z.string(), format: z.enum(["plain", "professional", "custom"]).default("plain"), theme: z.enum(["indigo", "emerald", "slate", "sunset"]).optional(), accent: z.string().optional() });
const tool = { name: "gmail_send", risk: "external", editable: ["format", "theme", "accent"], schema, preview: async (a: any) => ({ ...pv, subject: `fmt=${a.format} theme=${a.theme ?? "-"} accent=${a.accent ?? "-"}` }) };

async function request(s: S, t: any = tool, origin: "text" | "voice" = "text") {
  if (origin === "voice") await s.rpc.handle({ method: "voice.start" });
  else await s.rpc.handle({ method: "chat.send", params: { text: "x" } });
  const p = (origin === "voice" ? s.vh().ask : s.ah().ask)(t, { to: "a@b.co", format: "professional", accent: "#112233" }, pv);
  const req = s.events.filter((e) => e.event === "permission.request").at(-1).data;
  return { p, id: req.id as string };
}
const call = (s: S, method: string, params: any) => s.rpc.handle({ method, params });
const quiet = (p: Promise<unknown>) => { void p.catch(() => {}); };

describe("permission.preview / revise", () => {
  it("preview re-renders with the merged patch (cumulative, theme drops accent), emits nothing, and allow carries the patch", async () => {
    const s = setup();
    const { p, id } = await request(s);
    const n = s.events.length;
    const r1: any = await call(s, "permission.preview", { id, patch: { theme: "emerald" } });
    expect(r1.result.preview.subject).toBe("fmt=professional theme=emerald accent=-");
    expect(s.events.length).toBe(n);
    const r2: any = await call(s, "permission.preview", { id, patch: { format: "custom" } });
    expect(r2.result.preview.subject).toBe("fmt=custom theme=emerald accent=-");
    const again: any = await call(s, "permission.preview", { id, patch: { format: "custom" } });
    expect(again.result.preview).toEqual(r2.result.preview);
    expect((await call(s, "permission.reply", { id, decision: "allow" })).result).toEqual({ ok: true });
    expect(await p).toEqual({ decision: "allow", patch: { theme: "emerald", format: "custom" } });
    expect((await call(s, "permission.reply", { id, decision: "allow" })).error).toMatch(/unknown permission id/);
    expect((await call(s, "permission.preview", { id, patch: { theme: "slate" } })).error).toMatch(/unknown permission id/);
  });
  it("an empty patch resets: clears the stored patch and previews the original args; request carries editable + original format/theme/accent", async () => {
    const s = setup();
    const { p, id } = await request(s);
    const req = s.events.find((e) => e.event === "permission.request").data;
    expect(req.editable).toEqual(["format", "theme", "accent"]);
    expect(req.args).toMatchObject({ format: "professional", accent: "#112233" });
    await call(s, "permission.preview", { id, patch: { theme: "sunset" } });
    const r: any = await call(s, "permission.preview", { id, patch: {} });
    expect(r.result.preview.subject).toBe("fmt=professional theme=- accent=#112233");
    await call(s, "permission.reply", { id, decision: "allow" });
    expect(await p).toBe("allow"); // nothing stored => plain decision
  });
  it("allow without any preview edit stays a plain string decision", async () => {
    const s = setup();
    const { p, id } = await request(s);
    await call(s, "permission.reply", { id, decision: "allow" });
    expect(await p).toBe("allow");
  });
  it("validates: unknown keys, bad accent/theme, unknown id, tool without edit support", async () => {
    const s = setup();
    const { p, id } = await request(s);
    quiet(p);
    for (const patch of [{ to: "x@y.co" }, { accent: "red" }, { accent: "#12345g" }, { theme: "neon" }, { format: "html" }]) {
      expect((await call(s, "permission.preview", { id, patch })).error).toMatch(/invalid params/);
    }
    expect((await call(s, "permission.preview", { id: "nope", patch: { theme: "slate" } })).error).toMatch(/unknown permission id/);
    const accent: any = await call(s, "permission.preview", { id, patch: { accent: "#FF0066" } });
    expect(accent.result.preview.subject).toContain("accent=#FF0066");
    const s2 = setup();
    const r2 = await request(s2, { name: "write_file", risk: "write" });
    quiet(r2.p);
    expect((await call(s2, "permission.preview", { id: r2.id, patch: { theme: "slate" } })).error).toMatch(/does not support edits/);
  });
  it("a preview that cannot render is an error and stores nothing", async () => {
    const s = setup();
    const { p, id } = await request(s, { ...tool, preview: async () => undefined });
    expect((await call(s, "permission.preview", { id, patch: { theme: "slate" } })).error).toMatch(/could not render/);
    await call(s, "permission.reply", { id, decision: "allow" });
    expect(await p).toBe("allow");
  });
  it("revise resolves with feedback, requires text, logs activity, discards the patch, and is not allowed for voice", async () => {
    const s = setup();
    const { p, id } = await request(s);
    expect((await call(s, "permission.reply", { id, decision: "revise" })).error).toBeTruthy();
    expect((await call(s, "permission.reply", { id, decision: "revise", feedback: { text: "   " } })).error).toBeTruthy();
    expect((await call(s, "permission.reply", { id, decision: "revise", feedback: { text: "x".repeat(2001) } })).error).toBeTruthy();
    expect((await call(s, "permission.reply", { id, decision: "revise", feedback: { text: "shorter", scope: "weird" } })).error).toBeTruthy();
    await call(s, "permission.preview", { id, patch: { theme: "sunset" } });
    expect((await call(s, "permission.reply", { id, decision: "revise", feedback: { text: " make it shorter ", scope: "content" } })).result).toEqual({ ok: true });
    expect(await p).toEqual({ decision: "revise", feedback: { text: "make it shorter", scope: "content" } });
    const act = (await call(s, "activity.list", {})).result as any[];
    expect(act.some((a) => /revision requested: make it shorter/.test(a.title) && a.status === "revised")).toBe(true);
    const sv = setup();
    const v = await request(sv, tool, "voice");
    quiet(v.p);
    expect((await call(sv, "permission.reply", { id: v.id, decision: "revise", feedback: { text: "x" } })).error).toMatch(/voice/);
  });
  it("cancelled (client.gone) approvals answer deny and drop the id", async () => {
    const s = setup();
    const { p, id } = await request(s);
    await call(s, "permission.preview", { id, patch: { theme: "slate" } });
    await call(s, "client.gone", {});
    expect(await p).toBe("deny");
    expect(s.events.some((e) => e.event === "permission.cancel" && e.data.id === id)).toBe(true);
    expect((await call(s, "permission.preview", { id, patch: { theme: "slate" } })).error).toMatch(/unknown permission id/);
  });
});
