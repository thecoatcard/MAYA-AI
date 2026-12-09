import { describe, expect, it, vi } from "vitest";
import { Rpc, type Deps } from "./rpc.js";
import { MAX_PREVIEW_HTML, safePreview } from "./preview.js";

function setup() {
  const events: any[] = [];
  let vh: any;
  let ah: any;
  const deps: Deps = {
    makeAgent: (h) => { ah = h; return { send: async (t) => t }; },
    startVoice: async (h) => { vh = h; return { sendAudio: vi.fn(), sendText: vi.fn(), close: vi.fn() } as any; },
  };
  const rpc = new Rpc(deps, (event, data) => events.push({ event, data }));
  return { rpc, events, vh: () => vh, ah: () => ah };
}
const pv = { kind: "email", from: "me@example.com", to: "a@b.co", subject: "Hi", html: "<html><body>x</body></html>", text: "x", attachments: [{ name: "a.png (inline)", size: 12 }], note: "n" };

describe("permission.request preview", () => {
  it("includes the email preview when the tool provides one", async () => {
    const s = setup();
    await s.rpc.handle({ method: "voice.start" });
    const p = s.vh().ask({ name: "gmail_send", risk: "external" }, { to: "a@b.co" }, pv);
    const req = s.events.find((e) => e.event === "permission.request").data;
    expect(req.preview).toEqual(pv);
    await s.rpc.handle({ method: "permission.reply", params: { id: req.id, decision: "deny" } });
    expect(await p).toBe("deny");
  });
  it("omits preview when absent or malformed", async () => {
    const s = setup();
    await s.rpc.handle({ method: "voice.start" });
    void s.vh().ask({ name: "x", risk: "write" }, {});
    void s.vh().ask({ name: "x", risk: "write" }, {}, { kind: "nope" });
    const reqs = s.events.filter((e) => e.event === "permission.request");
    expect(reqs).toHaveLength(2);
    for (const r of reqs) expect("preview" in r.data).toBe(false);
  });
});

describe("safePreview", () => {
  it("drops html over the cap but keeps the text, with a note", () => {
    const r = safePreview({ ...pv, html: "a".repeat(MAX_PREVIEW_HTML + 1) })!;
    expect(r.html).toBeUndefined();
    expect(r.text).toBe("x");
    expect(r.note).toMatch(/omitted/);
  });
  it("redacts secrets and never passes unknown fields through", () => {
    const r = safePreview({ ...pv, text: "k AIzaSyA1234567890abcdefghijklmnopqrstu", appPassword: "hunter2", password: "p" })! as any;
    expect(r.text).not.toContain("AIza");
    expect(JSON.stringify(r)).not.toMatch(/hunter2|appPassword|"password"/);
  });
  it("rejects non-email kinds", () => {
    expect(safePreview(null)).toBeUndefined();
    expect(safePreview({ kind: "email", to: 1 })).toBeUndefined();
  });
});
