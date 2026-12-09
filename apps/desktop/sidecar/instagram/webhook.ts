import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { inboxEvents, signedByMeta } from "./meta.js";
import type { InstagramQueue } from "./queue.js";

const WEBHOOK_PATH = "/webhooks/instagram";
const MAX_BODY = 256 * 1024;

function reply(response: ServerResponse, code: number, text: string) {
  response.writeHead(code, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  response.end(text);
}

function tokenMatches(value: string, expected: string) {
  const actual = Buffer.from(value);
  const token = Buffer.from(expected);
  return actual.length === token.length && timingSafeEqual(actual, token);
}

async function readBody(request: IncomingMessage): Promise<Buffer | undefined> {
  let bytes = 0;
  const parts: Buffer[] = [];
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    bytes += part.length;
    if (bytes > MAX_BODY) return;
    parts.push(part);
  }
  return Buffer.concat(parts, bytes);
}

export function webhookServer({ owner, appSecret, verifyToken, queue, now = Date.now }: {
  owner: string;
  appSecret: string;
  verifyToken: string;
  queue: InstagramQueue;
  now?: () => number;
}) {
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname === "/health" && request.method === "GET") return reply(response, 200, "OK");
    if (url.pathname !== WEBHOOK_PATH) return reply(response, 404, "Not found");

    if (request.method === "GET") {
      const token = url.searchParams.get("hub.verify_token") ?? "";
      const challenge = url.searchParams.get("hub.challenge") ?? "";
      if (url.searchParams.get("hub.mode") !== "subscribe" || !/^\d{1,256}$/.test(challenge) || !tokenMatches(token, verifyToken)) {
        return reply(response, 403, "Verification refused");
      }
      return reply(response, 200, challenge);
    }
    if (request.method !== "POST") return reply(response, 405, "Method not allowed");
    const signature = request.headers["x-hub-signature-256"];
    if (typeof signature !== "string" || !/^sha256=[a-f0-9]{64}$/i.test(signature)) {
      request.resume();
      return reply(response, 403, "Invalid signature");
    }
    const body = await readBody(request);
    if (!body) {
      response.setHeader("Connection", "close");
      return reply(response, 413, "Payload too large");
    }
    if (!signedByMeta(body, signature, appSecret)) return reply(response, 403, "Invalid signature");

    const received = now();
    let events;
    try { events = inboxEvents(JSON.parse(body.toString("utf8")), owner, received); }
    catch { return reply(response, 400, "Invalid Instagram webhook"); }
    // Meta can retry the delivery if storage is temporarily unavailable.
    if (events.length) queue.enqueue(events, received);
    reply(response, 200, "OK");
  }

  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (request, response) => {
    void handle(request, response).catch(() => {
      if (!response.destroyed && !response.headersSent) reply(response, 503, "Webhook temporarily unavailable");
    });
  });
}
