import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AddressInfo } from "node:net";
import type { GenerateRequest, Message } from "@coatcard/core";
import { afterEach, expect, it, vi } from "vitest";
import { inboxEvents, metaClient, REPLY_WINDOW_MS } from "./meta.js";
import { InstagramQueue } from "./queue.js";
import { webhookServer } from "./webhook.js";
import { inboxWorker } from "./worker.js";

const OWNER = "17800000000000000";
const SENDER = "123456789";
const SECRET = "a-fake-meta-secret";
const VERIFY = "a-fake-verify-token";
const TIME = Date.parse("2026-06-01T12:00:00Z");
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true }); });

const incoming = { mid: "incoming", sender: SENDER, timestamp: TIME - 1000 };
const payload = (events: unknown[]) => ({ object: "instagram", entry: [{ id: OWNER, messaging: events }] });
const rawEvent = (extra = {}) => ({
  sender: { id: SENDER }, recipient: { id: OWNER }, timestamp: incoming.timestamp,
  message: { mid: incoming.mid, text: "Same time tomorrow?" }, ...extra,
});

function fixture(autoSend: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "maya-instagram-test-"));
  dirs.push(dir);
  const path = join(dir, "queue.sqlite");
  const { mid } = incoming;
  let now = TIME;
  let ids = [mid, "answer", "question"];
  let failSend = false;
  const sent: unknown[] = [];
  const generate = vi.fn<(req: GenerateRequest) => Promise<Message>>().mockResolvedValue({
    role: "model", parts: [{ type: "text", text: "Yes, 2 pm works." }],
  });
  const details: Record<string, [string, string, number]> = {
    [mid]: [SENDER, "Same time tomorrow?", -1000],
    answer: [OWNER, "Yes, I can do 2 pm.", -3000],
    question: [SENDER, "Is 2 pm OK?", -4000],
    newer: [SENDER, "Actually, can we do Friday?", 1000],
    unrelated: ["33333333", "Unrelated sender text", -6000],
  };
  const request: typeof fetch = vi.fn(async (input, options) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://graph.instagram.com");
    expect(new Headers(options?.headers).get("Authorization")).toBe("Bearer fake-access");
    if (url.pathname.endsWith("/conversations")) {
      expect(url.searchParams.get("user_id")).toBe(SENDER);
      return Response.json({ data: [{ id: "thread" }] });
    }
    if (url.pathname.endsWith("/thread")) return Response.json({ messages: { data: ids.map((id) => ({ id })) } });
    if (url.pathname.endsWith("/messages") && options?.method === "POST") {
      sent.push(JSON.parse(String(options.body)));
      if (failSend) throw new Error("Fake socket timeout");
      return Response.json({ recipient_id: SENDER, message_id: "reply" });
    }
    const id = url.pathname.split("/").at(-1)!;
    const [sender, text, offset] = details[id];
    return Response.json({ id, from: { id: sender }, message: text, created_time: new Date(TIME + offset).toISOString() });
  });
  const queue = new InstagramQueue(path, OWNER);
  const status = vi.fn();
  const worker = inboxWorker({ queue, meta: metaClient(OWNER, "v27.0", "fake-access", request), model: { generate }, autoSend, now: () => now, status });
  return { queue, worker, path, sent, generate, status, now: () => now, advance: (ms: number) => { now += ms; }, changeIds: (next: string[]) => { ids = next; }, failSend: () => { failSend = true; } };
}

it("ignores echoes, deleted or non-text messages, foreign accounts and expired deliveries", () => {
  expect(inboxEvents(payload([
    rawEvent(),
    rawEvent({ sender: { id: OWNER } }),
    rawEvent({ recipient: { id: "333" } }),
    rawEvent({ message: { ...rawEvent().message, is_echo: true } }),
    rawEvent({ message: { ...rawEvent().message, is_self: true } }),
    rawEvent({ message: { ...rawEvent().message, is_deleted: true } }),
    rawEvent({ message: { mid: "image", attachments: [] } }),
    rawEvent({ timestamp: TIME - REPLY_WINDOW_MS }),
  ]), OWNER, TIME)).toEqual([incoming]);
  expect(inboxEvents(payload([rawEvent()]), "444", TIME)).toEqual([]);
});

