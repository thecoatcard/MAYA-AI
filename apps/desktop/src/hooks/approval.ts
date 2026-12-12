import type { Transport } from "../transport.js";

/** Keep the card visible until acknowledged. A retry must always be a user action. */
export async function replyOnce(
  pending: Set<string>, tp: Pick<Transport, "request">, method: "permission.reply" | "composio.connect.reply",
  params: { id: string; [key: string]: unknown }, accepted: () => void, failed: (error: unknown) => void,
) {
  if (pending.has(params.id)) return;
  pending.add(params.id);
  try {
    await tp.request(method, params);
    accepted();
  } catch (err) {
    failed(err);
  } finally {
    pending.delete(params.id);
  }
}
