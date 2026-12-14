import type { ConnStatus, MailStatus } from "../../lib/secrets.js";
import type { Transport } from "../../transport.js";

/** Suggest a separate OAuth connection without migrating, exposing or clearing stored secrets. */
export function legacyComposioOptions(connections?: readonly ConnStatus[], mailProvider?: MailStatus["provider"]) {
  const configured = new Set(connections?.filter(({ configured }) => configured).map(({ id }) => id));
  return [
    ...(configured.has("gmail") && mailProvider === "gmail" ? [{ slug: "gmail", name: "Gmail" }] : []),
    ...(configured.has("github") ? [{ slug: "github", name: "GitHub" }] : []),
    ...(configured.has("notion") ? [{ slug: "notion", name: "Notion" }] : []),
  ];
}

export async function beginComposioAuthorization(
  transport: Pick<Transport, "request">, toolkit: string, open: (url: string) => void | Promise<void>,
) {
  const { redirectUrl } = await transport.request<{ redirectUrl?: string }>("composio.connect", { toolkit });
  let url: URL;
  try { url = new URL(redirectUrl ?? ""); }
  catch { throw new Error("No secure connection link was returned."); }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("No secure connection link was returned.");
  }
  await open(url.href);
}