it("verifies real HTTP requests and processes a retried delivery once across reopening the queue", async () => {
  const f = fixture(true);
  const server = webhookServer({ appSecret: SECRET, verifyToken: VERIFY, owner: OWNER, queue: f.queue, now: f.now });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks/instagram`;
  try {
    const query = "?hub.mode=subscribe&hub.challenge=123&hub.verify_token=";
    expect(await (await fetch(url + query + VERIFY)).text()).toBe("123");
    expect((await fetch(url + query + "wrong")).status).toBe(403);
    const body = JSON.stringify(payload([rawEvent()]));
    const signature = "sha256=" + createHmac("sha256", SECRET).update(body).digest("hex");
    const post = (data: string, hash: string) => fetch(url, { method: "POST", body: data, headers: { "x-hub-signature-256": hash } });
    expect((await post(body + " ", signature)).status).toBe(403);
    expect((await post("x".repeat(260 * 1024), signature)).status).toBe(413);
    expect(f.queue.next(TIME + 2000)).toBeUndefined();
    expect((await post(body, signature)).status).toBe(200);
    expect((await post(body, signature)).status).toBe(200);
    f.advance(2000);
    await Promise.all([f.worker.tick(), f.worker.tick()]);
    expect(f.sent).toEqual([{ recipient: { id: SENDER }, message: { text: "Yes, 2 pm works." } }]);
    expect(f.generate).toHaveBeenCalledOnce();
    const [{ messages, tools }] = f.generate.mock.calls[0];
    expect(tools).toEqual([]);
    expect(messages).toEqual([{ role: "user", parts: [{ type: "text", text: JSON.stringify({
      previousMessages: [{ speaker: "contact", text: "Is 2 pm OK?" }, { speaker: "account", text: "Yes, I can do 2 pm." }],
      latestMessage: "Same time tomorrow?",
    }) }] }]);
  } finally {
    await f.worker.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    f.queue.close();
  }
  const reopened = new InstagramQueue(f.path, OWNER);
  reopened.enqueue([incoming], f.now());
  expect(reopened.next(f.now() + 2000)).toBeUndefined();
  reopened.close();
  const db = new DatabaseSync(f.path, { readOnly: true });
  expect(db.prepare("SELECT status FROM instagram_inbox").get()).toMatchObject({ status: "sent" });
  expect(JSON.stringify(db.prepare("SELECT * FROM instagram_inbox").all())).not.toContain("2 pm");
  db.close();
});

it("discards an in-progress reply when a newer webhook arrives before Graph catches up", async () => {
  const f = fixture(true);
  try {
    f.queue.enqueue([incoming], f.now());
    f.generate.mockImplementationOnce(async () => {
      f.queue.enqueue([{ ...incoming, mid: "newer", timestamp: TIME + 1000 }], f.now());
      return { role: "model", parts: [{ type: "text", text: "Stale answer" }] };
    });
    f.advance(2000);
    await f.worker.tick();
    expect(f.sent).toEqual([]);
    f.changeIds(["newer", "incoming", "answer", "question"]);
    f.advance(2000);
    await f.worker.tick();
    expect(f.sent).toEqual([{ recipient: { id: SENDER }, message: { text: "Yes, 2 pm works." } }]);
    expect(f.queue.next(f.now())).toBeUndefined();
  } finally { await f.worker.stop(); f.queue.close(); }
});

it("skips sending when the thread changes while drafting", async () => {
  const f = fixture(true);
  try {
    f.queue.enqueue([incoming], f.now());
    f.generate.mockImplementationOnce(async () => {
      f.changeIds(["newer", "incoming", "answer", "question"]);
      return { role: "model", parts: [{ type: "text", text: "Yes." }] };
    });
    f.advance(2000);
    await f.worker.tick();
    expect(f.sent).toEqual([]);
    expect(f.queue.next(f.now())).toBeUndefined();
  } finally { await f.worker.stop(); f.queue.close(); }
});

it("checks conversation participants and does not draft or send on a mismatch", async () => {
  const f = fixture(true);
  try {
    f.changeIds(["incoming", "unrelated"]);
    f.queue.enqueue([incoming], f.now());
    f.advance(2000);
    await f.worker.tick();
    expect(f.generate).not.toHaveBeenCalled();
    expect(f.sent).toEqual([]);
  } finally { await f.worker.stop(); f.queue.close(); }
});

it("does not call Send API in dry run, or resend after an ambiguous send failure", async () => {
  for (const autoSend of [false, true]) {
    const f = fixture(autoSend);
    try {
      f.failSend();
      f.queue.enqueue([incoming], f.now());
      f.advance(2000);
      await f.worker.tick();
      f.queue.enqueue([incoming], f.now());
      f.advance(60_000);
      await f.worker.tick();
      expect(f.generate).toHaveBeenCalledOnce();
      expect(f.sent).toHaveLength(autoSend ? 1 : 0);
      if (autoSend) expect(f.status).toHaveBeenCalledWith(expect.stringContaining("will not resend"));
    } finally { await f.worker.stop(); f.queue.close(); }
  }
});
