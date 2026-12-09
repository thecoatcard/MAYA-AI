import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

const accountId = z.string().regex(/^\d{1,32}$/);
const opaqueId = z.string().min(1).max(1024).refine((value) => value !== "." && value !== "..");
const dmEvent = z.object({
  sender: z.object({ id: accountId }),
  recipient: z.object({ id: accountId }),
  timestamp: z.number().int().positive(),
  message: z.object({
    mid: opaqueId,
    text: z.string().trim().min(1).max(6000),
    is_echo: z.boolean().optional(),
    is_self: z.boolean().optional(),
    is_deleted: z.boolean().optional(),
  }),
});
const webhook = z.object({
  object: z.literal("instagram"),
  entry: z.array(z.object({ id: accountId, messaging: z.array(z.unknown()).optional() })),
});

export const REPLY_WINDOW_MS = 24 * 60 * 60_000;
export interface IncomingDm { mid: string; sender: string; timestamp: number }

export function inboxEvents(payload: unknown, owner: string, now: number): IncomingDm[] {
  const parsed = webhook.parse(payload);
  return parsed.entry.filter((entry) => entry.id === owner).flatMap((entry) => (entry.messaging ?? []).flatMap((event) => {
    const parsed = dmEvent.safeParse(event);
    if (!parsed.success) return [];
    const { sender, recipient, timestamp, message } = parsed.data;
    if (sender.id === owner || recipient.id !== owner || message.is_echo || message.is_self || message.is_deleted) return [];
    if (timestamp <= now - REPLY_WINDOW_MS || timestamp > now + 60_000) return [];
    return [{ mid: message.mid, sender: sender.id, timestamp }];
  }));
}

export function signedByMeta(body: Buffer, signature: string | undefined, secret: string): boolean {
  if (!signature || !/^sha256=[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"));
}

const conversations = z.object({ data: z.array(z.object({ id: opaqueId })) });
const messageList = z.object({ messages: z.object({ data: z.array(z.object({ id: opaqueId })) }) });
const messageDetails = z.object({
  id: opaqueId,
  from: z.object({ id: accountId }),
  created_time: z.string().refine((value) => Number.isFinite(Date.parse(value))),
  message: z.string().optional(),
});

export interface ThreadMessage { mid: string; from: "sender" | "account"; timestamp: number; text?: string }
export interface Thread { id: string; snapshot: string[]; messages: ThreadMessage[] }

/** Official Instagram Login Graph API. No browser session or inbox-wide history is used. */
export function metaClient(owner: string, version: string, token: string, request: typeof fetch = fetch) {
  const base = new URL(`https://graph.instagram.com/${version}/`);
  async function graph(segments: string[], signal: AbortSignal, fields: Record<string, string> = {}, body?: unknown): Promise<unknown> {
    const url = new URL(base);
    url.pathname += segments.map(encodeURIComponent).join("/");
    url.search = new URLSearchParams(fields).toString();
    const response = await request(url, {
      method: body === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Meta Graph HTTP ${response.status}`);
    }
    return response.json();
  }

  async function snapshot(thread: string, signal: AbortSignal): Promise<string[]> {
    const result = messageList.parse(await graph([thread], signal, { fields: "messages.limit(20)" }));
    return result.messages.data.slice(0, 20).map(({ id }) => id);
  }

  async function readMessage(mid: string, signal: AbortSignal) {
    const message = messageDetails.parse(await graph([mid], signal, { fields: "id,created_time,from,message" }));
    if (message.id !== mid) throw new Error("Unexpected Instagram message ID.");
    return { ...message, message: message.message?.trim().slice(0, 6000) };
  }

  return {
    async history(sender: string, signal: AbortSignal): Promise<Thread | undefined> {
      const result = conversations.parse(await graph([owner, "conversations"], signal, { platform: "instagram", user_id: sender }));
      if (result.data.length !== 1) return;
      const id = result.data[0].id;
      const ids = await snapshot(id, signal);
      const messages: ThreadMessage[] = [];
      // Meta exposes details for the 20 most recent messages. Cap parallel calls.
      for (let offset = 0; offset < ids.length; offset += 4) {
        const batch = await Promise.all(ids.slice(offset, offset + 4).map(async (mid) => {
          const message = await readMessage(mid, signal);
          if (message.from.id !== owner && message.from.id !== sender) throw new Error("Unexpected participants in Instagram conversation.");
          return { mid, from: message.from.id === owner ? "account" as const : "sender" as const, timestamp: Date.parse(message.created_time), text: message.message };
        }));
        messages.push(...batch);
      }
      // Meta lists newest first. Reverse before sorting to preserve older-first order for equal timestamps.
      return { id, snapshot: ids, messages: messages.reverse().sort((a, b) => a.timestamp - b.timestamp) };
    },
    async unchanged(thread: Thread, sender: string, signal: AbortSignal): Promise<boolean> {
      const newest = await snapshot(thread.id, signal);
      if (newest.length !== thread.snapshot.length || newest.some((id, index) => id !== thread.snapshot[index])) return false;
      const previous = thread.messages.at(-1);
      if (!previous) return false;
      const current = await readMessage(previous.mid, signal);
      return current.from.id === sender && current.message === previous.text;
    },
    async send(sender: string, text: string, signal: AbortSignal): Promise<void> {
      z.object({ recipient_id: accountId, message_id: opaqueId }).refine((value) => value.recipient_id === sender)
        .parse(await graph([owner, "messages"], signal, {}, { recipient: { id: sender }, message: { text } }));
    },
  };
}
