import type { Transport } from "../../transport.js";
import { composioAuthorizationUrl } from "../../lib/composioChatConnection.js";

export async function beginComposioAuthorization(
  transport: Pick<Transport, "request">, toolkit: string, open: (url: string) => void | Promise<void>,
) {
  const { redirectUrl } = await transport.request<{ redirectUrl?: string }>("composio.connect", { toolkit });
  await open(composioAuthorizationUrl(redirectUrl));
}
