import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IMAGE_LIMITS, type Message } from "@coatcard/core";
import { Rpc, type Deps, type TextAgentLike } from "./rpc.js";
import { diskSessionStore } from "./sessions.js";
import { Workspace } from "./workspace.js";

const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const pngOf = (n: number) => Buffer.concat([Buffer.from(PNG_B64, "base64"), Buffer.alloc(n, 7)]);
const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "coatcard-img-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows */ } });
const until = async (f: () => boolean | Promise<boolean>, ms = 3000) => { const t0 = Date.now(); while (!(await f())) { if (Date.now() - t0 > ms) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 5)); } };

function setup() {
  const cwd = tmp();
  const events: any[] = [];
  const sends: { text: string; images: any[] }[] = [];
  const taskSends: { text: string; images: any[] }[] = [];
  const agent: TextAgentLike = {
    history: [] as Message[],
    send: async (text, o) => {
      sends.push({ text, images: o?.images ?? [] });
      agent.history!.push({ role: "user", parts: [{ type: "text", text }, ...(o?.images ?? [])] }, { role: "model", parts: [{ type: "text", text: "I see it" }] });
      return "I see it";
    },
  };
  const deps: Deps = {
    workspace: new Workspace({ cwd, explicit: true }),
    sessions: diskSessionStore,
    makeAgent: () => agent,
    makeTaskAgent: () => ({ send: async (text, o) => { taskSends.push({ text, images: o?.images ?? [] }); return "ok"; } }),
    startVoice: async () => ({ sendAudio() {}, sendText() {}, close: vi.fn() }),
    env: { COATCARD_RAG: "off" },
  };
  const rpc = new Rpc(deps, (event, data) => events.push({ event, data }));
  const call = (method: string, params: any = {}) => rpc.handle({ id: 1, method, params });
  const ok = async (method: string, params: any = {}) => { const r = await call(method, params); if (r.error) throw new Error(r.error); return r.result as any; };
  return { rpc, cwd, events, sends, taskSends, call, ok, of: (e: string) => events.filter((x) => x.event === e).map((x) => x.data) };
}
const img = (n = 0, name = "shot.png") => ({ name, mime: "image/png", dataBase64: pngOf(n).toString("base64") });

describe("chat.send with images", () => {
  it("validates, emits chat.user with refs, hands image parts to the agent, stores files (no base64 in the session json), loads refs back", async () => {
    const s = setup();
    await s.ok("chat.send", { text: "what is this?", images: [img(1), img(2, "b.png")] });
    await until(() => s.of("chat.done").length === 1);
    const user = s.of("chat.user")[0];
    expect(user.images).toHaveLength(2);
    expect(user.images[0]).toMatchObject({ name: "shot.png", mime: "image/png", bytes: pngOf(1).length, id: expect.stringMatching(/^[a-f0-9]{64}\.png$/) });
    expect(JSON.stringify(s.events)).not.toContain(PNG_B64.slice(0, 24)); // no base64 in any event
    expect(s.sends[0].images.map((p) => p.type)).toEqual(["image", "image"]);
    expect(s.sends[0].images[0].data).toBe(pngOf(1).toString("base64"));
    // session file: refs only
    const sid = s.of("session").at(-1).id;
    const json = readFileSync(join(s.cwd, ".coatcard", "sessions", `${sid}.json`), "utf8");
    expect(json).not.toContain(PNG_B64.slice(0, 24));
    expect(json).toContain('"ref"');
    expect(readdirSync(join(s.cwd, ".coatcard", "attachments", sid))).toHaveLength(2);
    // reload: refs in messages for thumbnails
    const sess = await s.ok("sessions.load", { id: sid });
    expect(sess.messages[0].images[0]).toMatchObject({ id: user.images[0].id, name: "shot.png", mime: "image/png" });
    // attachments.get returns the bytes (workspace scoped)
    const got = await s.ok("attachments.get", { id: user.images[0].id });
    expect(got).toMatchObject({ mime: "image/png", bytes: pngOf(1).length });
    expect(Buffer.from(got.dataBase64, "base64").equals(pngOf(1))).toBe(true);
    expect((await s.call("attachments.get", { id: "../../etc/passwd" })).error).toMatch(/invalid params/);
    expect((await s.call("attachments.get", { id: "0".repeat(64) + ".png" })).error).toMatch(/unknown attachment/);
    // deleting the session removes its files
    await s.ok("sessions.new");
    await s.ok("sessions.delete", { id: sid });
    expect(existsSync(join(s.cwd, ".coatcard", "attachments", sid))).toBe(false);
  });

  it("an image-only message works; limits and bad types are rejected with a short error and nothing is emitted", async () => {
    const s = setup();
    await s.ok("chat.send", { text: "", images: [img(3)] });
    await until(() => s.of("chat.done").length === 1);
    expect(s.sends[0].text).toMatch(/attached image/);
    expect((await s.call("chat.send", { text: "" })).error).toMatch(/invalid params/);
    const before = s.events.length;
    expect((await s.call("chat.send", { text: "x", images: [1, 2, 3, 4, 5].map((n) => img(n)) })).error).toMatch(/invalid params/); // > 4
    expect((await s.call("chat.send", { text: "x", images: [{ mime: "image/svg+xml", dataBase64: PNG_B64 }] })).error).toMatch(/unsupported image type/);
    expect((await s.call("chat.send", { text: "x", images: [{ mime: "image/png", dataBase64: Buffer.from("<svg/>").toString("base64") }] })).error).toMatch(/not a supported image/);
    expect((await s.call("chat.send", { text: "x", images: [{ mime: "image/jpeg", dataBase64: PNG_B64 }] })).error).toMatch(/does not match/);
    const huge = "A".repeat(Math.ceil((IMAGE_LIMITS.eachBytes + 100) / 3) * 4);
    expect((await s.call("chat.send", { text: "x", images: [{ mime: "image/png", dataBase64: huge }] })).error).toMatch(/invalid params/); // rejected by zod before decoding
    expect((await s.call("chat.send", { text: "x", images: [{ mime: "image/png", dataBase64: PNG_B64, extra: 1 }] })).error).toMatch(/invalid params/); // strict
    expect(s.events.length).toBe(before);
    expect(s.sends).toHaveLength(1);
  });

  it("an @image.png mention attaches the file as an image part (magic-byte checked), with an image chip", async () => {
    const s = setup();
    writeFileSync(join(s.cwd, "pic.png"), pngOf(11));
    writeFileSync(join(s.cwd, "fake.png"), "not really a png");
    await s.ok("chat.send", { text: "look at @pic.png and @fake.png" });
    await until(() => s.of("chat.done").length === 1);
    const user = s.of("chat.user")[0];
    expect(user.mentions).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "file", path: "pic.png", image: true, status: "attached" }),
      expect.objectContaining({ path: "fake.png", status: "refused" }),
    ]));
    expect(user.images).toHaveLength(1);
    expect(s.sends[0].images).toHaveLength(1);
    expect(s.sends[0].text).toContain('image="true"');
    expect(s.sends[0].text).not.toContain(PNG_B64.slice(0, 24));
  });

  it.each(["chat", "custom command"])("pasted + mentioned images respect the per-message cap of 4 in %s", async (source) => {
    const s = setup();
    for (let i = 0; i < 3; i++) writeFileSync(join(s.cwd, `m${i}.png`), pngOf(20 + i));
    let text = "@m0.png @m1.png @m2.png";
    if (source === "custom command") {
      mkdirSync(join(s.cwd, ".coatcard", "commands"), { recursive: true });
      writeFileSync(join(s.cwd, ".coatcard", "commands", "compare.md"), "Compare $ARGUMENTS");
      text = `/compare ${text}`;
    }
    await s.ok("chat.send", { text, images: [img(30), img(31)] });
    await until(() => s.of("chat.done").length === 1);
    expect(s.sends[0].images).toHaveLength(4);
    expect(s.of("notice").some((n) => /at most 4 images/.test(n.message))).toBe(true);
  });
});

