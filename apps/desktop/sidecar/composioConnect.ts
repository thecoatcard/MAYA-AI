import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { QOrigin } from "./questions.js";

export type ConnectAppFn = (req: { toolkit: string; appName: string }) => Promise<{ connected: boolean; cancelled?: boolean }>;

export const composioConnectReplySchema = z.object({
  id: z.string().min(1).max(100),
  connected: z.boolean(),
  cancelled: z.boolean().optional(),
}).strict();
export type ComposioConnectReply = z.infer<typeof composioConnectReplySchema>;

interface PendingConnect {
  origin: QOrigin;
  taskId?: string;
  resolve: (res: { connected: boolean; cancelled?: boolean }) => void;
  timer?: ReturnType<typeof setTimeout>;
}

const MAX_PENDING_CONNECT = 5;
const MAX_WAIT_MS = 24 * 60 * 60 * 1000;

/** Pending in-chat Composio app connection prompts: emits composio.connect.request / cancel, resolves on reply. */
export class ComposioConnectBroker {
  private pending = new Map<string, PendingConnect>();
  constructor(private emit: (event: string, data: unknown) => void) {}

  get size(): number { return this.pending.size; }

  count(taskId?: string): number {
    let count = 0;
    for (const p of this.pending.values()) if (!taskId || p.taskId === taskId) count++;
    return count;
  }

  connector(origin: QOrigin, o: { taskId?: string; turnId?: () => string | undefined } = {}): ConnectAppFn {
    return (req) => this.request(origin, req, o.taskId, o.turnId?.());
  }

  private request(origin: QOrigin, req: { toolkit: string; appName: string }, taskId?: string, turnId?: string): Promise<{ connected: boolean; cancelled?: boolean }> {
    if (this.pending.size >= MAX_PENDING_CONNECT) return Promise.resolve({ connected: false, cancelled: true });
    const id = randomUUID();
    return new Promise((resolve) => {
      const p: PendingConnect = { origin, taskId, resolve };
      p.timer = setTimeout(() => this.settle(id, { connected: false, cancelled: true }, true), MAX_WAIT_MS);
      p.timer.unref?.();
      this.pending.set(id, p);
      this.emit("composio.connect.request", {
        id,
        toolkit: req.toolkit,
        appName: req.appName,
        ...(turnId ? { turnId } : {}),
        ...(taskId ? { taskId } : {}),
      });
    });
  }

  reply(p: ComposioConnectReply) {
    if (!this.pending.has(p.id)) throw new Error("No matching connection prompt.");
    this.settle(p.id, { connected: p.connected, ...(p.cancelled ? { cancelled: true } : {}) }, false);
  }

  cancel(origin?: QOrigin, taskId?: string) {
    for (const [id, p] of [...this.pending]) {
      if (origin && p.origin !== origin) continue;
      if (taskId && p.taskId !== taskId) continue;
      this.settle(id, { connected: false, cancelled: true }, true);
    }
  }

  private settle(id: string, res: { connected: boolean; cancelled?: boolean }, emitCancel: boolean) {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    if (p.timer) clearTimeout(p.timer);
    if (emitCancel) this.emit("composio.connect.cancel", { id });
    p.resolve(res);
  }
}
