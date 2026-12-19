export const PRODUCT_SMOKE_OK = "SMOKE product-only: bridge and read-only workspace data passed";
export const UPGRADE_SMOKE_OK = "SMOKE product-only: legacy workspace session and mode read successfully";
export const LEGACY_SESSION_ID = "synthetic-upgrade-v020";
export const LEGACY_SESSION_TEXT = "Legacy 0.2.0 workspace fixture from the upgrade harness.";

export async function checkProductWorkspace(rpc, { legacy = false } = {}) {
  async function read(method, params = {}) {
    const reply = await rpc(method, params);
    if (!reply || reply.error || reply.result === undefined) throw new Error("Product read failed: " + method);
    return reply.result;
  }
  const workspace = await read("workspace.get");
  if (typeof workspace?.cwd !== "string") throw new Error("Product workspace missing");
  const mode = await read("mode.get");
  const sessions = await read("sessions.list");
  if (typeof mode?.mode !== "string" || !Array.isArray(sessions)) throw new Error("Product workspace state unavailable");
  if (!legacy) return PRODUCT_SMOKE_OK;
  if (mode.mode !== "auto-edit" || !sessions.some(row => row?.id === LEGACY_SESSION_ID)) throw new Error("Legacy mode or session not found");
  const saved = await read("sessions.load", { id: LEGACY_SESSION_ID });
  if (!Array.isArray(saved?.messages) || !saved.messages.some(message => message?.role === "user" && message.text === LEGACY_SESSION_TEXT))
    throw new Error("Legacy session text was not readable");
  return UPGRADE_SMOKE_OK;
}