describe("attachments.saveToFolder", () => {
  it("saves into the workspace root with a safe name, never overwrites, returns the relative path", async () => {
    const s = setup();
    await s.ok("chat.send", { text: "x", images: [img(5)] });
    await until(() => s.of("chat.done").length === 1);
    const id = s.of("chat.user")[0].images[0].id;
    const a = await s.ok("attachments.saveToFolder", { id, name: "My Shot.png" });
    expect(a.path).toBe("My-Shot.png");
    expect(a.mention).toBe("@My-Shot.png");
    expect(Buffer.from(readFileSync(join(s.cwd, a.path))).equals(pngOf(5))).toBe(true);
    const b = await s.ok("attachments.saveToFolder", { id, name: "My Shot.png" });
    expect(b.path).toBe("My-Shot-1.png"); // no overwrite
    writeFileSync(join(s.cwd, "taken.png"), "mine");
    const c = await s.ok("attachments.saveToFolder", { id, name: "taken" });
    expect(c.path).toBe("taken-1.png");
    expect(readFileSync(join(s.cwd, "taken.png"), "utf8")).toBe("mine");
    for (const evil of ["../../evil.png", "..\\..\\evil", "C:\\Windows\\x.png", "/etc/passwd", "con.png"]) {
      const r = await s.ok("attachments.saveToFolder", { id, name: evil });
      expect(r.path).not.toMatch(/[\\/]/);
      expect(existsSync(join(s.cwd, r.path))).toBe(true);
    }
    expect(existsSync(join(s.cwd, "..", "evil.png"))).toBe(false);
    const d = await s.ok("attachments.saveToFolder", { id });
    expect(d.path).toMatch(/^image-[a-f0-9]{8}\.png$/);
    expect((await s.call("attachments.saveToFolder", { id, extra: 1 })).error).toMatch(/invalid params/);
  });
});

describe("tasks.create with images", () => {
  it("stores images under the task scope (refs in tasks.json, no base64), sends them when the task runs, deletes them with the task", async () => {
    const s = setup();
    const c = await s.ok("tasks.create", { prompt: "describe the screenshot", images: [img(40)] });
    expect(c.task.images).toEqual([expect.objectContaining({ name: "shot.png", mime: "image/png" })]);
    await until(() => existsSync(join(s.cwd, ".coatcard", "tasks.json")));
    expect(readFileSync(join(s.cwd, ".coatcard", "tasks.json"), "utf8")).not.toContain(PNG_B64.slice(0, 24));
    await s.ok("tasks.start", { id: c.id });
    await until(() => s.taskSends.length === 1);
    expect(s.taskSends[0].images).toHaveLength(1);
    expect(s.taskSends[0].images[0].data).toBe(pngOf(40).toString("base64"));
    await until(async () => (await s.ok("tasks.get", { id: c.id })).status === "done");
    const dir = join(s.cwd, ".coatcard", "attachments", `task-${c.id}`);
    expect(existsSync(dir)).toBe(true);
    await s.ok("tasks.delete", { id: c.id });
    await until(() => !existsSync(dir));
    expect((await s.call("tasks.create", { prompt: "x", images: [{ mime: "image/gif", dataBase64: Buffer.from("zzzzzz").toString("base64") }] })).error).toMatch(/not a supported image/);
    expect(await s.ok("tasks.list")).toEqual([]);
  });
});
