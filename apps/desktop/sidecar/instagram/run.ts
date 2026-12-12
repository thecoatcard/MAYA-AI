import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { aimagicPoolFromEnv } from "@coatcard/models";
import { z } from "zod";
import { metaClient } from "./meta.js";
import { InstagramQueue } from "./queue.js";
import { webhookServer } from "./webhook.js";
import { inboxWorker } from "./worker.js";

const config = z.object({
  AIMAGIC_TOKEN: z.string().trim().min(1),
  COATCARD_INSTAGRAM_ACCOUNT_ID: z.string().regex(/^\d{1,32}$/),
  COATCARD_INSTAGRAM_GRAPH_VERSION: z.string().regex(/^v\d{1,3}\.\d+$/),
  COATCARD_INSTAGRAM_ACCESS_TOKEN: z.string().trim().min(1),
  COATCARD_INSTAGRAM_APP_SECRET: z.string().trim().min(1),
  COATCARD_INSTAGRAM_VERIFY_TOKEN: z.string().min(16),
  COATCARD_INSTAGRAM_AUTO_REPLY: z.enum(["off", "on"]).default("off"),
  COATCARD_INSTAGRAM_HOST: z.string().min(1).default("127.0.0.1"),
  COATCARD_INSTAGRAM_PORT: z.coerce.number().int().min(1).max(65535).default(8788),
  COATCARD_INSTAGRAM_DATA_DIR: z.string().trim().min(1).default(join(homedir(), ".coatcard-desktop", "instagram")),
});

async function main() {
  const parsed = config.safeParse(process.env);
  if (!parsed.success) {
    console.error(`Missing or invalid worker settings: ${parsed.error.issues.map((issue) => issue.path[0]).join(", ")}`);
    process.exitCode = 1;
    return;
  }
  const env = parsed.data;
  const model = aimagicPoolFromEnv();
  const owner = env.COATCARD_INSTAGRAM_ACCOUNT_ID;
  mkdirSync(env.COATCARD_INSTAGRAM_DATA_DIR, { recursive: true, mode: 0o700 });
  const queue = new InstagramQueue(join(env.COATCARD_INSTAGRAM_DATA_DIR, "queue.sqlite"), owner);
  const autoSend = env.COATCARD_INSTAGRAM_AUTO_REPLY === "on";
  const worker = inboxWorker({
    queue, autoSend, model, status: console.log,
    meta: metaClient(owner, env.COATCARD_INSTAGRAM_GRAPH_VERSION, env.COATCARD_INSTAGRAM_ACCESS_TOKEN),
  });
  const server = webhookServer({
    queue, owner, appSecret: env.COATCARD_INSTAGRAM_APP_SECRET, verifyToken: env.COATCARD_INSTAGRAM_VERIFY_TOKEN,
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(env.COATCARD_INSTAGRAM_PORT, env.COATCARD_INSTAGRAM_HOST, resolve);
    });
  } catch {
    queue.close();
    throw new Error("Webhook listener failed.");
  }
  console.log(autoSend ? "Instagram worker listening with auto-reply enabled." : "Instagram worker listening in dry-run mode.");
  const timer = setInterval(() => { void worker.tick(); }, 1000);
  let stopping = false;
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    const listenerClosed = new Promise<void>((resolve) => server.close(() => resolve()));
    await Promise.all([worker.stop(), listenerClosed]);
    queue.close();
  }
  process.on("SIGINT", () => { void shutdown(); });
  process.on("SIGTERM", () => { void shutdown(); });
}

void main().catch(() => {
  console.error("Instagram worker could not start. Check AiMagic configuration, port and storage permissions.");
  process.exitCode = 1;
});
